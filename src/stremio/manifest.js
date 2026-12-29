'use strict';

const pkg = require('../../package.json');

/**
 * Build the Stremio manifest. No user data embedded — config is per-URL.
 * @param {boolean} isConfigured - true when this manifest was requested
 *   with a URL that already decodes to a valid per-user config token.
 * @param {string} [baseUrl] - origin (protocol+host) of the running server.
 * @param {{label?:string}} [options] - optional custom addon label.
 */
function buildManifest(isConfigured = false, baseUrl = '', options = {}) {
  const rawLabel = typeof options?.label === 'string' ? options.label.trim().slice(0, 32) : '';
  const safeSlug = rawLabel ? rawLabel.toLowerCase().replace(/[^a-z0-9]+/g, '').slice(0, 20) : '';
  return {
    id: safeSlug ? `community.febboxaddon.${safeSlug}` : 'community.febboxaddon',
    version: pkg.version || '0.1.0',
    name: rawLabel ? `FebBox Addon (${rawLabel})` : 'FebBox Addon',
    description:
      'Streams movies and TV shows from FebBox\'s catalog, using your own FebBox account to access it. ' +
      'You must supply your own FebBox `ui` token via the configuration page.',
    logo: baseUrl ? `${baseUrl}/assets/icon.png` : undefined,
    resources: ['stream'],
    types: ['movie', 'series'],
    idPrefixes: ['tt', 'tmdb', 'sb'],
    catalogs: [],
    behaviorHints: {
      configurable: true,
      configurationRequired: !isConfigured,
    },
    stremioAddonsConfig: {
      issuer: 'https://stremio-addons.net',
      signature:
        'eyJhbGciOiJkaXIiLCJlbmMiOiJBMTI4Q0JDLUhTMjU2In0..bJWQxRQZcfVHzDRQT_7LAw.haTd0Ks26xnMW-mWeq2tvpj3GhoVMhp4N9GDbk6LnadQl_75ICXEAlrOicJD7vLiR3b09vRLfCrdymmNucc-IrVxcc49toY-rO0LIyf0NKACmmFkeRQOcK90qdgcIE9u.lG09mNG-jJ4jwFVmjZH2jQ',
    },
  };
}

module.exports = { buildManifest };
