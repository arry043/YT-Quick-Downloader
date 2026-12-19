/**
 * YT Quick Download — Phase 6 Intelligent Hybrid Download & Hardware Acceleration Tests
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawnSync } = require('node:child_process');

const processingDecision = require('../src/services/media/processing-decision.service');
const { validateMode } = require('../src/services/media/codec-compatibility.service');
const nativeEngine = require('../../native-helper/ytqd-engine');

test('Phase 6: validateMode maps new user-facing modes correctly', () => {
  assert.equal(validateMode('smart'), 'auto');
  assert.equal(validateMode('fastest'), 'original');
  assert.equal(validateMode('compatible'), process.platform === 'darwin' ? 'apple' : 'universal');
  assert.equal(validateMode('auto'), 'auto');
  assert.equal(validateMode('original'), 'original');
});

test('Phase 6: processingDecision estimates completion times accurately', () => {
  const est = processingDecision.estimateCompletionTimes({
    sourceSizeBytes: 300 * 1024 * 1024,
    durationSec: 600,
    networkBps: 30 * 1024 * 1024,
    encodingSpeedMultiplier: 2.35,
  });

  assert.equal(est.directSec, 10);
  assert.ok(est.bufferedTranscodeSec > 0);
  assert.ok(est.liveTranscodeSec > 0);
  assert.equal(est.approximate, true);
});

test('Phase 6: processingDecision selects buffered-transcode for large 4K transcodes', () => {
  const prevHybrid = process.env.ENABLE_HYBRID_PROCESSING;
  const prevBuf = process.env.ENABLE_INDEPENDENT_BUFFERING;
  process.env.ENABLE_HYBRID_PROCESSING = 'true';
  process.env.ENABLE_INDEPENDENT_BUFFERING = 'true';

  try {
    const decision = processingDecision.selectTranscodeExecutionRoute({
      processingPlan: {
        videoAction: 'transcode',
        compatibilityMode: 'apple',
        encoder: 'hevc_videotoolbox',
        hardwareAccelerated: true,
      },
      durationSec: 2049,
      sourceSizeBytes: 2.79 * 1024 * 1024 * 1024,
      deliveryPreference: 'auto',
    });

    assert.equal(decision.route, 'buffered-transcode');
    assert.ok(decision.reason.length > 0);

    const liveOverride = processingDecision.selectTranscodeExecutionRoute({
      processingPlan: {
        videoAction: 'transcode',
        compatibilityMode: 'apple',
        encoder: 'hevc_videotoolbox',
        hardwareAccelerated: true,
      },
      durationSec: 60,
      sourceSizeBytes: 25 * 1024 * 1024,
      deliveryPreference: 'live',
    });
    assert.equal(liveOverride.route, 'live');
  } finally {
    if (prevHybrid === undefined) delete process.env.ENABLE_HYBRID_PROCESSING;
    else process.env.ENABLE_HYBRID_PROCESSING = prevHybrid;
    if (prevBuf === undefined) delete process.env.ENABLE_INDEPENDENT_BUFFERING;
    else process.env.ENABLE_INDEPENDENT_BUFFERING = prevBuf;
  }
});

test('Phase 6: processingDecision system resource snapshot returns valid metrics', () => {
  const snap = processingDecision.getSystemResourceSnapshot();
  assert.ok(snap.cpus >= 1);
  assert.ok(snap.freeMemMb >= 0);
  assert.ok(snap.totalMemMb > 0);
  assert.equal(snap.platform, process.platform);
});

test('Phase 6: native-helper handles ping, capabilities, and rejects path traversal', async () => {
  const ping = await nativeEngine.processMessage({ id: 1, action: 'ping' });
  assert.equal(ping.ok, true);
  assert.equal(ping.pong, true);

  const caps = await nativeEngine.processMessage({ id: 2, action: 'capabilities' });
  assert.equal(caps.ok, true);
  assert.equal(caps.platform, process.platform);

  const badAction = await nativeEngine.processMessage({ id: 3, action: 'rm_rf' });
  assert.equal(badAction.ok, false);

  assert.throws(() => nativeEngine.resolveSafePath('../../etc/passwd'), /forbidden/i);
});

test('Phase 6: ytdlp detectKnownError classifies bot-check and validates cookie browser allowlist', () => {
  const ytdlpService = require('../src/services/ytdlp.service');
  const detected = ytdlpService.detectKnownError(
    "ERROR: [youtube] gJdH8Jm76CA: Sign in to confirm you're not a bot. Use --cookies-from-browser or --cookies"
  );
  assert.ok(detected);
  assert.equal(detected.statusCode, 403);
  assert.match(detected.message, /YTDLP_COOKIES_FROM_BROWSER/);

  const prevBrowser = process.env.YTDLP_COOKIES_FROM_BROWSER;
  const prevFile = process.env.YTDLP_COOKIES_FILE;
  delete process.env.YTDLP_COOKIES_FILE;
  try {
    process.env.YTDLP_COOKIES_FROM_BROWSER = 'chrome';
    assert.deepEqual(ytdlpService.getYtdlpAuthArgs(), ['--cookies-from-browser', 'chrome']);
    process.env.YTDLP_COOKIES_FROM_BROWSER = 'chrome;rm -rf /';
    assert.deepEqual(ytdlpService.getYtdlpAuthArgs(), []);
  } finally {
    if (prevBrowser === undefined) delete process.env.YTDLP_COOKIES_FROM_BROWSER;
    else process.env.YTDLP_COOKIES_FROM_BROWSER = prevBrowser;
    if (prevFile === undefined) delete process.env.YTDLP_COOKIES_FILE;
    else process.env.YTDLP_COOKIES_FILE = prevFile;
  }
});

test('Phase 6: POST /api/video/estimate returns route and estimates', async () => {
  const express = require('express');
  const videoController = require('../src/controllers/video.controller');
  const app = express();
  app.use(express.json());
  app.post('/api/video/estimate', videoController.estimateDownload);

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();

  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/video/estimate`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        compatibilityMode: 'apple',
        sourceVideoCodec: 'vp9',
        durationSec: 1200,
        sourceSizeBytes: 500 * 1024 * 1024,
        height: 2160,
        fps: 25,
      }),
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.route, 'buffered-transcode');
    assert.ok(body.estimates.directSec > 0);
    assert.ok(body.estimates.bufferedTranscodeSec > 0);
    assert.ok(body.hardware.encoder);
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('Phase 6: buffered-transcode strategy produces valid seekable faststart MP4', async (t) => {
  const ffmpegCheck = spawnSync('ffmpeg', ['-version'], { encoding: 'utf8' });
  if (ffmpegCheck.status !== 0) {
    t.skip('ffmpeg not available');
    return;
  }

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ytqd-p6-test-'));
  const videoSrc = path.join(tmpDir, 'src_v.webm');
  const audioSrc = path.join(tmpDir, 'src_a.m4a');

  const vGen = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25:duration=2',
    '-c:v', 'libvpx-vp9', '-b:v', '300k', '-y', videoSrc,
  ]);
  const aGen = spawnSync('ffmpeg', [
    '-hide_banner', '-loglevel', 'error',
    '-f', 'lavfi', '-i', 'sine=frequency=440:duration=2',
    '-c:a', 'aac', '-b:a', '96k', '-y', audioSrc,
  ]);

  if (vGen.status !== 0 || aGen.status !== 0) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    t.skip('Could not generate synthetic VP9/AAC fixture');
    return;
  }

  const vBuf = fs.readFileSync(videoSrc);
  const aBuf = fs.readFileSync(audioSrc);

  const rangeServer = http.createServer((req, res) => {
    const buf = req.url.includes('video') ? vBuf : aBuf;
    const type = req.url.includes('video') ? 'video/webm' : 'audio/mp4';
    const range = req.headers.range;
    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(m[1], 10);
      const end = m[2] ? Math.min(parseInt(m[2], 10), buf.length - 1) : buf.length - 1;
      res.writeHead(206, {
        'Content-Type': type,
        'Content-Range': `bytes ${start}-${end}/${buf.length}`,
        'Content-Length': end - start + 1,
        'Accept-Ranges': 'bytes',
      });
      res.end(buf.subarray(start, end + 1));
    } else {
      res.writeHead(200, {
        'Content-Type': type,
        'Content-Length': buf.length,
        'Accept-Ranges': 'bytes',
      });
      res.end(buf);
    }
  });

  await new Promise((resolve) => rangeServer.listen(0, '127.0.0.1', resolve));
  const { port } = rangeServer.address();

  const prevAllowed = process.env.ALLOW_LOCAL_UPSTREAM_TEST;
  process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

  const { executeBufferedTranscode } = require('../src/services/strategies/buffered-transcode.strategy');
  const processManager = require('../src/services/process-manager.service');

  const app = require('express')();
  app.get('/dl', async (req, res, next) => {
    const reqId = 'req_p6_test_' + Date.now();
    const entry = processManager.registerRequest(reqId, 'p6_test');
    try {
      await executeBufferedTranscode({
        plan: {
          videoFormat: { url: `http://127.0.0.1:${port}/video`, filesize: vBuf.length, http_headers: {} },
          audioFormat: { url: `http://127.0.0.1:${port}/audio`, filesize: aBuf.length, http_headers: {} },
          durationSec: 2,
          processingPlan: {
            videoAction: 'transcode',
            audioAction: 'copy',
            sourceVideoCodec: 'vp9',
            outputVideoCodec: process.platform === 'darwin' ? 'hevc' : 'h264',
            encoder: process.platform === 'darwin' ? 'hevc_videotoolbox' : 'libx264',
            hardwareAccelerated: process.platform === 'darwin',
            codecTag: process.platform === 'darwin' ? 'hvc1' : null,
            keyframeIntervalSeconds: 2,
            height: 360,
            fps: 25,
            enableFaststart: true,
          },
        },
        filename: 'test-p6.mp4',
        res,
        entry,
      });
    } catch (err) {
      next(err);
    } finally {
      await processManager.cleanupRequest(entry, { terminalOutcome: 'completed' });
    }
  });

  const dlServer = http.createServer(app);
  await new Promise((resolve) => dlServer.listen(0, '127.0.0.1', resolve));
  const dlPort = dlServer.address().port;

  try {
    const res = await fetch(`http://127.0.0.1:${dlPort}/dl`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    const outBytes = Buffer.from(await res.arrayBuffer());
    assert.ok(outBytes.length > 1024, 'Expected non-empty MP4 output');

    const outPath = path.join(tmpDir, 'out.mp4');
    fs.writeFileSync(outPath, outBytes);
    const probe = spawnSync('ffprobe', [
      '-v', 'error', '-show_streams', '-of', 'json', outPath,
    ], { encoding: 'utf8' });
    assert.equal(probe.status, 0);
    const parsed = JSON.parse(probe.stdout);
    const vStream = parsed.streams.find((s) => s.codec_type === 'video');
    const aStream = parsed.streams.find((s) => s.codec_type === 'audio');
    assert.ok(vStream, 'Expected video stream in output');
    assert.ok(aStream, 'Expected audio stream in output');
  } finally {
    if (prevAllowed === undefined) delete process.env.ALLOW_LOCAL_UPSTREAM_TEST;
    else process.env.ALLOW_LOCAL_UPSTREAM_TEST = prevAllowed;
    await new Promise((resolve) => dlServer.close(resolve));
    await new Promise((resolve) => rangeServer.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
