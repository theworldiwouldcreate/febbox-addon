'use strict';

const cheerio = require('cheerio');

function isHlsUrl(url) {
  return /\.m3u8(\?|$)/i.test(String(url || ''));
}

function extractQualityFromUrl(url) {
  if (!url) return '';
  try {
    const u = new URL(url, 'https://www.febcloud.com');
    return u.searchParams.get('quality') || u.searchParams.get('q') || u.searchParams.get('res') || '';
  } catch (e) {
    const m = String(url).match(/[?&](?:quality|q|res)=([^&#]+)/i);
    return m ? decodeURIComponent(m[1]) : '';
  }
}

/**
 * Parse a normalized quality label ("2160p", "1080p", "720p", ...) from free text / URL params.
 * HLS URLs without an explicit resolution map to 'Unknown' (never mislabeled as 'ORG').
 */
function parseQualityFromLabel(label, { isHls = false, url = '' } = {}) {
  const urlHint = url ? extractQualityFromUrl(url) : '';
  const combined = [label, urlHint].filter(Boolean).join(' ');
  const urlIsHls = isHls || isHlsUrl(url);

  if (!combined) return urlIsHls ? 'Unknown' : 'ORG';
  const l = String(combined).toLowerCase();
  if (!urlIsHls && (/\borg\b/i.test(l) || l.includes('original'))) return 'ORG';
  if (l.includes('2160p') || l.includes('2160') || /\b4k\b/.test(l) || l.includes('uhd')) return '2160p';
  if (l.includes('1440p') || l.includes('1440') || /\b2k\b/.test(l)) return '1440p';
  if (l.includes('1080p') || l.includes('1080') || /\bfhd\b/.test(l)) return '1080p';
  if (l.includes('720p') || l.includes('720')) return '720p';
  if (l.includes('480p') || l.includes('480')) return '480p';
  if (l.includes('360p') || l.includes('360')) return '360p';
  if (l.includes('240p') || l.includes('240')) return '240p';
  if (/\bhd\b/.test(l)) return '720p';
  if (/\bsd\b/.test(l)) return '480p';
  return urlIsHls ? 'Unknown' : 'ORG';
}

function extractCodecDetails(text) {
  if (!text || typeof text !== 'string') return [];
  const details = new Set();
  const l = text.toLowerCase();

  if (l.includes('dolby vision') || l.includes('dovi') || l.includes('.dv.')) details.add('DV');
  if (l.includes('hdr10+') || l.includes('hdr10plus')) details.add('HDR10+');
  else if (l.includes('hdr')) details.add('HDR');
  if (l.includes('sdr')) details.add('SDR');

  if (l.includes('av1')) details.add('AV1');
  else if (l.includes('h265') || l.includes('x265') || l.includes('hevc')) details.add('H.265');
  else if (l.includes('h264') || l.includes('x264') || l.includes('avc')) details.add('H.264');

  if (l.includes('atmos')) details.add('Atmos');
  if (l.includes('truehd') || l.includes('true-hd')) details.add('TrueHD');
  if (l.includes('dts-hd ma') || l.includes('dtshdma')) details.add('DTS-HD MA');
  else if (l.includes('dts-hd')) details.add('DTS-HD');
  else if (l.includes('dts')) details.add('DTS');

  if (l.includes('eac3') || l.includes('e-ac-3') || l.includes('dd+') || l.includes('ddplus')) details.add('EAC3');
  else if (l.includes('ac3') || (l.includes('dd') && !l.includes('dd+'))) details.add('AC3');

  if (l.includes('aac')) details.add('AAC');
  if (l.includes('opus')) details.add('Opus');
  if (l.includes('mp3')) details.add('MP3');

  if (l.includes('10bit') || l.includes('10-bit')) details.add('10-bit');
  else if (l.includes('8bit') || l.includes('8-bit')) details.add('8-bit');

  return Array.from(details);
}

function parseSizeToBytes(sizeString) {
  if (typeof sizeString === 'number' && Number.isFinite(sizeString) && sizeString > 0) {
    return Math.floor(sizeString);
  }
  if (!sizeString || typeof sizeString !== 'string') return Number.MAX_SAFE_INTEGER;
  const s = sizeString.toLowerCase();
  if (s.includes('unknown') || s.includes('n/a')) return Number.MAX_SAFE_INTEGER;
  const units = { tb: 1024 ** 4, gb: 1024 ** 3, mb: 1024 ** 2, kb: 1024, b: 1 };
  const match = s.match(/([\d.]+)\s*(tb|gb|mb|kb|b)/);
  if (match) {
    const value = parseFloat(match[1]);
    const unit = units[match[2]];
    if (!Number.isNaN(value) && unit) return Math.floor(value * unit);
  }
  return Number.MAX_SAFE_INTEGER;
}

function formatBytesLabel(bytes) {
  if (!Number.isFinite(bytes) || bytes <= 0 || bytes >= Number.MAX_SAFE_INTEGER) return undefined;
  const gb = bytes / (1024 ** 3);
  if (gb >= 1) return `${gb.toFixed(2)} GB`;
  const mb = bytes / (1024 ** 2);
  if (mb >= 1) return `${mb.toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

const QUALITY_ORDER = { '2160p': 0, '1440p': 1, '1080p': 2, '720p': 3, '480p': 4, '360p': 5, '240p': 6, ORG: 7, Unknown: 8 };

function sortStreamsByQuality(streams) {
  return [...streams].sort((a, b) => {
    const oa = QUALITY_ORDER[a.quality] ?? 10;
    const ob = QUALITY_ORDER[b.quality] ?? 10;
    if (oa !== ob) return oa - ob;
    return parseSizeToBytes(b.size) - parseSizeToBytes(a.size);
  });
}

function normalizeCandidateUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  let u = rawUrl
    .replace(/&amp;/g, '&')
    .replace(/\\u0026/gi, '&')
    .replace(/\\\//g, '/')
    .trim();
  if (u.startsWith('//')) u = `https:${u}`;
  return /^https?:\/\//i.test(u) ? u : '';
}

function filterExplicitHlsMasterRows(items) {
  const hasExplicitHls = items.some((item) => isHlsUrl(item.url) && item.quality && item.quality !== 'Unknown');
  if (!hasExplicitHls) return items;
  return items.filter((item) => !(isHlsUrl(item.url) && item.quality === 'Unknown'));
}

/**
 * Parse `.file_quality` HTML, `/file/player` JSON (`quality_list`, `sources`,
 * `file_quality_list`, `data.list`, `list`), and embedded player JS objects.
 */
function parseQualityListHtml(raw) {
  if (!raw || typeof raw !== 'string') return [];
  const trimmed = raw.trim();
  const out = [];
  const seenUrls = new Set();

  const pushCandidate = (urlRaw, qualityHint, nameHint, sizeHint, speedHint) => {
    const url = normalizeCandidateUrl(urlRaw);
    if (!url || seenUrls.has(url)) return;
    seenUrls.add(url);
    const hls = isHlsUrl(url);
    out.push({
      url,
      quality: parseQualityFromLabel(qualityHint || nameHint, { isHls: hls, url }),
      name: nameHint ? String(nameHint).trim() : undefined,
      size: sizeHint ? String(sizeHint).trim() : undefined,
      speed: speedHint ? String(speedHint).trim() : undefined,
    });
  };

  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      const parsed = JSON.parse(trimmed);
      const list =
        (Array.isArray(parsed) && parsed) ||
        parsed?.quality_list ||
        parsed?.file_quality_list ||
        parsed?.sources ||
        parsed?.data?.quality_list ||
        parsed?.data?.file_quality_list ||
        parsed?.data?.sources ||
        parsed?.data?.list ||
        parsed?.list ||
        [];
      if (Array.isArray(list)) {
        for (const q of list) {
          const url = q?.url || q?.file_url || q?.download_url || q?.src || q?.file;
          pushCandidate(url, q?.quality || q?.label || q?.res || q?.name, q?.name, q?.size || q?.file_size);
        }
      }
      if (typeof parsed?.html === 'string' && parsed.html.trim()) {
        for (const item of parseQualityListHtml(parsed.html)) {
          pushCandidate(item.url, item.quality, item.name, item.size, item.speed);
        }
      }
      if (out.length > 0) return filterExplicitHlsMasterRows(out);
    } catch (e) {
      // Fall through to HTML / JS extraction
    }
  }

  const unescaped = trimmed.replace(/\\u0026/gi, '&').replace(/\\\//g, '/');
  const $ = cheerio.load(unescaped);
  $('.file_quality').each((_, el) => {
    const $el = $(el);
    pushCandidate(
      $el.attr('data-url'),
      $el.attr('data-quality') || $el.find('.name').text(),
      $el.find('.name').text(),
      $el.find('.size').text(),
      $el.find('.speed span').text()
    );
  });

  if (out.length === 0) {
    // Embedded player JS objects: { url: "...", quality: "..." } or { file: "...", label: "..." }
    const objRe = /["']?(?:url|file|src)["']?\s*:\s*["'](https?:\/\/[^"']+)["'](?:[^}]{0,200}?["']?(?:quality|label|res)["']?\s*:\s*["']([^"']+)["'])?/gi;
    let m;
    while ((m = objRe.exec(unescaped)) !== null) {
      pushCandidate(m[1], m[2] || '', '', undefined, undefined);
    }
  }

  return filterExplicitHlsMasterRows(out);
}

function matchesEpisode(filename, season, episode, { inSeasonFolder = false } = {}) {
  if (!filename || season == null || episode == null) return false;
  const sNum = Number(season);
  const eNum = Number(episode);
  const s = String(sNum).padStart(2, '0');
  const e = String(eNum).padStart(2, '0');
  const patterns = [
    new RegExp(`s0*${sNum}e0*${eNum}(?!\\d)`, 'i'),
    new RegExp(`s${s}e${e}`, 'i'),
    new RegExp(`\\b0*${sNum}x0*${eNum}(?!\\d)`, 'i'),
    new RegExp(`season\\s*0*${sNum}[^a-z0-9]*episode\\s*0*${eNum}(?!\\d)`, 'i'),
  ];
  if (inSeasonFolder) {
    patterns.push(new RegExp(`(?:^|[\\s._-])(?:e|ep|episode)\\s*0*${eNum}(?!\\d)`, 'i'));
  }
  return patterns.some((re) => re.test(filename));
}

module.exports = {
  isHlsUrl,
  parseQualityFromLabel,
  extractCodecDetails,
  parseSizeToBytes,
  formatBytesLabel,
  sortStreamsByQuality,
  parseQualityListHtml,
  matchesEpisode,
};
