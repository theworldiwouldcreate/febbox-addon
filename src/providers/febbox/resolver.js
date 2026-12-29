'use strict';

const https = require('https');
const axios = require('axios');
const client = require('./client');
const { catalogCache } = require('../../cache/ttlCache');
const {
  isHlsUrl,
  parseQualityListHtml,
  extractCodecDetails,
  sortStreamsByQuality,
  parseSizeToBytes,
  formatBytesLabel,
  matchesEpisode,
} = require('./parser');
const { FebBoxError } = require('./types');
const { validateDirectUrl } = require('./urlValidate');

const PLAYBACK_MODE = { DIRECT: 'direct', EXPERIMENTAL_HLS: 'experimental-hls', BOTH: 'both' };
const DEFAULT_PLAYBACK_MODE = PLAYBACK_MODE.DIRECT;
const PLAYBACK_MODE_VALUES = new Set(Object.values(PLAYBACK_MODE));
const INCLUDES_DIRECT = new Set([PLAYBACK_MODE.DIRECT, PLAYBACK_MODE.BOTH]);
const INCLUDES_HLS = new Set([PLAYBACK_MODE.EXPERIMENTAL_HLS, PLAYBACK_MODE.BOTH]);

const MAX_RECURSION_DEPTH = 4;
const MAX_VIDEO_FILES = 4;
const FILE_CONCURRENCY = 4;
const SEASON_FID_TTL_MS = 6 * 60 * 60 * 1000;
const HLS_PROBE_TIMEOUT_MS = 2200;

const httpsAgent = process.env.NODE_ENV === 'test' ? undefined : new https.Agent({ keepAlive: true, maxSockets: 16 });
const PROBE_UA = client.USER_AGENT || 'Mozilla/5.0';

async function mapWithConcurrency(items, concurrency, fn) {
  const results = new Array(items.length);
  let nextIdx = 0;
  const workerCount = Math.min(concurrency, items.length);
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (nextIdx < items.length) {
        const idx = nextIdx++;
        try {
          // eslint-disable-next-line no-await-in-loop
          results[idx] = { status: 'fulfilled', value: await fn(items[idx], idx) };
        } catch (err) {
          results[idx] = { status: 'rejected', reason: err };
        }
      }
    })
  );
  return results;
}

async function listAllFiles({ token, shareKey }, parentId = 0, depth = 0, preloadedEntries = null) {
  if (depth > MAX_RECURSION_DEPTH) return [];
  const entries = preloadedEntries || (await client.listShareFiles({ token, shareKey, parentId }));
  const dirs = entries.filter((e) => e.isDir);
  const files = entries.filter((e) => !e.isDir);
  if (dirs.length === 0) return files;

  const nested = await mapWithConcurrency(dirs, FILE_CONCURRENCY, (dir) =>
    listAllFiles({ token, shareKey }, dir.fid, depth + 1)
  );
  return nested.reduce((acc, r) => (r.status === 'fulfilled' ? acc.concat(r.value) : acc), files);
}

async function listTopLevel({ token, shareKey }) {
  return client.listShareFiles({ token, shareKey, parentId: 0 });
}

function isLikelyVideo(name) {
  const n = String(name || '');
  if (!/\.(mp4|mkv|avi|mov|webm|m3u8|ts)$/i.test(n)) return false;
  if (/\b(sample|trailer)\b/i.test(n)) return false;
  return true;
}

function fileQualityRank(file) {
  const n = String(file?.name || '').toLowerCase();
  if (n.includes('2160p') || n.includes('4k') || n.includes('uhd')) return 4;
  if (n.includes('1440p') || n.includes('2k')) return 3;
  if (n.includes('1080p')) return 2;
  if (n.includes('720p')) return 1;
  return 0;
}

function prioritizeVideoFiles(files) {
  return [...files]
    .sort((a, b) => {
      const qr = fileQualityRank(b) - fileQualityRank(a);
      if (qr !== 0) return qr;
      const sa = a.sizeBytes || parseSizeToBytes(a.size);
      const sb = b.sizeBytes || parseSizeToBytes(b.size);
      const normA = sa === Number.MAX_SAFE_INTEGER ? 0 : sa;
      const normB = sb === Number.MAX_SAFE_INTEGER ? 0 : sb;
      return normB - normA;
    })
    .slice(0, MAX_VIDEO_FILES);
}

