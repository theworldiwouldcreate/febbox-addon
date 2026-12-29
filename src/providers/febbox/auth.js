'use strict';

/**
 * FebBox / FebCloud `ui` token normalization and shape validation.
 * Keeps the full cookie value intact (never truncates eyJ... tokens down to uid),
 * strips surrounding quotes and `ui=` prefix, and safely decodes % sequences.
 * Never logs the token itself.
 */

function normalizeToken(raw) {
  if (typeof raw !== 'string') return '';
  let t = raw.trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    t = t.slice(1, -1).trim();
  }
  if (t.toLowerCase().startsWith('ui=')) {
    t = t.slice(3).trim();
  }
  if (/%[0-9a-f]{2}/i.test(t)) {
    try {
      t = decodeURIComponent(t).trim();
    } catch (e) {
      // Keep original string if malformed percent-encoding
    }
  }
  if (t.toLowerCase().startsWith('ui=')) {
    t = t.slice(3).trim();
  }
  return t;
}

/** Basic shape check: FebBox `ui` cookie values can be up to 2048 chars. */
function isPlausibleToken(token) {
  if (typeof token !== 'string') return false;
  const t = normalizeToken(token);
  if (t.length < 8 || t.length > 2048) return false;
  if (/[\r\n\t\s]/.test(t)) return false;
  return true;
}

/** Build the Cookie header value FebBox expects. */
function toCookieHeader(token) {
  return `ui=${normalizeToken(token)}`;
}

module.exports = { normalizeToken, isPlausibleToken, toCookieHeader };
