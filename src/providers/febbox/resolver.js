'use strict';

const client = require('./client');
const { parseQualityListHtml, extractCodecDetails, sortStreamsByQuality, parseSizeToBytes, matchesEpisode } = require('./parser');
const { FebBoxError } = require('./types');
const { validateDirectUrl } = require('./urlValidate');

const PLAYBACK_MODE = { DIRECT: 'direct', EXPERIMENTAL_HLS: 'experimental-hls', BOTH: 'both' };
const DEFAULT_PLAYBACK_MODE = PLAYBACK_MODE.DIRECT;
const PLAYBACK_MODE_VALUES = new Set(Object.values(PLAYBACK_MODE));
const INCLUDES_DIRECT = new Set([PLAYBACK_MODE.DIRECT, PLAYBACK_MODE.BOTH]);
const INCLUDES_HLS = new Set([PLAYBACK_MODE.EXPERIMENTAL_HLS, PLAYBACK_MODE.BOTH]);

const MAX_RECURSION_DEPTH = 4;
const MAX_VIDEO_FILES = 5;
const FILE_CONCURRENCY = 4;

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

/**
 * Recursively list files under a share, up to MAX_RECURSION_DEPTH,
 * optionally seeding from an already-fetched top-level list to avoid
 * duplicate parent_id=0 requests.
 */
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

function isHlsUrl(url) {
  return /\.m3u8(\?|$)/i.test(url || '');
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
      return (b.sizeBytes || 0) - (a.sizeBytes || 0);
    })
    .slice(0, MAX_VIDEO_FILES);
}

function toStream(l, fileName, fallbackSize, fallbackSizeBytes, { isHls }) {
  const size = l.size || fallbackSize || undefined;
  const sizeBytes = l.size ? parseSizeToBytes(l.size) : fallbackSizeBytes || parseSizeToBytes(size);
  return {
    url: l.url,
    quality: l.quality,
    size,
    videoSizeBytes: Number.isFinite(sizeBytes) && sizeBytes < Number.MAX_SAFE_INTEGER ? sizeBytes : undefined,
    codecs: extractCodecDetails(fileName || l.name || ''),
    filename: fileName || l.name || 'video',
    provider: 'FebBox',
    isHls,
  };
}

function sortWithDirectFirst(streams) {
  const direct = sortStreamsByQuality(streams.filter((s) => !s.isHls));
  const hls = sortStreamsByQuality(streams.filter((s) => s.isHls));
  return [...direct, ...hls];
}

/**
 * Resolve a single file id to quality-labeled stream objects.
 * Uses `/console/video_quality_list` first and falls back to `/file/player`
 * if empty. Validates direct candidates concurrently.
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
  let html = await client.getVideoQualityLinks({ token, shareKey, fid });
  let allLinks = parseQualityListHtml(html);

  if (allLinks.length === 0 && typeof client.getPlayerQualityLinks === 'function') {
    html = await client.getPlayerQualityLinks({ token, shareKey, fid });
    allLinks = parseQualityListHtml(html);
  }

  const directCandidates = allLinks.filter((l) => !isHlsUrl(l.url));
  const hlsCandidates = allLinks.filter((l) => isHlsUrl(l.url));

  const streams = [];
  if (INCLUDES_DIRECT.has(playbackMode) && directCandidates.length > 0) {
    const checks = await Promise.all(directCandidates.map((l) => validateDirectUrl(l.url)));
    directCandidates.forEach((l, i) => {
      if (checks[i] && checks[i].valid) {
        streams.push(toStream(l, fileName, fileSize, fileSizeBytes, { isHls: false }));
      }
    });
  }

  if (INCLUDES_HLS.has(playbackMode)) {
    for (const l of hlsCandidates) {
      streams.push(toStream(l, fileName, fileSize, fileSizeBytes, { isHls: true }));
    }
  }

  if (streams.length === 0) {
    throw new FebBoxError('No playable sources returned for this file', 'NOT_FOUND');
  }
  return sortWithDirectFirst(streams);
}

/**
 * Movie: list share files, filter/prioritize video files, and resolve concurrently.
 */
async function resolveMovie({ token, shareKey, playbackMode = DEFAULT_PLAYBACK_MODE }) {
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

  const results = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') results.push(...r.value);
  }
  return sortWithDirectFirst(results);
}

const SEASON_FOLDER_RE = /(?:season|s)[^0-9]{0,3}0*(\d+)\b/i;

/**
 * Series: list top level once; if a matching season folder exists, list only
 * that season; otherwise reuse the already-fetched top-level entries to scan
 * remaining folders without re-fetching parent_id=0.
 */
async function resolveEpisode({ token, shareKey, season, episode, playbackMode = DEFAULT_PLAYBACK_MODE }) {
  const top = await listTopLevel({ token, shareKey });
  const seasonFolder = top.find((e) => {
    if (!e.isDir) return false;
    const m = SEASON_FOLDER_RE.exec(e.name || '');
    return m && Number(m[1]) === Number(season);
  });

  let videoFiles;
  let inSeasonFolder = false;
  if (seasonFolder) {
    inSeasonFolder = true;
    const files = await listAllFiles({ token, shareKey }, seasonFolder.fid, 1);
    videoFiles = files.filter((f) => isLikelyVideo(f.name));
  } else {
    const files = await listAllFiles({ token, shareKey }, 0, 0, top);
    videoFiles = files.filter((f) => isLikelyVideo(f.name));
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

  const results = [];
  for (const r of settled) {
    if (r.status === 'fulfilled') results.push(...r.value);
  }
  return sortWithDirectFirst(results);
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
  PLAYBACK_MODE,
  DEFAULT_PLAYBACK_MODE,
  PLAYBACK_MODE_VALUES,
};