function toStream(l, fileName, fallbackSize, fallbackSizeBytes, { isHls, fid }) {
  const size = l.size || (!isHls ? fallbackSize : undefined) || undefined;
  const sizeBytes = l.size ? parseSizeToBytes(l.size) : !isHls ? fallbackSizeBytes || parseSizeToBytes(size) : undefined;
  return {
    url: l.url,
    quality: l.quality,
    size,
    videoSizeBytes: Number.isFinite(sizeBytes) && sizeBytes < Number.MAX_SAFE_INTEGER ? sizeBytes : undefined,
    codecs: extractCodecDetails(fileName || l.name || ''),
    filename: fileName || l.name || 'video',
    provider: 'FebBox',
    isHls,
    fid: fid ? String(fid) : undefined,
  };
}

function sortWithDirectFirst(streams) {
  const direct = sortStreamsByQuality(streams.filter((s) => !s.isHls));
  const hls = sortStreamsByQuality(streams.filter((s) => s.isHls));
  return [...direct, ...hls];
}

// ---------------------------------------------------------------------------
// Per-HLS size estimation (#EXT-X-BYTERANGE, Range 0-0 segment probe, BANDWIDTH*duration)
// ---------------------------------------------------------------------------

function resolvePlaylistUrl(baseUrl, ref) {
  try {
    return new URL(ref, baseUrl).toString();
  } catch (e) {
    return null;
  }
}

async function fetchHlsText(url) {
  try {
    const resp = await axios.get(url, {
      timeout: HLS_PROBE_TIMEOUT_MS,
      httpsAgent,
      validateStatus: () => true,
      headers: { 'User-Agent': PROBE_UA, Referer: 'https://www.febcloud.com/' },
    });
    return resp.status === 200 && typeof resp.data === 'string' ? resp.data : '';
  } catch (e) {
    return '';
  }
}

async function probeSegmentSize(segUrl) {
  const sendGet = async (withReferer) =>
    axios.get(segUrl, {
      timeout: HLS_PROBE_TIMEOUT_MS,
      httpsAgent,
      validateStatus: () => true,
      headers: {
        'User-Agent': PROBE_UA,
        Range: 'bytes=0-0',
        ...(withReferer ? { Referer: 'https://www.febcloud.com/' } : {}),
      },
    });

  try {
    let resp = await sendGet(false);
    if (resp.status === 403) {
      resp = await sendGet(true);
    }
    if (resp.status === 405 || resp.status === 501) {
      resp = await axios.head(segUrl, {
        timeout: HLS_PROBE_TIMEOUT_MS,
        httpsAgent,
        validateStatus: () => true,
        headers: { 'User-Agent': PROBE_UA, Referer: 'https://www.febcloud.com/' },
      });
    }
    const cr = resp.headers && resp.headers['content-range'];
    if (cr) {
      const m = /\/(\d+)$/.exec(String(cr));
      if (m) return Number(m[1]) || 0;
    }
    const cl = Number(resp.headers && resp.headers['content-length']);
    if (Number.isFinite(cl) && cl > 1) return cl;
  } catch (e) {
    // Ignore probe errors
  }
  return 0;
}

