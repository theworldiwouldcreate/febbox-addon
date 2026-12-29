'use strict';

const https = require('https');
const axios = require('axios');
const { catalogCache } = require('../cache/ttlCache');
const { timed } = require('../metrics/metrics');

const TMDB_BASE_URL = 'https://api.themoviedb.org/3';
const DEFAULT_TMDB_API_KEY = '439c478a771f35c05022f9feabcca01c';
const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 16 });

const TMDB_METADATA_TTL_MS = 24 * 60 * 60 * 1000; // 24h

function getEffectiveTmdbApiKey() {
  if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY;
  if (process.env.NODE_ENV === 'test') return '';
  return DEFAULT_TMDB_API_KEY;
}

function yearOf(dateStr) {
  const m = /^(\d{4})/.exec(dateStr || '');
  return m ? Number(m[1]) : null;
}

function isTvMediaType(type) {
  return type === 'series' || type === 'tv';
}

/**
 * Convert an IMDb id (`tt1234567`) to a TMDB id/type.
 * Accepts both `'series'` and `'tv'` for TV lookups so tv_results are matched properly.
 */
async function convertImdbToTmdb(imdbId, expectedType, apiKey) {
  if (!imdbId || !imdbId.startsWith('tt') || !apiKey) return null;
  const wantTv = isTvMediaType(expectedType);
  const cacheKey = `tmdb:find:${imdbId}:${wantTv ? 'tv' : 'movie'}`;
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${TMDB_BASE_URL}/find/${imdbId}`;
  try {
    const resp = await timed('tmdb_find', () =>
      axios.get(url, {
        params: { api_key: apiKey, external_source: 'imdb_id' },
        timeout: 5500,
        httpsAgent,
        validateStatus: () => true,
      })
    );
    if (resp.status !== 200 || !resp.data) return null;
    const data = resp.data;
    let result = null;
    if (wantTv && data.tv_results && data.tv_results.length > 0) {
      const r = data.tv_results[0];
      result = { tmdbId: String(r.id), tmdbType: 'tv', title: r.name || r.original_name, year: yearOf(r.first_air_date) };
    } else if (!wantTv && data.movie_results && data.movie_results.length > 0) {
      const r = data.movie_results[0];
      result = { tmdbId: String(r.id), tmdbType: 'movie', title: r.title || r.original_title, year: yearOf(r.release_date) };
    } else if (data.movie_results && data.movie_results.length > 0) {
      const r = data.movie_results[0];
      result = { tmdbId: String(r.id), tmdbType: 'movie', title: r.title || r.original_title, year: yearOf(r.release_date) };
    } else if (data.tv_results && data.tv_results.length > 0) {
      const r = data.tv_results[0];
      result = { tmdbId: String(r.id), tmdbType: 'tv', title: r.name || r.original_name, year: yearOf(r.first_air_date) };
    }
    if (result) catalogCache.set(cacheKey, result, TMDB_METADATA_TTL_MS);
    return result;
  } catch (e) {
    return null;
  }
}

/**
 * Fetch metadata directly by TMDB id (supports `tmdb:12345` Stremio IDs).
 */
async function getTmdbDetails(tmdbId, expectedType, apiKey) {
  if (!tmdbId || !apiKey) return null;
  const wantTv = isTvMediaType(expectedType);
  const kind = wantTv ? 'tv' : 'movie';
  const cacheKey = `tmdb:detail:${tmdbId}:${kind}`;
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${TMDB_BASE_URL}/${kind}/${encodeURIComponent(tmdbId)}`;
  try {
    const resp = await timed('tmdb_detail', () =>
      axios.get(url, {
        params: { api_key: apiKey },
        timeout: 5500,
        httpsAgent,
        validateStatus: () => true,
      })
    );
    if (resp.status !== 200 || !resp.data) return null;
    const r = resp.data;
    const title = wantTv ? r.name || r.original_name : r.title || r.original_title;
    if (!title) return null;
    const runtimeMin = wantTv
      ? Array.isArray(r.episode_run_time) && r.episode_run_time.length > 0
        ? Number(r.episode_run_time[0])
        : Number(r.last_episode_to_air?.runtime) || null
      : Number(r.runtime) || null;
    const result = {
      tmdbId: String(r.id || tmdbId),
      tmdbType: kind,
      title,
      year: yearOf(wantTv ? r.first_air_date : r.release_date),
      ...(runtimeMin && Number.isFinite(runtimeMin) ? { runtimeSec: Math.round(runtimeMin * 60) } : {}),
    };
    catalogCache.set(cacheKey, result, TMDB_METADATA_TTL_MS);
    return result;
  } catch (e) {
    return null;
  }
}

