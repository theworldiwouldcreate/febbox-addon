'use strict';

const { buildManifest } = require('./manifest');
const { decodeConfigToken, hashToken } = require('../config/configToken');
const {
  parseSeriesId,
  convertImdbToTmdb,
  getTmdbDetails,
  getTmdbRuntimeSec,
  getAlternativeTitles,
  getEffectiveTmdbApiKey,
} = require('../metadata/tmdb');
const catalog = require('../providers/febbox/catalog');
const resolver = require('../providers/febbox/resolver');
const { getQuota, getShareKeyFromMid } = require('../providers/febbox/client');
const { FebBoxError } = require('../providers/febbox/types');
const { redactError } = require('../security/redact');
const { playbackCache } = require('../cache/ttlCache');
const { incrementCounter, timed, METRIC } = require('../metrics/metrics');
const logger = require('../logging/logger');
const { DISPLAY_MODE, DEFAULT_DISPLAY_MODE, DISPLAY_MODE_VALUES, resolutionLabel, buildCleanTitle } = require('./displayMode');

const PLAYBACK_CACHE_TTL_MS = 5 * 60 * 1000;
const MAX_PIPELINE_MS = 9500;
const inFlightPlayback = new Map();

function singleFlightPlayback(key, fn) {
  if (inFlightPlayback.has(key)) return inFlightPlayback.get(key);
  const p = (async () => {
    try {
      return await fn();
    } finally {
      inFlightPlayback.delete(key);
    }
  })();
  inFlightPlayback.set(key, p);
  return p;
}

