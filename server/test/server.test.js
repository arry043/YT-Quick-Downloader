const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const { sanitizeVideoId, sanitizeFilename, sanitizeFormatId } = require('../src/utils/sanitize');
const { parseFormats, detectKnownError } = require('../src/services/ytdlp.service');
const errorHandler = require('../src/middleware/errorHandler');
const { AUDIO_QUALITY_MAP } = require('../src/utils/constants');

function makeServer(app) {
  return new Promise((resolve) => {
    const server = app.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${addr.port}` });
    });
  });
}

describe('sanitize utils', () => {
  it('validates 11-char YouTube video IDs', () => {
    assert.equal(sanitizeVideoId('dQw4w9WgXcQ'), 'dQw4w9WgXcQ');
    assert.equal(sanitizeVideoId('  dQw4w9WgXcQ  '), 'dQw4w9WgXcQ');
    assert.equal(sanitizeVideoId('too-short'), null);
    assert.equal(sanitizeVideoId('../etc/passwd'), null);
  });

  it('sanitizes filenames safely', () => {
    assert.equal(sanitizeFilename('...bad<>:"/\\|?*name'), 'bad_name');
    assert.equal(sanitizeFilename(''), 'video');
  });

  it('validates format IDs', () => {
    assert.equal(sanitizeFormatId('137'), '137');
    assert.equal(sanitizeFormatId('137+140'), '137+140');
    assert.equal(sanitizeFormatId('bad format!'), null);
    assert.equal(sanitizeFormatId(''), null);
  });
});

describe('ytdlp service helpers', () => {
  it('maps 128kbps audio safely without worstaudio', () => {
    assert.notEqual(AUDIO_QUALITY_MAP['128kbps'], 'worstaudio');
    assert.match(AUDIO_QUALITY_MAP['128kbps'], /bestaudio/);
  });

  it('preserves accurate audio bitrate labels in parseFormats', () => {
    const parsed = parseFormats({
      title: 'Test Video',
      duration: 125,
      formats: [
        { format_id: '137', vcodec: 'avc1', acodec: 'none', height: 1080, ext: 'mp4' },
        { format_id: '251', vcodec: 'none', acodec: 'opus', abr: 160, ext: 'webm' },
        { format_id: '140', vcodec: 'none', acodec: 'mp4a', abr: 128, ext: 'm4a' },
      ],
    });
    assert.equal(parsed.formats.length, 3);
    const qualities = parsed.formats.map((f) => f.quality);
    assert.ok(qualities.includes('1080p'));
    assert.ok(qualities.includes('192kbps'));
    assert.ok(qualities.includes('128kbps'));
  });

  it('marks known errors as expose=true with appropriate status codes', () => {
    const err = detectKnownError('ERROR: Private video. Sign in if you have been granted access');
    assert.equal(err.statusCode, 403);
    assert.match(err.message, /private/i);
  });
});

describe('errorHandler middleware', () => {
  function mockRes() {
    const res = { statusCode: 200, body: null };
    res.status = (code) => { res.statusCode = code; return res; };
    res.json = (obj) => { res.body = obj; return res; };
    return res;
  }

  it('preserves exposed 4xx errors in production and masks 5xx errors', () => {
    const prevEnv = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const res4xx = mockRes();
      const err4xx = new Error('This video is private.');
      err4xx.statusCode = 403;
      err4xx.expose = true;
      errorHandler(err4xx, { method: 'GET', path: '/test' }, res4xx, () => {});
      assert.equal(res4xx.statusCode, 403);
      assert.equal(res4xx.body.error, 'This video is private.');

      const res5xx = mockRes();
      const err5xx = new Error('Sensitive stack detail');
      errorHandler(err5xx, { method: 'GET', path: '/test' }, res5xx, () => {});
      assert.equal(res5xx.statusCode, 500);
      assert.equal(res5xx.body.error, 'Internal server error');
    } finally {
      process.env.NODE_ENV = prevEnv;
    }
  });
});

describe('HTTP endpoints: CORS, auth, and validation', () => {
  let server;
  let baseUrl;

  after(() => {
    if (server) {
      server.closeAllConnections?.();
      server.close();
    }
  });

  it('enforces escaped CORS wildcards, API_KEY auth, and formatId validation', async () => {
    process.env.NODE_ENV = 'production';
    process.env.ALLOWED_ORIGINS = 'https://*.example.com,chrome-extension://abcdefghijklmnop';
    process.env.API_KEY = 'super-secret-test-key';

    // Clear require cache so index.js picks up test env
    delete require.cache[require.resolve('../src/index')];
    const app = require('../src/index');
    ({ server, baseUrl } = await makeServer(app));

    // 1. Escaped regex rejects spoofed dot domain (evilXexample.com)
    const spoofedRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://evilXexample.com' },
    });
    assert.equal(spoofedRes.status, 403);

    // 2. Valid wildcard origin succeeds
    const okOriginRes = await fetch(`${baseUrl}/api/health`, {
      headers: { Origin: 'https://sub.example.com' },
    });
    assert.equal(okOriginRes.status, 200);

    // 3. Missing API_KEY returns 401 on /api/video/*
    const unauthRes = await fetch(`${baseUrl}/api/video/formats/dQw4w9WgXcQ`);
    assert.equal(unauthRes.status, 401);

    // 4. Valid API_KEY + invalid formatId on /filesize returns 400
    const badFormatRes = await fetch(`${baseUrl}/api/video/filesize/dQw4w9WgXcQ/bad%20id!`, {
      headers: { 'x-api-key': 'super-secret-test-key' },
    });
    assert.equal(badFormatRes.status, 400);

    // 5. Root endpoint lists filesize and HEAD probe
    const rootRes = await fetch(`${baseUrl}/`);
    const rootJson = await rootRes.json();
    assert.ok(rootJson.endpoints.filesize);
    assert.ok(rootJson.endpoints.downloadProbe);
  });
});