/**
 * Resolve runtime in seconds for HLS bandwidth * duration fallback size estimation.
 * Handles TV episode lookup when `/find` omits `episode_run_time`.
 */
async function getTmdbRuntimeSec(tmdbInfo, season, episode, apiKey) {
  if (!tmdbInfo || !tmdbInfo.tmdbId || !apiKey) return null;
  if (tmdbInfo.runtimeSec && Number.isFinite(tmdbInfo.runtimeSec)) return tmdbInfo.runtimeSec;

  const wantTv = isTvMediaType(tmdbInfo.tmdbType);
  const cacheKey =
    wantTv && season && episode
      ? `tmdb:runtime:tv:${tmdbInfo.tmdbId}:${season}:${episode}`
      : `tmdb:runtime:${wantTv ? 'tv' : 'movie'}:${tmdbInfo.tmdbId}`;
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined) return cached;

  try {
    if (wantTv && season && episode) {
      const epUrl = `${TMDB_BASE_URL}/tv/${encodeURIComponent(tmdbInfo.tmdbId)}/season/${Number(season)}/episode/${Number(episode)}`;
      const epResp = await axios.get(epUrl, {
        params: { api_key: apiKey },
        timeout: 3500,
        httpsAgent,
        validateStatus: () => true,
      });
      const epMin = Number(epResp.data?.runtime);
      if (epResp.status === 200 && Number.isFinite(epMin) && epMin > 0) {
        const sec = Math.round(epMin * 60);
        catalogCache.set(cacheKey, sec, TMDB_METADATA_TTL_MS);
        return sec;
      }
    }

    const details = await getTmdbDetails(tmdbInfo.tmdbId, tmdbInfo.tmdbType, apiKey);
    const sec = details?.runtimeSec || null;
    catalogCache.set(cacheKey, sec, TMDB_METADATA_TTL_MS);
    return sec;
  } catch (e) {
    return null;
  }
}

async function getAlternativeTitles(tmdbId, tmdbType, apiKey) {
  if (!tmdbId || !apiKey) return [];
  const kind = isTvMediaType(tmdbType) ? 'tv' : 'movie';
  const cacheKey = `tmdb:alt:${tmdbId}:${kind}`;
  const cached = catalogCache.get(cacheKey);
  if (cached !== undefined) return cached;

  const url = `${TMDB_BASE_URL}/${kind}/${tmdbId}/alternative_titles`;
  try {
    const resp = await timed('tmdb_alt_titles', () =>
      axios.get(url, { params: { api_key: apiKey }, timeout: 5500, httpsAgent, validateStatus: () => true })
    );
    if (resp.status !== 200 || !resp.data) return [];
    const raw = resp.data.titles || resp.data.results || [];
    const isAscii = (s) => /^[\x20-\x7E]+$/.test(s || '');
    const seen = new Set();
    const out = [];
    for (const t of raw) {
      const title = (t && t.title) || '';
      if (!isAscii(title)) continue;
      const key = title.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(title);
    }
    catalogCache.set(cacheKey, out, TMDB_METADATA_TTL_MS);
    return out;
  } catch (e) {
    return [];
  }
}

/**
 * Parse a Stremio media id into { imdbId, tmdbId, showboxId, season, episode }.
 * Supports `tt1234567[:1:2]`, `tmdb:12345[:1:2]`, and `sb:4059[:1:2]`.
 */
function parseSeriesId(stremioId) {
  const raw = String(stremioId || '').replace(/\.json$/, '');
  const parts = raw.split(':');
  if (parts[0] === 'tmdb' && parts[1]) {
    return {
      imdbId: null,
      tmdbId: parts[1],
      showboxId: null,
      season: parts[2] ? Number(parts[2]) : null,
      episode: parts[3] ? Number(parts[3]) : null,
    };
  }
  if (parts[0] === 'sb' && parts[1]) {
    return {
      imdbId: null,
      tmdbId: null,
      showboxId: parts[1],
      season: parts[2] ? Number(parts[2]) : null,
      episode: parts[3] ? Number(parts[3]) : null,
    };
  }
  return {
    imdbId: parts[0] || '',
    tmdbId: null,
    showboxId: null,
    season: parts[1] ? Number(parts[1]) : null,
    episode: parts[2] ? Number(parts[2]) : null,
  };
}

module.exports = {
  convertImdbToTmdb,
  getTmdbDetails,
  getTmdbRuntimeSec,
  getAlternativeTitles,
  parseSeriesId,
  getEffectiveTmdbApiKey,
  DEFAULT_TMDB_API_KEY,
};