async function probeMediaPlaylistBytes(mediaUrl, runtimeSec = null, bandwidthHint = 0, prefetchedText = null) {
  const text = prefetchedText !== null ? prefetchedText : await fetchHlsText(mediaUrl);
  if (!text) {
    return bandwidthHint > 0 && runtimeSec > 0 ? Math.round((bandwidthHint / 8) * runtimeSec) : 0;
  }

  let totalDuration = 0;
  let byteRangeSum = 0;
  const segments = [];
  const lines = text.split(/\r?\n/);

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (line.startsWith('#EXTINF:')) {
      const dur = parseFloat(line.slice(8));
      if (Number.isFinite(dur) && dur > 0) totalDuration += dur;
    } else if (line.startsWith('#EXT-X-BYTERANGE:')) {
      const len = parseInt(line.slice(17).split('@')[0], 10);
      if (Number.isFinite(len) && len > 0) byteRangeSum += len;
    } else if (!line.startsWith('#')) {
      const abs = resolvePlaylistUrl(mediaUrl, line);
      if (abs) segments.push(abs);
    }
  }

  if (byteRangeSum > 0) return byteRangeSum;

  if (segments.length > 0) {
    const sample = segments.length > 1 ? [segments[0], segments[Math.floor(segments.length / 2)]] : [segments[0]];
    const sizes = await Promise.all(sample.map((u) => probeSegmentSize(u)));
    const validSizes = sizes.filter((n) => n > 0);
    if (validSizes.length > 0) {
      const avg = validSizes.reduce((a, b) => a + b, 0) / validSizes.length;
      return Math.round(avg * segments.length);
    }
  }

  const effectiveDuration = totalDuration > 0 ? totalDuration : runtimeSec || 0;
  if (bandwidthHint > 0 && effectiveDuration > 0) {
    return Math.round((bandwidthHint / 8) * effectiveDuration);
  }
  return 0;
}

async function estimateHlsStreamBytes(url, runtimeSec = null) {
  const text = await fetchHlsText(url);
  if (!text) return 0;

  if (text.includes('#EXT-X-STREAM-INF:')) {
    const lines = text.split(/\r?\n/);
    let bestBw = 0;
    let bestVariantUrl = null;
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!line.startsWith('#EXT-X-STREAM-INF:')) continue;
      const bwMatch = /BANDWIDTH=(\d+)/i.exec(line);
      const bw = bwMatch ? Number(bwMatch[1]) : 0;
      const next = (lines[i + 1] || '').trim();
      if (next && !next.startsWith('#') && bw >= bestBw) {
        bestBw = bw;
        bestVariantUrl = resolvePlaylistUrl(url, next);
      }
    }
    if (bestVariantUrl) {
      return probeMediaPlaylistBytes(bestVariantUrl, runtimeSec, bestBw);
    }
    return bestBw > 0 && runtimeSec > 0 ? Math.round((bestBw / 8) * runtimeSec) : 0;
  }

  return probeMediaPlaylistBytes(url, runtimeSec, 0, text);
}

async function populateHlsSizes(streams, { runtimeSec = null, forceProbe = false } = {}) {
  if (!Array.isArray(streams) || streams.length === 0) return streams;
  if (process.env.NODE_ENV === 'test' && !forceProbe) return streams;

  const hlsMissing = streams.filter((s) => s.isHls && !s.videoSizeBytes);
  if (hlsMissing.length === 0) return streams;

  await mapWithConcurrency(hlsMissing, 4, async (s) => {
    const bytes = await estimateHlsStreamBytes(s.url, runtimeSec);
    if (bytes > 0) {
      s.videoSizeBytes = bytes;
      s.size = formatBytesLabel(bytes);
    }
  });
  return streams;
}

/**
 * Deduplicate streams per source file (`fid|quality|type`) so HLS streams
 * belonging to different ORG files are preserved cleanly.
 */
function deduplicateAndNumberStreams(streams) {
  const perFileSeen = new Set();
  const deduped = [];
  for (const s of streams) {
    if (!s || !s.url) continue;
    const key = `${s.fid || s.filename || '0'}|${s.quality || 'Unknown'}|${s.isHls ? 'hls' : 'org'}`;
    if (perFileSeen.has(key)) continue;
    perFileSeen.add(key);
    deduped.push(s);
  }

  // Group distinct files in appearance order (files were sorted best/largest first)
  const fileOrder = [];
  const fileIndexMap = new Map();
  for (const s of deduped) {
    const fileKey = s.fid || s.filename || 'default';
    if (!fileIndexMap.has(fileKey)) {
      fileIndexMap.set(fileKey, fileOrder.length + 1);
      fileOrder.push(fileKey);
    }
  }
  const sourceCount = fileOrder.length;
  for (const s of deduped) {
    const fileKey = s.fid || s.filename || 'default';
    s.sourceIndex = fileIndexMap.get(fileKey) || 1;
    s.sourceCount = sourceCount;
  }

  return sortWithDirectFirst(deduped);
}

