'use strict';

/**
 * Validates a resolved FebBox direct-link URL before it is handed to Stremio.
 * Sends FebCloud Referer + browser User-Agent headers on HEAD / ranged GET
 * probes so CDN hosts do not reject server probes due to missing headers.
 */

const https = require('https');
const axios = require('axios');

const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 24 });

const ALLOWED_HOST_SUFFIXES = ['febbox.com', 'febcloud.com', 'shegu.net'];
const PREFERRED_EXTENSIONS = /\.(mp4|m4v|webm|mkv)(\?|$)/i;
const USER_AGENT =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36';

function isAllowedHost(hostname) {
  if (!hostname) return false;
  const h = hostname.toLowerCase();
  return ALLOWED_HOST_SUFFIXES.some((suffix) => h === suffix || h.endsWith(`.${suffix}`));
}

function hasPreferredExtension(url) {
  try {
    const u = new URL(url);
    return PREFERRED_EXTENSIONS.test(u.pathname);
  } catch (e) {
    return false;
  }
}

function looksLikeVideoContentType(contentType) {
  if (!contentType) return false;
  const ct = contentType.toLowerCase();
  return ct.startsWith('video/') || ct === 'application/octet-stream';
}

function finalHostOf(resp, fallbackUrl) {
  const responseUrl = resp && resp.request && resp.request.res && resp.request.res.responseUrl;
  try {
    return new URL(responseUrl || fallbackUrl).hostname;
  } catch (e) {
    return null;
  }
}

async function validateDirectUrl(url, { timeout = 3000 } = {}) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch (e) {
    return { valid: false, reason: 'unparsable_url' };
  }
  if (parsed.protocol !== 'https:') {
    return { valid: false, reason: 'not_https' };
  }
  if (!hasPreferredExtension(url)) {
    return { valid: false, reason: 'unsupported_extension' };
  }
  if (!isAllowedHost(parsed.hostname)) {
    return { valid: false, reason: 'host_not_allowed' };
  }

  const probeHeaders = {
    'User-Agent': USER_AGENT,
    Referer: 'https://www.febcloud.com/',
  };
  const axiosOpts = { timeout, maxRedirects: 5, httpsAgent, headers: probeHeaders, validateStatus: () => true };

  try {
    let resp = await axios.head(url, axiosOpts);
    if (resp.status === 405 || resp.status === 501 || resp.status >= 400) {
      resp = await axios.get(url, { ...axiosOpts, headers: { ...probeHeaders, Range: 'bytes=0-1023' } });
    }
    if (!(resp.status >= 200 && resp.status < 400)) {
      return { valid: false, reason: `bad_status_${resp.status}` };
    }
    const finalHost = finalHostOf(resp, url);
    if (!isAllowedHost(finalHost)) {
      return { valid: false, reason: 'redirect_host_not_allowed' };
    }
    const contentType = resp.headers && resp.headers['content-type'];
    if (!looksLikeVideoContentType(contentType)) {
      return { valid: false, reason: `unexpected_content_type_${contentType || 'none'}` };
    }
    return { valid: true, contentType };
  } catch (err) {
    return { valid: false, reason: 'request_failed' };
  }
}

module.exports = { validateDirectUrl, isAllowedHost, hasPreferredExtension, ALLOWED_HOST_SUFFIXES };
