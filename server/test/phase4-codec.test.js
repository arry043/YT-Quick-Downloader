const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('os');
const { execFileSync } = require('node:child_process');

process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

const { normalizeVideoCodec, normalizeAudioCodec } = require('../src/services/media/codec-compatibility.service');
const hardwareAccel = require('../src/services/media/hardware-acceleration.service');
const codecSelection = require('../src/services/media/codec-selection.service');
const mediaValidation = require('../src/services/media/media-validation.service');
const { parseFfmpegProgressBlock } = require('../src/services/strategies/finalized-mp4.strategy');
const processManager = require('../src/services/process-manager.service');
const downloadService = require('../src/services/download.service');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ytqd-phase4-test-'));
const VP9_PATH = path.join(TMP_DIR, 'src_vp9.webm');
const AAC_PATH = path.join(TMP_DIR, 'src_aac.m4a');

let fixtureServer;
let fixtureBaseUrl;

describe('Phase 4: Smart Codec Selection, Hardware Accel, Finalized MP4 & Seek Validation', () => {
  before(async () => {
    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'testsrc=duration=6:size=1280x720:rate=25',
      '-c:v', 'libvpx-vp9', '-b:v', '1M', '-g', '150',
      VP9_PATH,
    ], { stdio: 'pipe' });

    execFileSync('ffmpeg', [
      '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6',
      '-c:a', 'aac', '-b:a', '128k',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      AAC_PATH,
    ], { stdio: 'pipe' });

    fixtureServer = http.createServer((req, res) => {
      const file = req.url === '/vp9.webm' ? VP9_PATH : req.url === '/aac.m4a' ? AAC_PATH : null;
      if (!file) {
        res.writeHead(404);
        res.end();
        return;
      }
      const data = fs.readFileSync(file);
      res.writeHead(200, { 'Content-Length': String(data.length) });
      res.end(data);
    });

    await new Promise((resolve) => {
      fixtureServer.listen(0, '127.0.0.1', () => {
        fixtureBaseUrl = `http://127.0.0.1:${fixtureServer.address().port}`;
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
    fs.rmSync(TMP_DIR, { recursive: true, force: true });
  });

  it('Normalizes codec aliases accurately', () => {
    assert.equal(normalizeVideoCodec('avc1.640028'), 'h264');
    assert.equal(normalizeVideoCodec('hvc1.1.6.L150.90'), 'hevc');
    assert.equal(normalizeVideoCodec('vp09.00.50.08'), 'vp9');
    assert.equal(normalizeVideoCodec('av01.0.09M.08'), 'av1');
    assert.equal(normalizeAudioCodec('mp4a.40.2'), 'aac');
    assert.equal(normalizeAudioCodec('opus'), 'opus');
  });

  it('Detects VideoToolbox hardware acceleration via real smoke test on macOS', async () => {
    const caps = await hardwareAccel.detectCapabilities({ forceRefresh: true });
    assert.equal(caps.platform, process.platform);
    if (process.platform === 'darwin') {
      assert.equal(caps.hevc.available, true);
      assert.equal(caps.hevc.encoder, 'hevc_videotoolbox');
      assert.equal(caps.hevc.hardware, true);
      assert.equal(caps.h264.available, true);
      assert.equal(caps.h264.encoder, 'h264_videotoolbox');
    }

    const sw = hardwareAccel.selectEncoder({ targetCodec: 'h264', hwPreference: 'disabled', capabilities: caps });
    assert.equal(sw.encoder, 'libx264');
    assert.equal(sw.hardwareAccelerated, false);
  });

  it('Smart Codec Selection: chooses stream copy, audio-only transcode, WebM original, and Apple HEVC appropriately', async () => {
    const h264Fmt = { format_id: '137', vcodec: 'avc1.640028', acodec: 'none', height: 1080, fps: 30, protocol: 'https', tbr: 4000 };
    const vp9Fmt = { format_id: '248', vcodec: 'vp09.00.40.08', acodec: 'none', height: 1080, fps: 30, protocol: 'https', tbr: 3500 };
    const vp94kFmt = { format_id: '313', vcodec: 'vp09.00.50.08', acodec: 'none', height: 2160, fps: 25, protocol: 'https', tbr: 10756 };
    const aacFmt = { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, protocol: 'https' };
    const opusFmt = { format_id: '251', vcodec: 'none', acodec: 'opus', abr: 160, protocol: 'https' };

    // 1. H.264 + AAC in auto -> lossless live copy
    const p1 = await codecSelection.buildProcessingPlan({
      formats: [h264Fmt, aacFmt],
      videoFormat: h264Fmt,
      audioFormat: aacFmt,
      compatibilityMode: 'auto',
    });
    assert.equal(p1.videoAction, 'copy');
    assert.equal(p1.audioAction, 'copy');
    assert.equal(p1.deliveryMode, 'live');

    // 2. H.264 + Opus in universal -> copy video, transcode audio to AAC
    const p2 = await codecSelection.buildProcessingPlan({
      formats: [h264Fmt, opusFmt],
      videoFormat: h264Fmt,
      audioFormat: opusFmt,
      compatibilityMode: 'universal',
    });
    assert.equal(p2.videoAction, 'copy');
    assert.equal(p2.audioAction, 'transcode');
    assert.equal(p2.outputAudioCodec, 'aac');

    // 3. Auto switches VP9 1080p -> equivalent H.264 1080p when formatId is not locked
    const p3 = await codecSelection.buildProcessingPlan({
      formats: [vp9Fmt, h264Fmt, aacFmt],
      videoFormat: vp9Fmt,
      audioFormat: aacFmt,
      explicitFormatId: false,
      compatibilityMode: 'auto',
    });
    assert.equal(p3.switchedSource, true);
    assert.equal(p3.videoAction, 'copy');
    assert.equal(p3.outputVideoCodec, 'h264');

    // 4. VP9 + Opus in original -> WebM stream copy with warning
    const p4 = await codecSelection.buildProcessingPlan({
      formats: [vp94kFmt, opusFmt],
      videoFormat: vp94kFmt,
      audioFormat: opusFmt,
      explicitFormatId: true,
      compatibilityMode: 'original',
    });
    assert.equal(p4.videoAction, 'copy');
    assert.equal(p4.audioAction, 'copy');
    assert.equal(p4.outputContainer, 'webm');
    assert.ok(p4.warning);

    // 5. VP9 4K + AAC in apple with explicit finalized delivery -> HEVC VideoToolbox finalized MP4 with 2s keyframes
    const p5 = await codecSelection.buildProcessingPlan({
      formats: [vp94kFmt, aacFmt],
      videoFormat: vp94kFmt,
      audioFormat: aacFmt,
      explicitFormatId: true,
      compatibilityMode: 'apple',
      deliveryPreference: 'finalized',
    });
    assert.equal(p5.videoAction, 'transcode');
    assert.equal(p5.audioAction, 'copy');
    assert.equal(p5.outputVideoCodec, 'hevc');
    assert.equal(p5.deliveryMode, 'finalized');
    assert.equal(p5.keyframeIntervalSeconds, 2);
  });

  it('Finalized MP4 strategy: converts VP9 + AAC to Apple HEVC (hvc1) +faststart, passes ffprobe, decode, and random seek tests', async () => {
    process.env.MIN_FREE_DISK_SPACE_MB = '50';
    const rawInfo = {
      title: 'Apple Compat Test',
      duration: 6,
      formats: [
        { format_id: '313', vcodec: 'vp09.00.50.08', acodec: 'none', height: 720, fps: 25, ext: 'webm', protocol: 'https', url: `${fixtureBaseUrl}/vp9.webm` },
        { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a', protocol: 'https', url: `${fixtureBaseUrl}/aac.m4a` },
      ],
    };

    const appSrv = http.createServer(async (req, res) => {
      await downloadService.streamDownload(
        'dQw4w9WgXcQ',
        { formatId: '313', type: 'video', quality: '720p', compatibilityMode: 'apple', conversionQuality: 'balanced', deliveryMode: 'finalized' },
        res,
        { title: 'Apple Compat Test' },
        { rawInfo }
      );
    });
    await new Promise((r) => appSrv.listen(0, '127.0.0.1', r));
    const port = appSrv.address().port;

    try {
      const resp = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-type'), 'video/mp4');
      assert.ok(Number(resp.headers.get('content-length')) > 0);

      const outPath = path.join(TMP_DIR, 'apple-finalized.mp4');
      fs.writeFileSync(outPath, Buffer.from(await resp.arrayBuffer()));

      const probe = await mediaValidation.probeOutputFile(outPath);
      assert.equal(probe.videoStream.codec_name, 'hevc');
      if (process.platform === 'darwin') {
        assert.equal(probe.videoStream.codec_tag_string, 'hvc1');
      }
      assert.equal(probe.videoStream.width, 1280);
      assert.equal(probe.videoStream.height, 720);
      assert.equal(probe.audioStream.codec_name, 'aac');

      const kf = await mediaValidation.validateKeyframeIntervals(outPath);
      assert.ok(kf.maxGapSec <= 2.1, `Expected keyframe gap <= 2.1s, got ${kf.maxGapSec}s`);

      await mediaValidation.validateFullDecode(outPath);

      // Random seeking validation at 10%, 50%, 90%
      for (const pct of [0.1, 0.5, 0.9]) {
        const ts = (probe.durationSec * pct).toFixed(2);
        execFileSync('ffmpeg', ['-v', 'error', '-ss', ts, '-i', outPath, '-vframes', '1', '-f', 'null', '-'], { stdio: 'pipe' });
      }
    } finally {
      appSrv.closeAllConnections?.();
      appSrv.close();
      delete process.env.MIN_FREE_DISK_SPACE_MB;
    }
  });

  it('Parses FFmpeg machine-readable -progress output and enforces MAX_CONCURRENT_TRANSCODES=1', () => {
    const parsed = parseFfmpegProgressBlock('out_time_us=12500000\nfps=59.2\nspeed=2.35x\nprogress=continue\n', 25);
    assert.equal(parsed.processedTimeSec, 12.5);
    assert.equal(parsed.fps, 59.2);
    assert.equal(parsed.speedMultiplier, 2.35);
    assert.equal(Math.round(parsed.progressPct), 50);

    process.env.MAX_CONCURRENT_TRANSCODES = '1';
    const rel = processManager.acquireProcessingSlot('transcode');
    assert.throws(() => processManager.acquireProcessingSlot('transcode'), /transcode capacity reached/i);
    rel();
    delete process.env.MAX_CONCURRENT_TRANSCODES;
  });

  it('GET /api/video/capabilities returns verified encoder capabilities', async () => {
    delete require.cache[require.resolve('../src/index')];
    const app = require('../src/index');
    const srv = await new Promise((resolve) => {
      const s = app.listen(0, '127.0.0.1', () => resolve(s));
    });
    try {
      const res = await fetch(`http://127.0.0.1:${srv.address().port}/api/video/capabilities`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.ok(data.hevc);
      assert.ok(data.h264);
    } finally {
      srv.closeAllConnections?.();
      srv.close();
    }
  });
});
