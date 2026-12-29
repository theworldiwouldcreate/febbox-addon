'use strict';

const nock = require('nock');
const resolver = require('../../src/providers/febbox/resolver');
const { catalogCache } = require('../../src/cache/ttlCache');

const FEBBOX = 'https://www.febcloud.com';

afterEach(() => {
  nock.cleanAll();
  catalogCache.clear();
});

/** Mock a successful HEAD validation for a direct-link URL (see urlValidate.js). */
function mockValidHead(url) {
  const u = new URL(url);
  nock(`${u.protocol}//${u.host}`)
    .head(u.pathname)
    .query(true)
    .reply(200, '', { 'content-type': 'video/mp4' });
}

describe('resolver', () => {
  test('resolveMovie resolves all video files in a flat share', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '0')
      .reply(200, {
        data: { file_list: [{ fid: 10, file_name: 'Movie.2024.1080p.mkv', is_dir: false }] },
      });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '10')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://cdn.febbox.com/x.mp4" data-quality="1080p"></div>',
      });
    mockValidHead('https://cdn.febbox.com/x.mp4');

    const streams = await resolver.resolveMovie({ token: 'sometoken12345', shareKey: 'abcd1234' });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://cdn.febbox.com/x.mp4');
    expect(streams[0].quality).toBe('1080p');
    expect(streams[0].isHls).toBe(false);
  });

  test('resolveMovie recurses into a single folder', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '0')
      .reply(200, { data: { file_list: [{ fid: 1, file_name: 'MovieFolder', is_dir: true }] } });
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '1')
      .reply(200, { data: { file_list: [{ fid: 2, file_name: 'movie.mkv', is_dir: false }] } });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '2')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://cdn.febbox.com/y.mp4" data-quality="720p"></div>',
      });
    mockValidHead('https://cdn.febbox.com/y.mp4');

    const streams = await resolver.resolveMovie({ token: 'sometoken12345', shareKey: 'abcd1234' });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://cdn.febbox.com/y.mp4');
  });

  test('resolveMovie filters out HLS (.m3u8) sources by default, keeping only direct links', async () => {
    // Real FebBox behavior: transcoded qualities (1080p/720p/360p) are
    // HLS, "ORG" is the only direct link — HLS was confirmed to stall/
    // break seeking in Stremio's web client, so 'direct' mode (the
    // default) never surfaces HLS.
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '0')
      .reply(200, { data: { file_list: [{ fid: 10, file_name: 'Movie.2024.mkv', is_dir: false }] } });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '10')
      .reply(200, {
        html:
          '<div class="file_quality" data-url="https://hls.shegu.net/x.m3u8?sign=abc" data-quality="1080p"></div>' +
          '<div class="file_quality" data-url="https://usa7-a1.shegu.net/org.mp4" data-quality="ORG"></div>',
      });
    mockValidHead('https://usa7-a1.shegu.net/org.mp4');

    const streams = await resolver.resolveMovie({ token: 'sometoken12345', shareKey: 'abcd1234' });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://usa7-a1.shegu.net/org.mp4');
    expect(streams[0].quality).toBe('ORG');
    expect(streams[0].isHls).toBe(false);
  });

  test('resolveFileStreams includes HLS after direct links in "both" mode, unmodified', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '77')
      .reply(200, {
        html:
          '<div class="file_quality" data-url="https://hls.shegu.net/x.m3u8?sign=abc" data-quality="1080p"></div>' +
          '<div class="file_quality" data-url="https://usa7-a1.shegu.net/org.mp4" data-quality="ORG"></div>',
      });
    mockValidHead('https://usa7-a1.shegu.net/org.mp4');

    const streams = await resolver.resolveFileStreams({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      fid: '77',
      fileName: 'x.mkv',
      playbackMode: resolver.PLAYBACK_MODE.BOTH,
    });
    // Direct first, then HLS — and the HLS URL is byte-for-byte what FebBox returned.
    expect(streams).toHaveLength(2);
    expect(streams[0].isHls).toBe(false);
    expect(streams[0].url).toBe('https://usa7-a1.shegu.net/org.mp4');
    expect(streams[1].isHls).toBe(true);
    expect(streams[1].url).toBe('https://hls.shegu.net/x.m3u8?sign=abc');
  });

  test('resolveFileStreams returns HLS only (no direct) in pure experimental-hls mode', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '78')
      .reply(200, {
        html:
          '<div class="file_quality" data-url="https://hls.shegu.net/y.m3u8?sign=def" data-quality="720p"></div>' +
          '<div class="file_quality" data-url="https://usa7-a1.shegu.net/org2.mp4" data-quality="ORG"></div>',
      });
    // Note: no mockValidHead for org2.mp4 — direct candidates aren't even
    // checked in pure experimental-hls mode, so this must not be called.

    const streams = await resolver.resolveFileStreams({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      fid: '78',
      fileName: 'y.mkv',
      playbackMode: resolver.PLAYBACK_MODE.EXPERIMENTAL_HLS,
    });
    expect(streams).toHaveLength(1);
    expect(streams[0].isHls).toBe(true);
    expect(streams[0].url).toBe('https://hls.shegu.net/y.m3u8?sign=def');
  });

  test('resolveFileStreams includes an HEVC HLS rendition unfiltered (surfaced as-is, not blocked)', async () => {
    // HEVC is known to fail on some Stremio clients (black screen,
    // audio-only — github.com/Stremio/stremio-bugs #319, #644), but per
    // explicit product decision this addon still offers it under HLS
    // mode rather than hiding it.
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '79')
      .reply(200, {
        html:
          '<div class="file_quality" data-url="https://hls.shegu.net/hevc.m3u8?q=2160p" data-quality="2160p"></div>' +
          '<div class="file_quality" data-url="https://hls.shegu.net/avc.m3u8?q=1080p" data-quality="1080p"></div>',
      });

    const streams = await resolver.resolveFileStreams({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      fid: '79',
      fileName: 'z.mkv',
      playbackMode: resolver.PLAYBACK_MODE.EXPERIMENTAL_HLS,
    });
    expect(streams).toHaveLength(2);
    expect(streams.map((s) => s.quality).sort()).toEqual(['1080p', '2160p']);
  });

  test('resolveFileStreams throws NOT_FOUND when every source is HLS and mode is direct (no fallback to a broken stream)', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '99')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://hls.shegu.net/only.m3u8" data-quality="720p"></div>',
      });
    await expect(
      resolver.resolveFileStreams({ token: 'sometoken12345', shareKey: 'abcd1234', fid: '99', fileName: 'x.mkv' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('resolveFileStreams drops a direct link that fails validation (wrong host)', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '55')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://evil.example.com/x.mp4" data-quality="1080p"></div>',
      });
    // No HEAD mock needed — host allowlist check rejects before any request is made.
    await expect(
      resolver.resolveFileStreams({ token: 'sometoken12345', shareKey: 'abcd1234', fid: '55', fileName: 'x.mkv' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('resolveMovie throws NOT_FOUND when no video files exist', async () => {
    nock(FEBBOX).get('/file/file_share_list').query(true).reply(200, { data: { file_list: [] } });
    await expect(
      resolver.resolveMovie({ token: 'sometoken12345', shareKey: 'abcd1234' })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('resolveEpisode filters by season/episode filename match without re-fetching top level', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query(true)
      .once()
      .reply(200, {
        data: {
          file_list: [
            { fid: 1, file_name: 'Show.S01E01.mkv', is_dir: false },
            { fid: 2, file_name: 'Show.S01E02.mkv', is_dir: false },
          ],
        },
      });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '2')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://cdn.febcloud.com/e2.mp4" data-quality="1080p"></div>',
      });
    mockValidHead('https://cdn.febcloud.com/e2.mp4');

    const streams = await resolver.resolveEpisode({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      season: 1,
      episode: 2,
    });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://cdn.febcloud.com/e2.mp4');
  });

  test('resolveEpisode throws NOT_FOUND when no episode matches', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query(true)
      .once()
      .reply(200, { data: { file_list: [{ fid: 1, file_name: 'Show.S01E01.mkv', is_dir: false }] } });
    await expect(
      resolver.resolveEpisode({ token: 'sometoken12345', shareKey: 'abcd1234', season: 5, episode: 5 })
    ).rejects.toMatchObject({ code: 'NOT_FOUND' });
  });

  test('resolveEpisode only recurses into the matching season folder, not siblings', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '0')
      .reply(200, {
        data: {
          file_list: [
            { fid: 100, file_name: 'season 2', is_dir: true },
            { fid: 101, file_name: 'season 1', is_dir: true },
          ],
        },
      });
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '101')
      .reply(200, {
        data: { file_list: [{ fid: 5, file_name: 'Show.S01E01.mkv', is_dir: false }] },
      });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '5')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://cdn.febbox.com/s1e1.mp4" data-quality="1080p"></div>',
      });
    mockValidHead('https://cdn.febbox.com/s1e1.mp4');

    const streams = await resolver.resolveEpisode({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      season: 1,
      episode: 1,
    });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://cdn.febbox.com/s1e1.mp4');
  });

  test('resolveFileStreams falls back to /file/player when video_quality_list returns empty', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '88')
      .reply(200, { html: '' });
    nock(FEBBOX)
      .post('/file/player')
      .reply(200, {
        html: '<div class="file_quality" data-url="https://cdn.febcloud.com/player.mp4" data-quality="ORG"></div>',
      });
    mockValidHead('https://cdn.febcloud.com/player.mp4');

    const streams = await resolver.resolveFileStreams({
      token: 'sometoken12345',
      shareKey: 'abcd1234',
      fid: '88',
      fileName: 'Movie.2024.1080p.mkv',
      fileSize: '2.4 GB',
    });
    expect(streams).toHaveLength(1);
    expect(streams[0].url).toBe('https://cdn.febcloud.com/player.mp4');
    expect(streams[0].size).toBe('2.4 GB');
  });

  test('extractShareKey parses full URLs and passes through bare keys', () => {
    expect(resolver.extractShareKey('https://www.febbox.com/share/cbaV67Kp')).toBe('cbaV67Kp');
    expect(resolver.extractShareKey('https://www.febcloud.com/share/cbaV67Kp')).toBe('cbaV67Kp');
    expect(resolver.extractShareKey('cbaV67Kp')).toBe('cbaV67Kp');
    expect(resolver.extractShareKey('not a url or key!!')).toBeNull();
  });

  test('deduplicateAndNumberStreams preserves per-ORG HLS links and numbers multi-ORG sources', () => {
    const out = resolver.deduplicateAndNumberStreams([
      { fid: '10', url: 'https://cdn.febcloud.com/a.mp4', quality: 'ORG', isHls: false, filename: 'A.mkv' },
      { fid: '10', url: 'https://hls.shegu.net/a1080.m3u8', quality: '1080p', isHls: true, filename: 'A.mkv' },
      { fid: '20', url: 'https://cdn.febcloud.com/b.mp4', quality: 'ORG', isHls: false, filename: 'B.mkv' },
      { fid: '20', url: 'https://hls.shegu.net/b1080.m3u8', quality: '1080p', isHls: true, filename: 'B.mkv' },
    ]);
    expect(out).toHaveLength(4);
    expect(out.filter((s) => s.sourceIndex === 1 && s.sourceCount === 2)).toHaveLength(2);
    expect(out.filter((s) => s.sourceIndex === 2 && s.sourceCount === 2)).toHaveLength(2);
  });

  test('resolveEpisode caches seasonfid to skip root listing on repeat lookups', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '0')
      .once()
      .reply(200, { data: { file_list: [{ fid: 101, file_name: 'Season 1', is_dir: true }] } });
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query((q) => q.parent_id === '101')
      .twice()
      .reply(200, {
        data: {
          file_list: [
            { fid: 5, file_name: 'Show.S01E01.mkv', is_dir: false },
            { fid: 6, file_name: 'Show.S01E02.mkv', is_dir: false },
          ],
        },
      });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '5')
      .reply(200, { html: '<div class="file_quality" data-url="https://cdn.febcloud.com/e1.mp4" data-quality="ORG"></div>' });
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query((q) => q.fid === '6')
      .reply(200, { html: '<div class="file_quality" data-url="https://cdn.febcloud.com/e2.mp4" data-quality="ORG"></div>' });
    mockValidHead('https://cdn.febcloud.com/e1.mp4');
    mockValidHead('https://cdn.febcloud.com/e2.mp4');

    const first = await resolver.resolveEpisode({ token: 'sometoken12345', shareKey: 'seasoncache1', season: 1, episode: 1 });
    expect(first).toHaveLength(1);
    const second = await resolver.resolveEpisode({ token: 'sometoken12345', shareKey: 'seasoncache1', season: 1, episode: 2 });
    expect(second).toHaveLength(1);
  });

  test('populateHlsSizes estimates HLS bytes from segment Content-Range probe', async () => {
    nock('https://hls.shegu.net')
      .get('/ep/index.m3u8')
      .reply(200, '#EXTM3U\n#EXTINF:10.0,\nseg0.ts\n#EXTINF:10.0,\nseg1.ts\n#EXTINF:10.0,\nseg2.ts\n');
    nock('https://hls.shegu.net')
      .get('/ep/seg0.ts')
      .reply(206, 'x', { 'content-range': 'bytes 0-0/1048576' });
    nock('https://hls.shegu.net')
      .get('/ep/seg1.ts')
      .reply(206, 'x', { 'content-range': 'bytes 0-0/1048576' });

    const streams = [{ url: 'https://hls.shegu.net/ep/index.m3u8', quality: '1080p', isHls: true }];
    await resolver.populateHlsSizes(streams, { forceProbe: true });
    expect(streams[0].videoSizeBytes).toBe(3145728);
    expect(streams[0].size).toBe('3.0 MB');
  });

  test('isLikelyVideo filters by extension and skips samples', () => {
    expect(resolver.isLikelyVideo('a.mkv')).toBe(true);
    expect(resolver.isLikelyVideo('a.sample.mkv')).toBe(false);
    expect(resolver.isLikelyVideo('a.srt')).toBe(false);
  });
});
