'use strict';

const https = require('https');
const axios = require('axios');
const { toCookieHeader, isPlausibleToken } = require('./auth');
const { FebBoxError } = require('./types');
const { redactError } = require('../../security/redact');
const { incrementCounter, METRIC } = require('../../metrics/metrics');

// SSRF hardening: this client only ever talks to a fixed, hardcoded allowlist
// of first-party FebBox/FebCloud hosts. No user input ever selects the outbound host.
// Note: www.febbox.com now 301-redirects all requests to www.febcloud.com;
// targeting www.febcloud.com directly avoids an extra redirect round-trip per call.
const FEBBOX_ORIGIN = 'https://www.febcloud.com';
const ALLOWED_HOSTS = new Set(['www.febcloud.com', 'www.febbox.com']);

const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 32 });
const DEFAULT_TIMEOUT_MS = 8000;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function assertAllowedUrl(url) {
  const u = new URL(url);
  if (!ALLOWED_HOSTS.has(u.host)) {
    throw new Error(`Refusing to contact non-allowlisted host: ${u.host}`);
  }
  return u;
}

/**
 * Perform a GET or POST against a fixed FebCloud/FebBox path with retry-on-transient-error only.
 * Never retries on 401/403/429 (would look like credential stuffing / hammer quota).
 */
async function febboxRequest(method, path, { origin = FEBBOX_ORIGIN, token, shareKey, params, data, headers, timeout } = {}) {
  const url = `${origin}${path}`;
  assertAllowedUrl(url);
  if (token && !isPlausibleToken(token)) {
    throw new FebBoxError('Malformed FebBox token', 'AUTH_INVALID');
  }

  const reqHeaders = {
    'User-Agent': USER_AGENT,
    'X-Requested-With': 'XMLHttpRequest',
    Accept: 'application/json, text/javascript, */*; q=0.01',
    Origin: origin,
    Referer: shareKey ? `${origin}/share/${encodeURIComponent(shareKey)}` : `${origin}/`,
    ...(token ? { Cookie: toCookieHeader(token) } : {}),
    ...headers,
  };

  const maxAttempts = 2; // 1 initial + 1 fast retry on transient socket errors
  let lastErr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    try {
      const resp = await axios({
        method,
        url,
        params,
        data,
        headers: reqHeaders,
        timeout: timeout || DEFAULT_TIMEOUT_MS,
        httpsAgent,
        validateStatus: () => true,
        maxRedirects: 3,
      });
      return classifyResponse(resp);
    } catch (err) {
      lastErr = err;
      const transient = err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT' ||
        err.code === 'ECONNRESET' || err.code === 'ENOTFOUND';
      if (!transient || attempt === maxAttempts) {
        throw toFebBoxError(err);
      }
      await new Promise((r) => setTimeout(r, 200 * attempt));
    }
  }
  throw toFebBoxError(lastErr);
}

async function febboxGet(path, opts) {
  return febboxRequest('GET', path, opts);
}

function classifyResponse(resp) {
  if (resp.status === 401 || resp.status === 403) {
    throw new FebBoxError('FebBox rejected the token (unauthorized)', 'AUTH_INVALID');
  }
  if (resp.status === 429) {
    incrementCounter(METRIC.FEBBOX_RATE_LIMITED);
    throw new FebBoxError('FebBox rate-limited this request', 'RATE_LIMITED');
  }
  if (resp.status === 404) {
    throw new FebBoxError('FebBox resource not found', 'NOT_FOUND');
  }
  if (resp.status >= 500) {
    throw new FebBoxError(`FebBox upstream error (status ${resp.status})`, 'UPSTREAM_ERROR');
  }
  if (resp.status !== 200) {
    throw new FebBoxError(`Unexpected FebBox status ${resp.status}`, 'UPSTREAM_ERROR');
  }
  return resp.data;
}

function toFebBoxError(err) {
  if (err instanceof FebBoxError) return err;
  const safe = redactError(err);
  if (err && (err.code === 'ECONNABORTED' || err.code === 'ETIMEDOUT')) {
    return new FebBoxError(`FebBox request timed out: ${safe.message}`, 'UPSTREAM_TIMEOUT');
  }
  return new FebBoxError(`FebBox request failed: ${safe.message}`, 'UPSTREAM_ERROR');
}

