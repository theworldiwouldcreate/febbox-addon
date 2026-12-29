'use strict';

const nock = require('nock');
const client = require('../../src/providers/febbox/client');
const { FebBoxError } = require('../../src/providers/febbox/types');

const FEBBOX = 'https://www.febcloud.com';

afterEach(() => {
  nock.cleanAll();
});

describe('febbox client', () => {
  test('listShareFiles parses file_share_list response including file_size', async () => {
    nock(FEBBOX)
      .get('/file/file_share_list')
      .query(true)
      .reply(200, {
        data: { file_list: [{ fid: 1, file_name: 'a.mkv', is_dir: false, file_size: '1.5 GB', file_size_bytes: 1610612736 }] },
      });

    const files = await client.listShareFiles({ token: 'sometoken12345', shareKey: 'abcd1234' });
    expect(files).toEqual([
      { fid: '1', name: 'a.mkv', isDir: false, size: '1.5 GB', sizeBytes: 1610612736, raw: undefined },
    ]);
  });

  test('getVideoQualityLinks returns raw html field', async () => {
    nock(FEBBOX)
      .get('/console/video_quality_list')
      .query(true)
      .reply(200, { html: '<div class="file_quality" data-url="https://x/y.mp4"></div>' });

    const html = await client.getVideoQualityLinks({ token: 'sometoken12345', shareKey: 'abcd', fid: '1' });
    expect(html).toContain('file_quality');
  });

  test('getShareKeyFromMid resolves share key from /mbp/to_share_page', async () => {
    nock(FEBBOX)
      .get('/mbp/to_share_page')
      .query({ box_type: '1', mid: '4059', json: '1' })
      .reply(200, { code: 1, msg: 'success', data: { share_link: 'https://www.febbox.com/share/Bp1Hw1MK' } });

    const key = await client.getShareKeyFromMid({ showboxId: '4059', boxType: 1 });
    expect(key).toBe('Bp1Hw1MK');
  });

  test('getQuota parses flow data', async () => {
    nock(FEBBOX)
      .get('/console/user_cards')
      .query(true)
      .reply(200, { data: { flow: { traffic_limit_mb: 1000, traffic_usage_mb: 200, is_vip: true } } });

    const quota = await client.getQuota({ token: 'sometoken12345' });
    expect(quota).toEqual({ limitMB: 1000, usageMB: 200, remainingMB: 800, isVip: true });
  });

  test('classifies 401 as AUTH_INVALID', async () => {
    nock(FEBBOX).get('/console/user_cards').query(true).reply(401, {});
    await expect(client.getQuota({ token: 'sometoken12345' })).rejects.toMatchObject({
      code: 'AUTH_INVALID',
    });
  });

  test('classifies 429 as RATE_LIMITED', async () => {
    nock(FEBBOX).get('/console/user_cards').query(true).reply(429, {});
    await expect(client.getQuota({ token: 'sometoken12345' })).rejects.toMatchObject({
      code: 'RATE_LIMITED',
    });
  });

  test('classifies 500 as UPSTREAM_ERROR', async () => {
    nock(FEBBOX).get('/console/user_cards').query(true).reply(500, {});
    await expect(client.getQuota({ token: 'sometoken12345' })).rejects.toMatchObject({
      code: 'UPSTREAM_ERROR',
    });
  });

  test('rejects malformed tokens before making a request', async () => {
    await expect(client.getQuota({ token: 'bad tok\nen' })).rejects.toBeInstanceOf(FebBoxError);
  });

  test('classifies 302 login redirect and code=-1 login_required as AUTH_INVALID', async () => {
    nock(FEBBOX).get('/console/user_cards').query(true).reply(302, '', { location: '/login?a=2' });
    await expect(client.getQuota({ token: 'sometoken12345' })).rejects.toMatchObject({ code: 'AUTH_INVALID' });

    nock(FEBBOX)
      .get('/console/user_cards')
      .query(true)
      .reply(200, { code: -1, msg: 'Please login', login_required: 1 });
    await expect(client.getQuota({ token: 'sometoken12345' })).rejects.toMatchObject({ code: 'AUTH_INVALID' });
  });

  test('getFileDownloadLink extracts download_url and file_size', async () => {
    nock(FEBBOX)
      .post('/file/file_download')
      .reply(200, { data: [{ download_url: 'https://cdn.febcloud.com/org.mp4', file_size: '4.2 GB' }] });
    const dl = await client.getFileDownloadLink({ token: 'sometoken12345', shareKey: 'abcd', fid: '10' });
    expect(dl).toEqual({ url: 'https://cdn.febcloud.com/org.mp4', size: '4.2 GB', sizeBytes: undefined });
  });

  test('auth keeps full eyJ token, URL-decodes, strips quotes/ui=, and allows up to 2048 chars', () => {
    const auth = require('../../src/providers/febbox/auth');
    const longEyj = 'eyJ' + 'a'.repeat(1200);
    expect(auth.normalizeToken(`"ui=${encodeURIComponent(longEyj)}"`)).toBe(longEyj);
    expect(auth.isPlausibleToken(longEyj)).toBe(true);
    expect(auth.isPlausibleToken('x'.repeat(2049))).toBe(false);
  });

  test('all outbound requests target the fixed FebCloud origin only', () => {
    expect(client.FEBBOX_ORIGIN).toBe('https://www.febcloud.com');
  });
});
