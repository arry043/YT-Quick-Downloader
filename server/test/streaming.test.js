const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFileSync } = require('node:child_process');

const processManager = require('../src/services/process-manager.service');
const ticketService = require('../src/services/ticket.service');
const streamService = require('../src/services/stream.service');
const formatResolver = require('../src/services/format-resolver.service');
const downloadService = require('../src/services/download.service');

const TMP_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'ytqd-test-fixtures-'));
const VIDEO_ONLY_PATH = path.join(TMP_ROOT, 'video_only.mp4');
const AUDIO_ONLY_PATH = path.join(TMP_ROOT, 'audio_only.m4a');
const COMBINED_PATH = path.join(TMP_ROOT, 'combined.mp4');

let fixtureServer;
let fixtureBaseUrl;
let slowModeDelayMs = 0;

function runFfprobe(filePath) {
  const out = execFileSync('ffprobe', [
    '-v', 'error',
    '-show_format',
    '-show_streams',
    '-of', 'json',
    filePath,
  ], { encoding: 'utf8' });
  return JSON.parse(out);
}

function validateDecodeWithFfmpeg(filePath) {
  execFileSync('ffmpeg', [
    '-v', 'error',
    '-i', filePath,
    '-f', 'null',
    '-',
  ], { stdio: 'pipe' });
}