/** GET /file/file_share_list — list files/folders in a share. */
async function listShareFiles({ token, shareKey, parentId = 0 }) {
  if (!shareKey) throw new FebBoxError('shareKey is required', 'NOT_FOUND');
  const data = await febboxGet('/file/file_share_list', {
    token,
    shareKey,
    params: { share_key: shareKey, pwd: '', parent_id: parentId, is_html: 0 },
  });
  if (data && data.code === -1) {
    throw new FebBoxError('FebBox share not found or expired', 'NOT_FOUND');
  }
  const list = data && data.data && Array.isArray(data.data.file_list) ? data.data.file_list : [];
  return list.map((f) => ({
    fid: String(f.fid),
    name: f.file_name || f.name || '',
    isDir: Boolean(f.is_dir) || f.type === 'folder',
    size: f.file_size || f.size || null,
    sizeBytes: Number(f.file_size_bytes) || undefined,
    raw: undefined,
  }));
}

/** GET /console/video_quality_list — resolve a file to direct quality links. */
async function getVideoQualityLinks({ token, shareKey, fid }) {
  if (!fid) throw new FebBoxError('fid is required', 'NOT_FOUND');
  const data = await febboxGet('/console/video_quality_list', {
    token,
    shareKey,
    params: { fid, ...(shareKey ? { share_key: shareKey } : {}) },
  });
  if (typeof data === 'string') return data;
  return data && typeof data.html === 'string' ? data.html : '';
}

/**
 * Fallback quality resolver via /file/player when /console/video_quality_list
 * returns empty HTML. Returns raw text/HTML or JSON stringified for parsing.
 */
async function getPlayerQualityLinks({ token, shareKey, fid }) {
  if (!fid || !shareKey) return '';
  try {
    const body = new URLSearchParams({ fid: String(fid), share_key: String(shareKey) }).toString();
    const data = await febboxRequest('POST', '/file/player', {
      token,
      shareKey,
      data: body,
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 6000,
    });
    if (typeof data === 'string') return data;
    if (data && typeof data.html === 'string') return data.html;
    return data ? JSON.stringify(data) : '';
  } catch (err) {
    if (err instanceof FebBoxError && err.code === 'AUTH_INVALID') throw err;
    return '';
  }
}

/** GET /mbp/to_share_page — map a ShowBox media id + box_type (1=movie, 2=tv) to a FebBox share key. */
async function getShareKeyFromMid({ showboxId, boxType = 1, timeout = 6000 } = {}) {
  if (!showboxId) return null;
  try {
    const data = await febboxGet('/mbp/to_share_page', {
      params: { box_type: boxType, mid: String(showboxId), json: 1 },
      timeout,
    });
    if (!data || data.code !== 1 || !data.data) return null;
    const shareLink = data.data.share_link || data.data.shareLink;
    if (!shareLink || typeof shareLink !== 'string') return null;
    return shareLink.split('/').filter(Boolean).pop() || null;
  } catch (err) {
    return null;
  }
}

/** GET /search/index — authenticated first-party FebCloud search fallback. */
async function searchFebCloud({ token, keyword, timeout = 6000 } = {}) {
  if (!token || !keyword) return [];
  try {
    const data = await febboxGet('/search/index', {
      token,
      params: { keyword, json: 1 },
      timeout,
    });
    const list = (data && data.data && data.data.list) || (data && data.data) || [];
    return Array.isArray(list) ? list : [];
  } catch (err) {
    return [];
  }
}

/** GET /console/user_cards — account quota lookup. */
async function getQuota({ token }) {
  const data = await febboxGet('/console/user_cards', { token });
  const flow = data && data.data && data.data.flow;
  if (!flow) {
    throw new FebBoxError('Unexpected quota response shape', 'UPSTREAM_ERROR');
  }
  const limitMB = Number(flow.traffic_limit_mb) || 0;
  const usageMB = Number(flow.traffic_usage_mb) || 0;
  return {
    limitMB,
    usageMB,
    remainingMB: limitMB - usageMB,
    isVip: Boolean(flow.is_vip),
  };
}

module.exports = {
  listShareFiles,
  getVideoQualityLinks,
  getPlayerQualityLinks,
  getShareKeyFromMid,
  searchFebCloud,
  getQuota,
  FEBBOX_ORIGIN,
};