/**
 * Resolve a single file id to quality-labeled stream objects.
 * Queries /console/video_quality_list + /file/player + /file/file_download
 * cleanly and falls back to /file/player?action=febbox_video_quality_list_v4.
 */
async function resolveFileStreams({
  token,
  shareKey,
  fid,
  fileName,
  fileSize = null,
  fileSizeBytes = undefined,
  playbackMode = DEFAULT_PLAYBACK_MODE,
}) {
  const [vqRes, playerRes, downloadRes] = await Promise.allSettled([
    client.getVideoQualityLinks({ token, shareKey, fid }),
    typeof client.getPlayerQualityLinks === 'function'
      ? client.getPlayerQualityLinks({ token, shareKey, fid, v4: false })
      : Promise.resolve(''),
    typeof client.getFileDownloadLink === 'function' && INCLUDES_DIRECT.has(playbackMode)
      ? client.getFileDownloadLink({ token, shareKey, fid })
      : Promise.resolve(null),
  ]);

  // Propagate explicit AUTH_INVALID immediately
  for (const settled of [vqRes, playerRes, downloadRes]) {
    if (settled.status === 'rejected' && settled.reason instanceof FebBoxError && settled.reason.code === 'AUTH_INVALID') {
      throw settled.reason;
    }
  }

  const vqRaw = vqRes.status === 'fulfilled' ? vqRes.value : '';
  const playerRaw = playerRes.status === 'fulfilled' ? playerRes.value : '';

  let allLinks = parseQualityListHtml(vqRaw);
  if (playerRaw) {
    const extraLinks = parseQualityListHtml(playerRaw);
    const seen = new Set(allLinks.map((l) => l.url));
    for (const l of extraLinks) {
      if (!seen.has(l.url)) {
        seen.add(l.url);
        allLinks.push(l);
      }
    }
  }

  if (allLinks.length === 0 && typeof client.getPlayerQualityLinks === 'function') {
    const v4Raw = await client.getPlayerQualityLinks({ token, shareKey, fid, v4: true });
    allLinks = parseQualityListHtml(v4Raw);
  }

  const dl = downloadRes.status === 'fulfilled' ? downloadRes.value : null;
  if (dl && dl.url && !allLinks.some((l) => !isHlsUrl(l.url))) {
    allLinks.unshift({
      url: dl.url,
      quality: 'ORG',
      name: fileName,
      size: dl.size || fileSize || undefined,
    });
  }

  const directCandidates = allLinks.filter((l) => !isHlsUrl(l.url));
  const hlsCandidates = allLinks.filter((l) => isHlsUrl(l.url));

  const streams = [];
  if (INCLUDES_DIRECT.has(playbackMode) && directCandidates.length > 0) {
    const checks = await Promise.all(directCandidates.map((l) => validateDirectUrl(l.url)));
    directCandidates.forEach((l, i) => {
      const check = checks[i];
      if (check && (check.valid || check.reason === 'bad_status_403')) {
        streams.push(toStream(l, fileName, fileSize, fileSizeBytes, { isHls: false, fid }));
      }
    });
  }

  if (INCLUDES_HLS.has(playbackMode)) {
    for (const l of hlsCandidates) {
      streams.push(toStream(l, fileName, fileSize, fileSizeBytes, { isHls: true, fid }));
    }
  }

  if (streams.length === 0) {
    throw new FebBoxError('No playable sources returned for this file', 'NOT_FOUND');
  }
  return sortWithDirectFirst(streams);
}

