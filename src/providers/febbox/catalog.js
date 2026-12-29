'use strict';

/**
 * Problem A — ShowBox / FebCloud catalog search + FebBox share-key resolution.
 *
 * Resilient, fast multi-strategy discovery:
 *  1. Cached share key by TMDB id (2h TTL) + single-flight deduplication
 *  2. Configurable ID-mapping proxy -> FebCloud `/mbp/to_share_page` (no user token sent)
 *  3. Public `www.showbox.media` HTML search -> detail page -> `share_link`
 *     with a 5-minute Cloudflare challenge circuit breaker so CF-blocked IPs
 *     skip straight through in 0ms instead of hanging
 *  4. Lazy TMDB alternative/romanized titles fallback (only fetched if primary misses)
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

const SEARCH_TTL_MS = 6 * 60 * 60 * 1000; // 6h
const CONTENT_ID_TTL_MS = 12 * 60 * 60 * 1000; // 12h
const SHARE_LINK_TTL_MS = 2 * 60 * 60 * 1000; // 2h
const CF_COOLDOWN_MS = 5 * 60 * 1000; // 5m circuit breaker on Cloudflare/proxy blocks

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

// ShowBox `type` param on /index/share_link: 1 = movie, 2 = tv show.
const BOX_TYPE = { movie: 1, tv: 2 };

function normalizeTitle(t) {
  return String(t || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Free-text search against ShowBox's public HTML search page.
 * Guarded by a 5-minute Cloudflare challenge circuit breaker.
 * @returns {Promise<Array<{title:string, year:?number, tmdbType:'movie'|'tv', path:string}>>}
 */
async function search(title, { timeout = 5000 } = {}) {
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
  const wantType = tmdbType === 'tv' ? 'tv' : 'movie';
  const scored = [];
  for (const r of results) {
    if (!r || r.tmdbType !== wantType) continue;
    const score = computeMatchScore(r.title, r.year, { title, year });
    if (score >= MIN_SCORE) scored.push({ candidate: r, score });
  }
  scored.sort((a, b) => b.score - a.score);
  return scored;
}

async function getShowboxIdAndType(path, { timeout = 5000 } = {}) {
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

async function getFebBoxShareKey(showboxId, boxType, { timeout = 5000, skipCache = false } = {}) {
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

async function isShareAlive(shareKey, { timeout = 4000 } = {}) {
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
  if (process.env.SHOWBOX_PROXY_URL) return [String(process.env.SHOWBOX_PROXY_URL).replace(/\/+$/, '')];
  if (process.env.NODE_ENV === 'test') return [];
  return DEFAULT_PROXY_BASES;
}

/**
 * Look up a ShowBox media id (`mid`) from a configured ID-mapping proxy
 * without sending any user FebBox token. Uses per-host circuit breakers
 * so unreachable proxies fail in 0ms on subsequent requests.
 */
async function resolveMidViaProxy(tmdbInfo, { timeout = 3000, proxyBase } = {}) {
  if (!tmdbInfo || !tmdbInfo.tmdbId) return null;
  const bases = getProxyBases(proxyBase);
  if (bases.length === 0) return null;

  const mediaType = tmdbInfo.tmdbType === 'tv' ? 'tv' : 'movie';
  const suffix =
    mediaType === 'tv'
      ? `/tv/${encodeURIComponent(tmdbInfo.tmdbId)}/1/1`
      : `/movie/${encodeURIComponent(tmdbInfo.tmdbId)}`;

  for (const base of bases) {
    let host;
    try {
      host = new URL(base).host;
    } catch (e) {
      continue;
    }
    if (isHostCoolingDown(host)) continue;

    try {
      // eslint-disable-next-line no-await-in-loop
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
  }
  return null;
}

/**
 * Search FebCloud directly using the user's own session cookie when public
 * ShowBox search and ID proxies are unavailable.
 */
async function resolveShareKeyViaFebCloudSearch(tmdbInfo, token) {
  if (!token || !tmdbInfo || !tmdbInfo.title) return null;
  const list = await client.searchFebCloud({ token, keyword: tmdbInfo.title });
  if (!Array.isArray(list) || list.length === 0) return null;

  const boxType = tmdbInfo.tmdbType === 'tv' ? BOX_TYPE.tv : BOX_TYPE.movie;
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
  for (const candidate of scored.slice(0, 3)) {
    // eslint-disable-next-line no-await-in-loop
    const shareKey = await client.getShareKeyFromMid({ showboxId: candidate.mid, boxType });
    if (shareKey) return shareKey;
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
 * Deduplicated via singleFlight and cached by TMDB id for fast repeat lookups.
 */
async function resolveShareKeyForTitle(tmdbInfo, { token = null, getAltTitles = null, proxyBase = null } = {}) {
  if (!tmdbInfo || !tmdbInfo.title) return null;

  const tmdbCacheKey = tmdbInfo.tmdbId ? `share:tmdb:${tmdbInfo.tmdbType || 'movie'}:${tmdbInfo.tmdbId}` : null;
  if (tmdbCacheKey) {
    const cachedShare = catalogCache.get(tmdbCacheKey);
    if (cachedShare) {
      incrementCounter(METRIC.DISCOVERY_SUCCESS);
      return cachedShare;
    }
  }

  const flightKey = tmdbCacheKey || `share:title:${tmdbInfo.tmdbType || 'movie'}:${normalizeTitle(tmdbInfo.title)}:${tmdbInfo.year || ''}`;
  return singleFlight(flightKey, async () => {
    try {
      const boxType = tmdbInfo.tmdbType === 'tv' ? BOX_TYPE.tv : BOX_TYPE.movie;
      let shareKey = null;

      // Strategy 1: Public ID-mapping proxy -> FebCloud /mbp/to_share_page
      const proxyMid = await resolveMidViaProxy(tmdbInfo, { proxyBase });
      if (proxyMid) {
        shareKey = await client.getShareKeyFromMid({ showboxId: proxyMid, boxType });
      }

      // Strategy 2: ShowBox public HTML search (primary title)
      if (!shareKey && !isHostCoolingDown('www.showbox.media')) {
        shareKey = await resolveFromShowboxQuery(tmdbInfo.title, tmdbInfo);
      }

      // Strategy 2b: Lazy alternative titles (only if primary missed and ShowBox isn't blocked)
      if (!shareKey && !isHostCoolingDown('www.showbox.media')) {
        const altTitles =
          Array.isArray(tmdbInfo.altTitles) && tmdbInfo.altTitles.length > 0
            ? tmdbInfo.altTitles
            : typeof getAltTitles === 'function'
              ? await getAltTitles()
              : [];
        for (const query of altTitles.filter((t) => t && t !== tmdbInfo.title)) {
          // eslint-disable-next-line no-await-in-loop
          shareKey = await resolveFromShowboxQuery(query, tmdbInfo);
          if (shareKey) break;
        }
      }

      // Strategy 3: Authenticated first-party FebCloud search fallback
      if (!shareKey && token) {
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
