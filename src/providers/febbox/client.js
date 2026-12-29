'use strict';

const https = require('https');
const axios = require('axios');
const { toCookieHeader, isPlausibleToken } = require('./auth');
const { FebBoxError } = require('./types');
const { redactError } = require('../../security/redact');
const { incrementCounter, METRIC } = require('../../metrics/metrics');

// SSRF hardening: this client only ever talks to a fixed, hardcoded allowlist
// of first-party FebBox/FebCloud hosts. No user input ever selects the outbound host.
const FEBBOX_ORIGIN = 'https://www.febcloud.com';
const ALLOWED_HOSTS = new Set(['www.febcloud.com', 'www.febbox.com']);

const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 32 });
const DEFAULT_TIMEOUT_MS = 6500;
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
 * Never retries on 401/403/429 or login redirects.
 */
async function febboxRequest(
  method,
  path,
  { origin = FEBBOX_ORIGIN, token, shareKey, params, data, headers, timeout, maxRedirects = 3 } = {}
) {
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

  const maxAttempts = 2;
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
        maxRedirects,
      });
      return classifyResponse(resp);
    } catch (err) {
      lastErr = err;
      const transient =
        err.code === 'ECONNABORTED' ||
        err.code === 'ETIMEDOUT' ||
        err.code === 'ECONNRESET' ||
        err.code === 'ENOTFOUND';
      if (!transient || attempt === maxAttempts) {
        throw toFebBoxError(err);
      }
      await new Promise((r) => setTimeout(r, 150 * attempt));
    }
  }
  throw toFebBoxError(lastErr);
}

async function febboxGet(path, opts) {
  return febboxRequest('GET', path, opts);
}

function isLoginRejectionPayload(body) {
  if (!body || typeof body !== 'object') return false;
  if (body.login_required === 1 || body.login_required === true) return true;
  if (body.code === -1 && typeof body.msg === 'string' && /login/i.test(body.msg)) return true;
  if (typeof body.redirect === 'string' && /\/login/i.test(body.redirect)) return true;
  return false;
}

function classifyResponse(resp) {
  if (resp.status >= 300 && resp.status < 400) {
    const loc = String((resp.headers && resp.headers.location) || '');
    if (/\/login/i.test(loc)) {
      throw new FebBoxError('FebBox rejected the token (login redirect)', 'AUTH_INVALID');
    }
    throw new FebBoxError(`Unexpected FebBox redirect (${resp.status})`, 'UPSTREAM_ERROR');
  }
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
  if (isLoginRejectionPayload(resp.data)) {
    throw new FebBoxError('FebBox rejected the token (login required)', 'AUTH_INVALID');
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

/** GET /console/video_quality_list — resolve a file to quality links. */
async function getVideoQualityLinks({ token, shareKey, fid }) {
  if (!fid) throw new FebBoxError('fid is required', 'NOT_FOUND');
  const data = await febboxGet('/console/video_quality_list', {
    token,
    shareKey,
    params: { fid, ...(shareKey ? { share_key: shareKey } : {}) },
    maxRedirects: 0,
  });
  if (typeof data === 'string') return data;
  if (data && typeof data.html === 'string') return data.html;
  return data ? JSON.stringify(data) : '';
}

/**
 * POST /file/player — primary/fallback player stream extractor.
 * Supports optional v4 query mode when initial POST yields empty output.
 */
async function getPlayerQualityLinks({ token, shareKey, fid, v4 = false } = {}) {
  if (!fid || !shareKey) return '';
  try {
    const data = v4
      ? await febboxRequest('GET', '/file/player', {
          token,
          shareKey,
          params: { fid: String(fid), share_key: String(shareKey), action: 'febbox_video_quality_list_v4' },
          timeout: 6000,
          maxRedirects: 0,
        })
      : await febboxRequest('POST', '/file/player', {
          token,
          shareKey,
          data: new URLSearchParams({ fid: String(fid), share_key: String(shareKey) }).toString(),
          headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
          timeout: 6000,
          maxRedirects: 0,
        });
    if (typeof data === 'string') return data;
    if (data && typeof data.html === 'string') return data.html;
    return data ? JSON.stringify(data) : '';
  } catch (err) {
    if (err instanceof FebBoxError && err.code === 'AUTH_INVALID') throw err;
    return '';
  }
}

/**
 * POST /file/file_download — extract direct ORG download_url / file_url.
 */
async function getFileDownloadLink({ token, shareKey, fid } = {}) {
  if (!fid || !shareKey) return null;
  try {
    const data = await febboxRequest('POST', '/file/file_download', {
      token,
      shareKey,
      data: new URLSearchParams({ fid: String(fid), share_key: String(shareKey) }).toString(),
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      timeout: 6000,
      maxRedirects: 0,
    });
    const first = Array.isArray(data?.data) ? data.data[0] : data?.data;
    const url = first?.download_url || first?.url || first?.file_url || '';
    if (!url || typeof url !== 'string') return null;
    return {
      url,
      size: first?.file_size || first?.size || null,
      sizeBytes: Number(first?.file_size_bytes) || undefined,
    };
  } catch (err) {
    if (err instanceof FebBoxError && err.code === 'AUTH_INVALID') throw err;
    return null;
  }
}

/** GET /mbp/to_share_page — map a ShowBox media id + box_type (1=movie, 2=tv) to a FebBox share key. */
async function getShareKeyFromMid({ showboxId, boxType = 1, timeout = 5000 } = {}) {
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
async function searchFebCloud({ token, keyword, timeout = 5000 } = {}) {
  if (!token || !keyword) return [];
  try {
    const data = await febboxGet('/search/index', {
      token,
      params: { keyword, json: 1 },
      timeout,
      maxRedirects: 0,
    });
    const list = (data && data.data && data.data.list) || (data && data.data) || [];
    return Array.isArray(list) ? list : [];
  } catch (err) {
    return [];
  }
}

/** GET /console/user_cards — account quota & cookie validity lookup with manual redirect detection. */
async function getQuota({ token }) {
  const data = await febboxGet('/console/user_cards', { token, maxRedirects: 0 });
  const flow = data && data.data && data.data.flow;
  if (!flow) {
    throw new FebBoxError('Unexpected quota response shape', 'UPSTREAM_ERROR');
  }
  const limitMB = Number(flow.traffic_limit_mb ?? flow.flow_total_mb) || 0;
  const usageMB = Number(flow.traffic_usage_mb ?? flow.flow_used_mb) || 0;
  return {
    limitMB,
    usageMB,
    remainingMB: Math.max(0, limitMB - usageMB),
    isVip: Boolean(flow.is_vip),
  };
}

module.exports = {
  listShareFiles,
  getVideoQualityLinks,
  getPlayerQualityLinks,
  getFileDownloadLink,
  getShareKeyFromMid,
  searchFebCloud,
  getQuota,
  FEBBOX_ORIGIN,
  USER_AGENT,
};
