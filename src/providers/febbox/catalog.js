'use strict';

/**
 * Problem A — ShowBox / FebCloud catalog search + FebBox share-key resolution.
 *
 * Resilient, fast multi-strategy discovery:
 *  1. Cached share key by TMDB id (2h TTL) + single-flight deduplication
 *  2. Parallel ID-mapping proxy lookup (2200ms tight timeout, no user token sent)
 *     -> FebCloud `/mbp/to_share_page`
 *  3. Public `www.showbox.media` HTML search -> detail page -> `share_link`
 *     with a 5-minute Cloudflare challenge circuit breaker
 *  4. Lazy TMDB alternative/romanized titles fallback
 *  5. First-party authenticated FebCloud search (`/search/index`) fallback
 */

const https = require('https');
const axios = require('axios');
const cheerio = require('cheerio');
const stringSimilarity = require('string-similarity');
const client = require('./client');
const { redactError } = require('../../security/redact');
const { catalogCache } = require('../../cache/ttlCache');
const { incrementCounter, timed, METRIC } = require('../../metrics/metrics');

const SHOWBOX_ORIGIN = 'https://www.showbox.media';
const FEBBOX_ORIGIN = 'https://www.febcloud.com';
const ALLOWED_HOSTS = new Set(['www.showbox.media', 'www.febcloud.com', 'www.febbox.com']);
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 24 });

const DEFAULT_PROXY_BASES = [
  'https://febbox-id-proxy.theworldiwouldcreate.workers.dev/api/media',
  'https://id-mapping-api-showbox-proxy.hf.space/api/media',
];

const SEARCH_TTL_MS = 6 * 60 * 60 * 1000;
const CONTENT_ID_TTL_MS = 12 * 60 * 60 * 1000;
const SHARE_LINK_TTL_MS = 2 * 60 * 60 * 1000;
const CF_COOLDOWN_MS = 5 * 60 * 1000;
const ID_PROXY_TIMEOUT_MS = 2200;

const inFlight = new Map();
const hostBlockedUntil = new Map();

function singleFlight(key, fn) {
  if (inFlight.has(key)) return inFlight.get(key);
  const p = (async () => {
    try {
      return await fn();
    } finally {
      inFlight.delete(key);
    }
  })();
  inFlight.set(key, p);
  return p;
}

function isHostCoolingDown(host) {
  const until = hostBlockedUntil.get(host);
  if (!until) return false;
  if (Date.now() < until) return true;
  hostBlockedUntil.delete(host);
  return false;
}

function markHostCooldown(host, ms = CF_COOLDOWN_MS) {
  hostBlockedUntil.set(host, Date.now() + ms);
}

function clearCircuitBreakers() {
  hostBlockedUntil.clear();
}

function isCloudflareChallenge(resp) {
  if (!resp) return false;
  const cfMitigated = resp.headers && String(resp.headers['cf-mitigated'] || '').toLowerCase();
  if (cfMitigated === 'challenge') return true;
  if (resp.status === 403 || resp.status === 503) {
    const body = typeof resp.data === 'string' ? resp.data : '';
    if (
      body.includes('cf-browser-verification') ||
      body.includes('challenges.cloudflare.com') ||
      body.includes('Just a moment...')
    ) {
      return true;
    }
  }
  return resp.status === 403;
}

function assertAllowedUrl(url) {
  const u = new URL(url);
  if (!ALLOWED_HOSTS.has(u.host)) {
    throw new Error(`Refusing to contact non-allowlisted host: ${u.host}`);
  }
  return u;
}

const BOX_TYPE = { movie: 1, tv: 2 };

function normalizeTitle(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

async function search(title, { timeout = 4500 } = {}) {
  if (!title || typeof title !== 'string') return [];
  const cacheKey = `sbsearch:${normalizeTitle(title)}`;
  const cached = catalogCache.get(cacheKey);
  if (cached) return cached;

  if (isHostCoolingDown('www.showbox.media')) return [];

  const url = `${SHOWBOX_ORIGIN}/search`;
  assertAllowedUrl(url);
  let resp;
  try {
    resp = await timed('showbox_search', () =>
      axios.get(url, {
        params: { keyword: title },
        timeout,
        httpsAgent,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT },
      })
    );
  } catch (err) {
    return [];
  }
  if (isCloudflareChallenge(resp)) {
    markHostCooldown('www.showbox.media');
    return [];
  }
  if (resp.status !== 200 || typeof resp.data !== 'string') return [];

  const $ = cheerio.load(resp.data);
  const results = [];
  $('a[href^="/movie/"], a[href^="/tv/"]').each((_, el) => {
    const href = $(el).attr('href') || '';
    const m = href.match(/^\/(movie|tv)\/(m|t)-(.+?)-(\d{4})$/);
    if (!m) return;
    const [, kind, , slugTitle, yearStr] = m;
    if (results.some((r) => r.path === href)) return;
    results.push({
      title: slugTitle.replace(/-/g, ' '),
      year: Number(yearStr) || null,
      tmdbType: kind === 'tv' ? 'tv' : 'movie',
      path: href,
    });
  });
  catalogCache.set(cacheKey, results, SEARCH_TTL_MS);
  return results;
}