function cleanDisplayFilename(filename) {
  if (!filename) return '';
  return filename
    .replace(/\.[a-z0-9]{2,4}$/i, '')
    .replace(/[._]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

const HLS_WARNING = '⚠ This stream may not work';

function formatNameAndTitle(s, { displayMode, cleanTitle }) {
  const res = resolutionLabel(s.quality, s.filename);
  const hlsTag = s.isHls ? ' · HLS' : '';
  const sourceNum = s.sourceCount > 1 && s.sourceIndex ? `#${s.sourceIndex}` : '';
  const numPrefix = sourceNum ? `${sourceNum} ` : '';

  if (displayMode === DISPLAY_MODE.MINIMAL) {
    return { name: `${numPrefix}${res}`, title: '' };
  }
  if (displayMode === DISPLAY_MODE.BALANCED) {
    return { name: cleanTitle, title: `${numPrefix}${res}` };
  }
  if (displayMode === DISPLAY_MODE.STANDARD) {
    const extras = [s.size, ...(s.codecs || [])].filter(Boolean).join(' · ');
    return {
      name: cleanTitle,
      title: [`${numPrefix}${res}${hlsTag}`, extras, s.isHls ? HLS_WARNING : null].filter(Boolean).join('\n'),
    };
  }
  return {
    name: `FebBox ${sourceNum ? `${sourceNum} ` : ''}${s.quality || ''}${hlsTag}`.trim(),
    title: [cleanDisplayFilename(s.filename), [s.size, ...(s.codecs || [])].filter(Boolean).join(' · '), s.isHls ? HLS_WARNING : null]
      .filter(Boolean)
      .join('\n'),
  };
}

function toStreamObjects(streams, { displayMode = DEFAULT_DISPLAY_MODE, cleanTitle = '' } = {}) {
  return streams.map((s) => {
    const { name, title } = formatNameAndTitle(s, { displayMode, cleanTitle });
    const srcTag = s.sourceIndex ? `s${s.sourceIndex}-` : '';
    return {
      name,
      title,
      url: s.url,
      behaviorHints: {
        filename: s.filename,
        bingeGroup: `febbox-${srcTag}${s.quality || 'unknown'}${s.isHls ? '-hls' : ''}`,
        notWebReady: Boolean(s.isHls),
        ...(s.videoSizeBytes ? { videoSize: s.videoSizeBytes } : {}),
      },
    };
  });
}

function rootManifestHandler(req, res) {
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.setHeader('Content-Type', 'application/json');
  res.json(buildManifest(false, baseUrl));
}

function manifestHandler(req, res) {
  let isConfigured = false;
  let label = '';
  try {
    const config = decodeConfigToken(req.params.configToken);
    isConfigured = Boolean(config && config.febboxToken);
    label = (config && config.label) || '';
  } catch (e) {
    isConfigured = false;
  }
  const baseUrl = `${req.protocol}://${req.get('host')}`;
  res.setHeader('Content-Type', 'application/json');
  res.json(buildManifest(isConfigured, baseUrl, { label }));
}

async function streamHandler(req, res) {
  const { configToken, type, id } = req.params;
  let config;
  try {
    config = decodeConfigToken(configToken);
  } catch (e) {
    return res.json({ streams: [] });
  }

  const febboxToken = config.febboxToken;
  const tokenHash = hashToken(febboxToken);
  const playbackMode = resolver.PLAYBACK_MODE_VALUES.has(config.playbackMode)
    ? config.playbackMode
    : resolver.DEFAULT_PLAYBACK_MODE;
  const displayMode = DISPLAY_MODE_VALUES.has(config.displayMode) ? config.displayMode : DEFAULT_DISPLAY_MODE;

  const deadlineAt = Date.now() + MAX_PIPELINE_MS;

  try {
    if (type !== 'movie' && type !== 'series') {
      return res.json({ streams: [] });
    }

    const cleanId = String(id || '').replace(/\.json$/, '');
    const { imdbId, tmdbId, showboxId, season, episode } = parseSeriesId(cleanId);
    const hasImdb = Boolean(imdbId && imdbId.startsWith('tt'));
    const hasTmdb = Boolean(tmdbId && /^\d+$/.test(tmdbId));
    const hasShowbox = Boolean(showboxId && /^\d+$/.test(showboxId));
    if (!hasImdb && !hasTmdb && !hasShowbox) {
      return res.json({ streams: [] });
    }

    const tmdbApiKey = getEffectiveTmdbApiKey();
    let shareKey = null;
    let tmdbInfoOut = null;
    try {
      shareKey = await timed('discovery_total', async () => {
        if (hasShowbox) {
          return getShareKeyFromMid({ showboxId, boxType: type === 'series' ? 2 : 1 });
        }
        const tmdbInfo = tmdbApiKey
          ? hasTmdb
            ? await getTmdbDetails(tmdbId, type, tmdbApiKey)
            : await convertImdbToTmdb(imdbId, type, tmdbApiKey)
          : null;
        tmdbInfoOut = tmdbInfo;
        if (!tmdbInfo) return null;
        return catalog.resolveShareKeyForTitle(tmdbInfo, {
          token: febboxToken,
          season,
          episode,
          deadlineAt,
          getAltTitles: () => getAlternativeTitles(tmdbInfo.tmdbId, tmdbInfo.tmdbType, tmdbApiKey),
        });
      });
    } catch (e) {
      shareKey = null;
    }

    if (!shareKey) {
      return res.json({ streams: [] });
    }

    const cleanTitle = buildCleanTitle({
      title: (tmdbInfoOut && tmdbInfoOut.title) || (hasShowbox ? `ShowBox #${showboxId}` : null),
      year: tmdbInfoOut && tmdbInfoOut.year,
      type,
      season,
      episode,
    });

    const cacheKey = `${tokenHash}:${shareKey}:${type}:${season || ''}:${episode || ''}:${playbackMode}`;
    const cached = playbackCache.get(cacheKey);
    if (cached) {
      incrementCounter(METRIC.PLAYBACK_RESOLUTION_SUCCESS);
      return res.json({ streams: toStreamObjects(cached, { displayMode, cleanTitle }) });
    }

    const runtimeSec =
      resolver.PLAYBACK_MODE.DIRECT !== playbackMode && tmdbInfoOut && tmdbApiKey && process.env.NODE_ENV !== 'test'
        ? await getTmdbRuntimeSec(tmdbInfoOut, season, episode, tmdbApiKey)
        : tmdbInfoOut?.runtimeSec || null;

    const streams = await timed('playback_resolution_total', () =>
      singleFlightPlayback(cacheKey, async () => {
        const resolved =
          type === 'movie'
            ? await resolver.resolveMovie({ token: febboxToken, shareKey, playbackMode, runtimeSec })
            : await resolver.resolveEpisode({ token: febboxToken, shareKey, season, episode, playbackMode, runtimeSec });
        playbackCache.set(cacheKey, resolved, PLAYBACK_CACHE_TTL_MS);
        return resolved;
      })
    );

    incrementCounter(METRIC.PLAYBACK_RESOLUTION_SUCCESS);
    return res.json({ streams: toStreamObjects(streams, { displayMode, cleanTitle }) });
  } catch (err) {
    incrementCounter(METRIC.PLAYBACK_RESOLUTION_FAILURE);
    const safe = redactError(err);
    if (err instanceof FebBoxError) {
      logger.error('stream_febbox_error', { code: err.code, message: safe.message });
    } else {
      logger.error('stream_unexpected_error', { message: safe.message });
    }
    return res.json({ streams: [] });
  }
}

async function validateTokenHandler(req, res) {
  const { token } = req.body || {};
  if (!token || typeof token !== 'string' || !token.trim()) {
    return res.status(400).json({ isValid: false, message: 'FebBox token is required.' });
  }
  try {
    const quota = await getQuota({ token: token.trim() });
    return res.json({ isValid: true, quota });
  } catch (err) {
    const safe = redactError(err);
    if (err instanceof FebBoxError && err.code === 'AUTH_INVALID') {
      return res.json({ isValid: false, message: 'FebBox rejected this token.' });
    }
    return res.status(502).json({ isValid: false, message: `Could not validate token: ${safe.message}` });
  }
}

module.exports = { rootManifestHandler, manifestHandler, streamHandler, validateTokenHandler, toStreamObjects };