async function resolveMovie({ token, shareKey, playbackMode = DEFAULT_PLAYBACK_MODE, runtimeSec = null }) {
  const files = await listAllFiles({ token, shareKey });
  const videoFiles = prioritizeVideoFiles(files.filter((f) => isLikelyVideo(f.name)));
  if (videoFiles.length === 0) {
    throw new FebBoxError('No video files found in this FebBox share', 'NOT_FOUND');
  }

  const settled = await mapWithConcurrency(videoFiles, FILE_CONCURRENCY, (f) =>
    resolveFileStreams({
      token,
      shareKey,
      fid: f.fid,
      fileName: f.name,
      fileSize: f.size,
      fileSizeBytes: f.sizeBytes,
      playbackMode,
    })
  );

  const rawResults = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') rawResults.push(...r.value);
    else if (r.reason instanceof FebBoxError && r.reason.code === 'AUTH_INVALID') throw r.reason;
  }
  const results = deduplicateAndNumberStreams(rawResults);
  if (INCLUDES_HLS.has(playbackMode)) {
    await populateHlsSizes(results, { runtimeSec });
  }
  return results;
}

const SEASON_FOLDER_RE = /(?:season|s)[^0-9]{0,3}0*(\d+)\b/i;

async function resolveEpisode({ token, shareKey, season, episode, playbackMode = DEFAULT_PLAYBACK_MODE, runtimeSec = null }) {
  const seasonCacheKey = `seasonfid:${shareKey}:${Number(season)}`;
  const cachedSeasonFid = catalogCache.get(seasonCacheKey);

  let videoFiles;
  let inSeasonFolder = false;

  if (cachedSeasonFid) {
    inSeasonFolder = true;
    const files = await listAllFiles({ token, shareKey }, cachedSeasonFid, 1);
    videoFiles = files.filter((f) => isLikelyVideo(f.name));
  } else {
    const top = await listTopLevel({ token, shareKey });
    const seasonFolder = top.find((e) => {
      if (!e.isDir) return false;
      const m = SEASON_FOLDER_RE.exec(e.name || '');
      return m && Number(m[1]) === Number(season);
    });

    if (seasonFolder) {
      inSeasonFolder = true;
      catalogCache.set(seasonCacheKey, seasonFolder.fid, SEASON_FID_TTL_MS);
      const files = await listAllFiles({ token, shareKey }, seasonFolder.fid, 1);
      videoFiles = files.filter((f) => isLikelyVideo(f.name));
    } else {
      const files = await listAllFiles({ token, shareKey }, 0, 0, top);
      videoFiles = files.filter((f) => isLikelyVideo(f.name));
    }
  }

  const matches = prioritizeVideoFiles(
    videoFiles.filter((f) => matchesEpisode(f.name, season, episode, { inSeasonFolder }))
  );
  if (matches.length === 0) {
    throw new FebBoxError(
      `No files matching S${season}E${episode} found in this FebBox share`,
      'NOT_FOUND'
    );
  }

  const settled = await mapWithConcurrency(matches, FILE_CONCURRENCY, (f) =>
    resolveFileStreams({
      token,
      shareKey,
      fid: f.fid,
      fileName: f.name,
      fileSize: f.size,
      fileSizeBytes: f.sizeBytes,
      playbackMode,
    })
  );

  const rawResults = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') rawResults.push(...r.value);
    else if (r.reason instanceof FebBoxError && r.reason.code === 'AUTH_INVALID') throw r.reason;
  }
  const results = deduplicateAndNumberStreams(rawResults);
  if (INCLUDES_HLS.has(playbackMode)) {
    await populateHlsSizes(results, { runtimeSec });
  }
  return results;
}

function extractShareKey(input) {
  if (!input || typeof input !== 'string') return null;
  const trimmed = input.trim();
  const m = trimmed.match(/(?:febbox|febcloud)\.com\/share\/([A-Za-z0-9_-]+)/i);
  if (m) return m[1];
  if (/^[A-Za-z0-9_-]{4,40}$/.test(trimmed)) return trimmed;
  return null;
}

module.exports = {
  resolveMovie,
  resolveEpisode,
  resolveFileStreams,
  listAllFiles,
  extractShareKey,
  isLikelyVideo,
  isHlsUrl,
  sortWithDirectFirst,
  deduplicateAndNumberStreams,
  populateHlsSizes,
  estimateHlsStreamBytes,
  probeMediaPlaylistBytes,
  PLAYBACK_MODE,
  DEFAULT_PLAYBACK_MODE,
  PLAYBACK_MODE_VALUES,
};