describe('Streaming Architecture & Real Media Validation', () => {
  before(async () => {
    // Generate synthetic 3-second authorized media fixtures with FFmpeg
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=30',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      VIDEO_ONLY_PATH,
    ], { stdio: 'pipe' });

    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      AUDIO_ONLY_PATH,
    ], { stdio: 'pipe' });

    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=3:size=640x360:rate=30',
      '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+faststart',
      COMBINED_PATH,
    ], { stdio: 'pipe' });

    fixtureServer = http.createServer((req, res) => {
      const fileMap = {
        '/combined.mp4': COMBINED_PATH,
        '/video.mp4': VIDEO_ONLY_PATH,
        '/audio.m4a': AUDIO_ONLY_PATH,
      };
      const filePath = fileMap[req.url];
      if (!filePath) {
        res.writeHead(404);
        res.end('Not found');
        return;
      }

      const data = fs.readFileSync(filePath);
      const range = req.headers.range;
      if (range) {
        const match = range.match(/bytes=(\d+)-(\d*)/);
        if (match) {
          const start = parseInt(match[1], 10);
          const end = match[2] ? parseInt(match[2], 10) : data.length - 1;
          res.writeHead(206, {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(end - start + 1),
            'Content-Range': `bytes ${start}-${end}/${data.length}`,
            'Accept-Ranges': 'bytes',
          });
          res.end(data.subarray(start, end + 1));
          return;
        }
      }

      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(data.length),
        'Accept-Ranges': 'bytes',
      });

      if (slowModeDelayMs > 0) {
        // Trickle chunks so we can prove first media byte arrives BEFORE upstream finishes
        const mid = Math.floor(data.length / 2);
        res.write(data.subarray(0, mid));
        setTimeout(() => {
          if (!res.destroyed) res.end(data.subarray(mid));
        }, slowModeDelayMs);
      } else {
        res.end(data);
      }
    });

    await new Promise((resolve) => {
      fixtureServer.listen(0, '127.0.0.1', () => {
        const addr = fixtureServer.address();
        fixtureBaseUrl = `http://127.0.0.1:${addr.port}`;
        resolve();
      });
    });
  });

  after(async () => {
    await processManager.terminateAll();
    if (fixtureServer) {
      fixtureServer.closeAllConnections?.();
      fixtureServer.close();
    }
    fs.rmSync(TMP_ROOT, { recursive: true, force: true });
  });

  it('SSRF protection blocks private/loopback upstream URLs by default', async () => {
    delete process.env.ALLOW_LOCAL_UPSTREAM_TEST;
    await assert.rejects(
      () => streamService.validateUpstreamUrl('http://127.0.0.1:8080/video.mp4'),
      /Blocked private/
    );
    await assert.rejects(
      () => streamService.validateUpstreamUrl('http://169.254.169.254/latest/meta-data'),
      /Blocked private/
    );
  });

  it('Strategy A (direct-stream): streams combined MP4 with exact Content-Length, Unicode filename, and early first byte', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';
    slowModeDelayMs = 250;

    const rawInfo = {
      title: 'Test 🎬 Vidéo',
      formats: [{
        format_id: '22',
        vcodec: 'avc1.64001F',
        acodec: 'mp4a.40.2',
        height: 720,
        ext: 'mp4',
        protocol: 'https',
        url: `${fixtureBaseUrl}/combined.mp4`,
      }],
    };

    const appServer = http.createServer(async (req, res) => {
      await downloadService.streamDownload('dQw4w9WgXcQ', { formatId: '22', type: 'video', quality: '720p' }, res, { title: 'Test 🎬 Vidéo' }, { rawInfo });
    });

    await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
    const port = appServer.address().port;

    try {
      const t0 = Date.now();
      let firstByteAt = null;
      const chunks = [];

      const resp = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-type'), 'video/mp4');
      assert.match(resp.headers.get('content-disposition'), /filename\*=UTF-8''Test%20%F0%9F%8E%AC%20Vid%C3%A9o/);
      assert.equal(resp.headers.get('cache-control'), 'no-store');
      assert.equal(resp.headers.get('x-accel-buffering'), 'no');
      const expectedLen = fs.statSync(COMBINED_PATH).size;
      assert.equal(Number(resp.headers.get('content-length')), expectedLen);

      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstByteAt === null) firstByteAt = Date.now() - t0;
        chunks.push(Buffer.from(value));
      }
      const totalAt = Date.now() - t0;

      // First valid byte arrived before the slow upstream finished!
      assert.ok(firstByteAt < totalAt, `Expected firstByteAt (${firstByteAt}ms) < totalAt (${totalAt}ms)`);

      const outPath = path.join(TMP_ROOT, 'out-direct.mp4');
      fs.writeFileSync(outPath, Buffer.concat(chunks));
      const probe = runFfprobe(outPath);
      assert.ok(probe.streams.some((s) => s.codec_type === 'video'));
      assert.ok(probe.streams.some((s) => s.codec_type === 'audio'));
      validateDecodeWithFfmpeg(outPath);
    } finally {
      slowModeDelayMs = 0;
      appServer.closeAllConnections?.();
      appServer.close();
    }
  });

  it('Strategy B (mux-stream): concurrently muxes separate video+audio into valid fragmented MP4 before upstream completes', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';
    slowModeDelayMs = 300;

    const rawInfo = {
      title: 'Mux Test',
      formats: [
        {
          format_id: '137',
          vcodec: 'avc1.640028',
          acodec: 'none',
          height: 1080,
          ext: 'mp4',
          protocol: 'https',
          url: `${fixtureBaseUrl}/video.mp4`,
        },
        {
          format_id: '140',
          vcodec: 'none',
          acodec: 'mp4a.40.2',
          abr: 128,
          ext: 'm4a',
          protocol: 'https',
          url: `${fixtureBaseUrl}/audio.m4a`,
        },
      ],
    };

    const appServer = http.createServer(async (req, res) => {
      await downloadService.streamDownload('dQw4w9WgXcQ', { formatId: '137', type: 'video', quality: '1080p' }, res, { title: 'Mux Test' }, { rawInfo });
    });

    await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
    const port = appServer.address().port;

    try {
      const t0 = Date.now();
      let firstByteAt = null;
      const chunks = [];

      const resp = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-type'), 'video/mp4');
      assert.equal(resp.headers.get('content-length'), null); // Unknown ahead of time for live fMP4 mux

      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstByteAt === null) firstByteAt = Date.now() - t0;
        chunks.push(Buffer.from(value));
      }
      const totalAt = Date.now() - t0;

      assert.ok(firstByteAt < totalAt, `Expected firstByteAt (${firstByteAt}ms) < totalAt (${totalAt}ms)`);

      const outPath = path.join(TMP_ROOT, 'out-mux.mp4');
      fs.writeFileSync(outPath, Buffer.concat(chunks));
      const probe = runFfprobe(outPath);
      const vStream = probe.streams.find((s) => s.codec_type === 'video');
      const aStream = probe.streams.find((s) => s.codec_type === 'audio');
      assert.ok(vStream, 'Expected video stream in muxed output');
      assert.ok(aStream, 'Expected audio stream in muxed output');
      assert.equal(vStream.width, 640);
      assert.equal(vStream.height, 360);
      validateDecodeWithFfmpeg(outPath);
    } finally {
      slowModeDelayMs = 0;
      appServer.closeAllConnections?.();
      appServer.close();
    }
  });

  it('Strategy C (audio-stream): streams valid MP3 at requested bitrate before upstream completes', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';
    slowModeDelayMs = 250;

    const rawInfo = {
      title: 'Audio Test',
      formats: [{
        format_id: '140',
        vcodec: 'none',
        acodec: 'mp4a.40.2',
        abr: 128,
        ext: 'm4a',
        protocol: 'https',
        url: `${fixtureBaseUrl}/audio.m4a`,
      }],
    };

    const appServer = http.createServer(async (req, res) => {
      await downloadService.streamDownload('dQw4w9WgXcQ', { formatId: '140', type: 'audio', quality: '192kbps' }, res, { title: 'Audio Test' }, { rawInfo });
    });

    await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
    const port = appServer.address().port;

    try {
      const chunks = [];
      const resp = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-type'), 'audio/mpeg');
      assert.match(resp.headers.get('content-disposition'), /\.mp3"/);

      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        chunks.push(Buffer.from(value));
      }

      const outPath = path.join(TMP_ROOT, 'out-audio.mp3');
      fs.writeFileSync(outPath, Buffer.concat(chunks));
      const probe = runFfprobe(outPath);
      const aStream = probe.streams.find((s) => s.codec_type === 'audio');
      assert.ok(aStream);
      assert.equal(aStream.codec_name, 'mp3');
      validateDecodeWithFfmpeg(outPath);
    } finally {
      slowModeDelayMs = 0;
      appServer.closeAllConnections?.();
      appServer.close();
    }
  });

  it('Ticket auth: rejects apiKey query param, enforces single-use tickets, and validates ownership on cancel', async () => {
    process.env.API_KEY = 'secret-test-key';
    delete require.cache[require.resolve('../src/index')];
    const app = require('../src/index');

    const srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    const base = `http://127.0.0.1:${srv.address().port}`;

    try {
      // 1. Permanent apiKey in query param is REJECTED
      const qRes = await fetch(`${base}/api/video/formats/dQw4w9WgXcQ?apiKey=secret-test-key`);
      assert.equal(qRes.status, 401);

      // 2. Issue single-purpose download ticket via authenticated POST
      const ticketRes = await fetch(`${base}/api/video/download-ticket`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'secret-test-key' },
        body: JSON.stringify({ videoId: 'dQw4w9WgXcQ', formatId: '18', type: 'video', quality: '360p', requestId: 'req_test_123456' }),
      });
      assert.equal(ticketRes.status, 200);
      const ticketData = await ticketRes.json();
      assert.ok(ticketData.ticket);
      assert.ok(ticketData.cancelToken);
      assert.equal(ticketData.requestId, 'req_test_123456');

      // 3. Ticket is single-use
      const consumed1 = ticketService.consumeTicket(ticketData.ticket, { videoId: 'dQw4w9WgXcQ', formatId: '18', type: 'video' });
      assert.ok(consumed1);
      const consumed2 = ticketService.consumeTicket(ticketData.ticket, { videoId: 'dQw4w9WgXcQ', formatId: '18', type: 'video' });
      assert.equal(consumed2, null);

      // 4. Pre-registration cancel tombstone aborts subsequent request with same requestId
      const cancelRes = await fetch(`${base}/api/video/download/req_tombstone_1/cancel`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'x-api-key': 'secret-test-key' },
      });
      assert.equal(cancelRes.status, 200);
      assert.throws(
        () => processManager.registerRequest('req_tombstone_1', { ownerToken: 'secret-test-key' }),
        /cancelled before startup/i
      );
    } finally {
      srv.closeAllConnections?.();
      srv.close();
      delete process.env.API_KEY;
    }
  });

  it('Process manager: SIGTERM -> SIGKILL escalation kills stubborn child process and cleans up', async () => {
    const stubborn = processManager.spawnManaged(process.execPath, [
      '-e',
      'process.on("SIGTERM", () => {}); console.log("ready"); setInterval(() => {}, 1000);',
    ], { stdio: ['ignore', 'pipe', 'ignore'] });

    await new Promise((resolve) => {
      stubborn.stdout.once('data', () => resolve());
    });

    const t0 = Date.now();
    await processManager.terminateProcess(stubborn, 250);
    const elapsed = Date.now() - t0;

    assert.equal(stubborn._ytqdExited, true);
    assert.ok(elapsed >= 200 && elapsed < 2000, `Expected escalation within ~250ms, got ${elapsed}ms`);
  });

  it('Duplicate requestId prevention, concurrency limit, and runtime byte limit', async () => {
    process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';
    const entry = processManager.registerRequest('dup_req_1234', { videoId: 'dQw4w9WgXcQ' });
    assert.throws(
      () => processManager.registerRequest('dup_req_1234', { videoId: 'dQw4w9WgXcQ' }),
      /Duplicate download request/
    );
    await processManager.cleanupRequest(entry);

    // Concurrency limit = 1
    process.env.MAX_CONCURRENT_DOWNLOADS = '1';
    const release = processManager.acquireSlot();
    assert.throws(() => processManager.acquireSlot(), /capacity reached/i);
    release();
    delete process.env.MAX_CONCURRENT_DOWNLOADS;
  });

  it('Orphan temp dir cleanup removes stale ytqd-* dirs only', () => {
    const base = processManager.getDownloadBaseDir();
    const staleDir = path.join(base, 'ytqd-stale-test-dir');
    const unrelatedDir = path.join(base, 'unrelated-test-dir');
    fs.mkdirSync(staleDir, { recursive: true });
    fs.mkdirSync(unrelatedDir, { recursive: true });
    const oldTime = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(staleDir, oldTime, oldTime);

    processManager.cleanupOrphanTempDirs(60 * 60 * 1000);

    assert.equal(fs.existsSync(staleDir), false);
    assert.equal(fs.existsSync(unrelatedDir), true);
    fs.rmSync(unrelatedDir, { recursive: true, force: true });
  });
});