function computeMatchScore(candidateTitle, candidateYear, { title, year }) {
  const targetTitle = normalizeTitle(title);
  const normCandidate = normalizeTitle(candidateTitle);
  if (!normCandidate) return 0;
  let score = stringSimilarity.compareTwoStrings(targetTitle, normCandidate);
  if (year && candidateYear) {
    const diff = Math.abs(Number(candidateYear) - Number(year));
    if (diff === 0) {
      score += 0.15;
    } else if (diff === 1) {
      score -= 0.05;
    } else {
      score -= 0.35;
    }
  }
  return score;
}

const MIN_SCORE = 0.72;

function pickBestMatch(results, { title, year, tmdbType }) {
  const ranked = pickRankedMatches(results, { title, year, tmdbType });
  return ranked.length > 0 ? ranked[0].candidate : null;
}

function pickRankedMatches(results, { title, year, tmdbType }) {
  if (!Array.isArray(results) || results.length === 0) return [];
  const wantType = tmdbType === 'tv' || tmdbType === 'series' ? 'tv' : 'movie';
  const scored = [];
  for (const r of results) {
    if (!r || r.tmdbType !== wantType) continue;
    const score = computeMatchScore(r.title, r.year, { title, year });
    if (score >= MIN_SCORE) scored.push({ candidate: r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

async function getShowboxIdAndType(path, { timeout = 4500 } = {}) {
  const cacheKey = `sbid:${path}`;
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined) return cached;

  if (isHostCoolingDown('www.showbox.media')) return null;

  const url = `${SHOWBOX_ORIGIN}${path}`;
  assertAllowedUrl(url);
  let resp;
  try {
    resp = await timed('showbox_detail', () =>
      axios.get(url, {
        timeout,
        httpsAgent,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT },
      })
    );
  } catch (err) {
    return null;
  }
  if (isCloudflareChallenge(resp)) {
    markHostCooldown('www.showbox.media');
    return null;
  }
  if (resp.status !== 200 || typeof resp.data !== 'string') return null;
  const m = resp.data.match(/url:\s*'\/index\/share_link'[\s\S]{0,120}?data:\s*\{\s*'id':\s*(\d+)\s*,\s*'type':\s*(\d)\s*\}/);
  const result = m ? { showboxId: m[1], boxType: Number(m[2]) } : null;
  catalogCache.set(cacheKey, result, CONTENT_ID_TTL_MS);
  return result;
}

async function getFebBoxShareKey(showboxId, boxType, { timeout = 4500, skipCache = false } = {}) {
  const cacheKey = `sblink:${showboxId}:${boxType}`;
  if (!skipCache) {
    const cached = catalogCache.get(cacheKey);
    if (cached !== undefined) return cached;
  }

  if (isHostCoolingDown('www.showbox.media')) return null;

  const url = `${SHOWBOX_ORIGIN}/index/share_link`;
  assertAllowedUrl(url);
  let resp;
  try {
    resp = await timed('showbox_share_link', () =>
      axios.get(url, {
        params: { id: showboxId, type: boxType },
        timeout,
        httpsAgent,
        validateStatus: () => true,
        headers: { 'User-Agent': USER_AGENT, 'X-Requested-With': 'XMLHttpRequest' },
      })
    );
  } catch (err) {
    return null;
  }
  if (isCloudflareChallenge(resp)) {
    markHostCooldown('www.showbox.media');
    return null;
  }
  if (resp.status !== 200 || !resp.data || resp.data.code !== 1) return null;
  const link = resp.data.data && resp.data.data.link;
  if (!link || typeof link !== 'string') return null;
  const key = link.split('/').filter(Boolean).pop() || null;
  catalogCache.set(cacheKey, key, SHARE_LINK_TTL_MS);
  return key;
}

async function isShareAlive(shareKey, { timeout = 3500 } = {}) {
  if (!shareKey) return false;
  const url = `${FEBBOX_ORIGIN}/share/${encodeURIComponent(shareKey)}`;
  try {
    const resp = await timed('febbox_share_liveness', () =>
      axios.get(url, { timeout, httpsAgent, validateStatus: () => true, headers: { 'User-Agent': USER_AGENT } })
    );
    return resp.status === 200;
  } catch (err) {
    return false;
  }
}

function getProxyBases(proxyUrlOverride) {
  if (proxyUrlOverride) return [String(proxyUrlOverride).replace(/\/+$/, '')];
  const configured = process.env.ID_PROXY_URL || process.env.SHOWBOX_PROXY_URL;
  if (configured) return [String(configured).replace(/\/+$/, '')];
  if (process.env.NODE_ENV === 'test') return [];
  return DEFAULT_PROXY_BASES;
}

/**
 * Race configured ID-mapping proxy hosts concurrently with a tight 2200ms timeout.
 * Never sends any user FebBox token.
 */
async function resolveMidViaProxy(tmdbInfo, { timeout = ID_PROXY_TIMEOUT_MS, proxyBase, season = null, episode = null } = {}) {
  if (!tmdbInfo || !tmdbInfo.tmdbId) return null;
  const bases = getProxyBases(proxyBase);
  if (bases.length === 0) return null;

  const isTv = tmdbInfo.tmdbType === 'tv' || tmdbInfo.tmdbType === 'series';
  const suffix = isTv
    ? `/tv/${encodeURIComponent(tmdbInfo.tmdbId)}/${season || 1}/${episode || 1}`
    : `/movie/${encodeURIComponent(tmdbInfo.tmdbId)}`;

  const activeBases = bases.filter((base) => {
    try {
      const host = new URL(base).host;
      return !isHostCoolingDown(host);
    } catch (e) {
      return false;
    }
  });
  if (activeBases.length === 0) return null;

  const settled = await Promise.allSettled(
    activeBases.map(async (base) => {
      const host = new URL(base).host;
      try {
        const resp = await timed('id_proxy_lookup', () =>
          axios.get(`${base}${suffix}`, {
            timeout,
            httpsAgent,
            validateStatus: () => true,
            headers: { 'User-Agent': USER_AGENT, Accept: 'application/json' },
          })
        );
        if (resp.status === 200 && resp.data) {
          const mid = resp.data.mid || resp.data.id || resp.data.data?.mid || resp.data.data?.id;
          if (mid) return String(mid);
        } else if (resp.status >= 500 || resp.status === 403 || resp.status === 429) {
          markHostCooldown(host);
        }
      } catch (e) {
        markHostCooldown(host);
      }
      return null;
    })
  );

  for (const r of settled) {
    if (r.status === 'fulfilled' && r.value) return r.value;
  }
  return null;
}

async function resolveShareKeyViaFebCloudSearch(tmdbInfo, token) {
  if (!token || !tmdbInfo || !tmdbInfo.title) return null;
  const list = await client.searchFebCloud({ token, keyword: tmdbInfo.title });
  if (!Array.isArray(list) || list.length === 0) return null;

  const boxType = tmdbInfo.tmdbType === 'tv' || tmdbInfo.tmdbType === 'series' ? BOX_TYPE.tv : BOX_TYPE.movie;
  const scored = [];
  for (const item of list) {
    if (!item) continue;
    if (item.box_type && Number(item.box_type) !== boxType) continue;
    const itemTitle = item.title || item.name || '';
    const itemYear = item.year ? Number(item.year) : null;
    const score = computeMatchScore(itemTitle, itemYear, { title: tmdbInfo.title, year: tmdbInfo.year });
    const mid = item.id || item.mid;
    if (mid && score >= MIN_SCORE) {
      scored.push({ mid: String(mid), score });
    }
  }
  scored.sort((a, b) => b.score - a.score);
  if (scored.length === 0) return null;

  const candidates = await Promise.allSettled(
    scored.slice(0, 3).map((c) => client.getShareKeyFromMid({ showboxId: c.mid, boxType }))
  );
  for (const r of candidates) {
    if (r.status === 'fulfilled' && r.value) return r.value;
  }
  return null;
}

async function resolveFromShowboxQuery(query, tmdbInfo) {
  const results = await search(query);
  const ranked = pickRankedMatches(results, { title: query, year: tmdbInfo.year, tmdbType: tmdbInfo.tmdbType });

  for (const { candidate } of ranked) {
    // eslint-disable-next-line no-await-in-loop
    const idInfo = await getShowboxIdAndType(candidate.path);
    if (!idInfo) continue;
    // eslint-disable-next-line no-await-in-loop
    let shareKey = await getFebBoxShareKey(idInfo.showboxId, idInfo.boxType);
    if (!shareKey) continue;
    // eslint-disable-next-line no-await-in-loop
    let alive = await isShareAlive(shareKey);
    if (!alive) {
      incrementCounter(METRIC.STALE_SHARE);
      catalogCache.del(`sblink:${idInfo.showboxId}:${idInfo.boxType}`);
      // eslint-disable-next-line no-await-in-loop
      shareKey = await getFebBoxShareKey(idInfo.showboxId, idInfo.boxType, { skipCache: true });
      if (shareKey) {
        // eslint-disable-next-line no-await-in-loop
        alive = await isShareAlive(shareKey);
      }
    }
    if (shareKey && alive) {
      return shareKey;
    }
  }
  return null;
}

/**
 * Resolve a FebBox share key for a TMDB-identified title.
 * Only writes the winning shareKey into catalogCache to avoid race overwrites.
 */
async function resolveShareKeyForTitle(
  tmdbInfo,
  { token = null, getAltTitles = null, proxyBase = null, season = null, episode = null, deadlineAt = null } = {}
) {
  if (!tmdbInfo || !tmdbInfo.title) return null;

  const normType = tmdbInfo.tmdbType === 'tv' || tmdbInfo.tmdbType === 'series' ? 'tv' : 'movie';
  const tmdbCacheKey = tmdbInfo.tmdbId ? `share:tmdb:${normType}:${tmdbInfo.tmdbId}` : null;
  if (tmdbCacheKey) {
    const cachedShare = catalogCache.get(tmdbCacheKey);
    if (cachedShare) {
      incrementCounter(METRIC.DISCOVERY_SUCCESS);
      return cachedShare;
    }
  }

  const flightKey = tmdbCacheKey || `share:title:${normType}:${normalizeTitle(tmdbInfo.title)}:${tmdbInfo.year || ''}`;
  const isTimedOut = () => Boolean(deadlineAt && Date.now() >= deadlineAt);

  return singleFlight(flightKey, async () => {
    try {
      const boxType = normType === 'tv' ? BOX_TYPE.tv : BOX_TYPE.movie;
      let shareKey = null;

      // Strategy 1: Parallel ID-mapping proxy -> FebCloud /mbp/to_share_page
      if (!isTimedOut()) {
        const proxyMid = await resolveMidViaProxy(tmdbInfo, { proxyBase, season, episode });
        if (proxyMid) {
          shareKey = await client.getShareKeyFromMid({ showboxId: proxyMid, boxType });
        }
      }

      // Strategy 2: ShowBox public HTML search (primary title)
      if (!shareKey && !isTimedOut() && !isHostCoolingDown('www.showbox.media')) {
        shareKey = await resolveFromShowboxQuery(tmdbInfo.title, tmdbInfo);
      }

      // Strategy 2b: Lazy alternative titles
      if (!shareKey && !isTimedOut() && !isHostCoolingDown('www.showbox.media')) {
        const altTitles =
          Array.isArray(tmdbInfo.altTitles) && tmdbInfo.altTitles.length > 0
            ? tmdbInfo.altTitles
            : typeof getAltTitles === 'function'
              ? await getAltTitles()
              : [];
        for (const query of altTitles.filter((t) => t && t !== tmdbInfo.title)) {
          if (isTimedOut()) break;
          // eslint-disable-next-line no-await-in-loop
          shareKey = await resolveFromShowboxQuery(query, tmdbInfo);
          if (shareKey) break;
        }
      }

      // Strategy 3: Authenticated first-party FebCloud search fallback
      if (!shareKey && !isTimedOut() && token) {
        shareKey = await resolveShareKeyViaFebCloudSearch(tmdbInfo, token);
      }

      if (shareKey) {
        if (tmdbCacheKey) catalogCache.set(tmdbCacheKey, shareKey, SHARE_LINK_TTL_MS);
        incrementCounter(METRIC.DISCOVERY_SUCCESS);
        return shareKey;
      }

      incrementCounter(METRIC.DISCOVERY_MISS);
      return null;
    } catch (err) {
      redactError(err);
      incrementCounter(METRIC.DISCOVERY_MISS);
      return null;
    }
  });
}

module.exports = {
  search,
  pickBestMatch,
  pickRankedMatches,
  computeMatchScore,
  getShowboxIdAndType,
  getFebBoxShareKey,
  isShareAlive,
  resolveMidViaProxy,
  resolveShareKeyViaFebCloudSearch,
  resolveShareKeyForTitle,
  clearCircuitBreakers,
  BOX_TYPE,
};
