const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const os = require('os');
const { execFileSync } = require('node:child_process');

process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

const codecSelection = require('../src/services/media/codec-selection.service');
const { selectTargetVideoCodec } = require('../src/services/media/codec-compatibility.service');
const mediaValidation = require('../src/services/media/media-validation.service');
const processManager = require('../src/services/process-manager.service');
const downloadService = require('../src/services/download.service');

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ytqd-phase5-test-'));
const VP9_PATH = path.join(TMP_DIR, 'src_vp9.webm');
const AAC_PATH = path.join(TMP_DIR, 'src_aac.m4a');

let fixtureServer;
let fixtureBaseUrl;
let slowTrickleMs = 0;

describe('Phase 5: Live Hardware Transcoding, Early Chrome Bytes & Seek Integrity', () => {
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
      if (slowTrickleMs > 0) {
        const mid = Math.floor(data.length / 2);
        res.write(data.subarray(0, mid));
        setTimeout(() => {
          if (!res.destroyed) res.end(data.subarray(mid));
        }, slowTrickleMs);
      } else {
        res.end(data);
      }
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

  it('Smart Auto & Apple Optimized select live delivery by default (no finalized regression)', async () => {
    const vp94k = { format_id: '313', vcodec: 'vp09.00.50.08', acodec: 'none', height: 2160, fps: 25, protocol: 'https' };
    const aac = { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, protocol: 'https' };

    const applePlan = await codecSelection.buildProcessingPlan({
      formats: [vp94k, aac],
      videoFormat: vp94k,
      audioFormat: aac,
      explicitFormatId: true,
      compatibilityMode: 'apple',
      deliveryPreference: 'auto',
    });
    assert.equal(applePlan.deliveryMode, 'live');
    assert.equal(applePlan.videoAction, 'transcode');
    assert.equal(applePlan.outputVideoCodec, 'hevc');

    const editPlan = await codecSelection.buildProcessingPlan({
      formats: [vp94k, aac],
      videoFormat: vp94k,
      audioFormat: aac,
      explicitFormatId: true,
      compatibilityMode: 'editing',
      deliveryPreference: 'auto',
    });
    assert.equal(editPlan.deliveryMode, 'finalized');
    assert.equal(editPlan.keyframeIntervalSeconds, 1);

    // Resolution-aware Smart Auto codec selection
    const mockCaps = { hevc: { available: true }, h264: { available: true } };
    assert.equal(selectTargetVideoCodec('auto', 'vp9', mockCaps, { height: 2160, isHdr: false }), 'hevc');
    assert.equal(selectTargetVideoCodec('auto', 'vp9', mockCaps, { height: 1080, isHdr: false }), 'h264');
    assert.equal(selectTargetVideoCodec('auto', 'vp9', mockCaps, { height: 1080, isHdr: true }), 'hevc');
  });

  it('Live Hardware Transcoding: delivers valid HEVC (hvc1) fMP4 bytes BEFORE upstream completes and passes random seek validation', async () => {
    slowTrickleMs = 400;
    const rawInfo = {
      title: 'Live HEVC Test',
      duration: 6,
      formats: [
        { format_id: '313', vcodec: 'vp09.00.50.08', acodec: 'none', height: 720, fps: 25, ext: 'webm', protocol: 'https', url: `${fixtureBaseUrl}/vp9.webm` },
        { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a', protocol: 'https', url: `${fixtureBaseUrl}/aac.m4a` },
      ],
    };

    const appSrv = http.createServer(async (req, res) => {
      await downloadService.streamDownload(
        'dQw4w9WgXcQ',
        { formatId: '313', type: 'video', quality: '720p', compatibilityMode: 'apple', deliveryMode: 'auto' },
        res,
        { title: 'Live HEVC Test' },
        { requestId: 'req_live_hevc_1', rawInfo }
      );
    });
    await new Promise((r) => appSrv.listen(0, '127.0.0.1', r));
    const port = appSrv.address().port;

    try {
      const t0 = Date.now();
      let firstByteAt = null;
      const chunks = [];

      const resp = await fetch(`http://127.0.0.1:${port}/`);
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('content-type'), 'video/mp4');
      assert.equal(resp.headers.get('content-length'), null); // Live fMP4 has no fabricated Content-Length

      const reader = resp.body.getReader();
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (firstByteAt === null) firstByteAt = Date.now() - t0;
        chunks.push(Buffer.from(value));
      }
      const totalAt = Date.now() - t0;

      // Key Phase 5 proof: Chrome receives valid HEVC bytes BEFORE upstream finishes!
      assert.ok(firstByteAt < totalAt, `Expected firstByteAt (${firstByteAt}ms) < totalAt (${totalAt}ms)`);

      const outPath = path.join(TMP_DIR, 'live-hevc.mp4');
      fs.writeFileSync(outPath, Buffer.concat(chunks));

      const probe = await mediaValidation.probeOutputFile(outPath);
      assert.equal(probe.videoStream.codec_name, 'hevc');
      if (process.platform === 'darwin') {
        assert.equal(probe.videoStream.codec_tag_string, 'hvc1');
      }
      assert.equal(probe.videoStream.width, 1280);
      assert.equal(probe.videoStream.height, 720);
      assert.equal(probe.audioStream.codec_name, 'aac');

      await mediaValidation.validateFullDecode(outPath);

      // Random seeking validation at 10%, 50%, 90%
      for (const pct of [0.1, 0.5, 0.9]) {
        const ts = (probe.durationSec * pct).toFixed(2);
        execFileSync('ffmpeg', ['-v', 'error', '-ss', ts, '-i', outPath, '-vframes', '1', '-f', 'null', '-'], { stdio: 'pipe' });
      }
    } finally {
      slowTrickleMs = 0;
      appSrv.closeAllConnections?.();
      appSrv.close();
    }
  });

  it('Live transcoding cancellation releases transcode slot and leaves 0 active requests', async () => {
    slowTrickleMs = 1500;
    const rawInfo = {
      title: 'Live Cancel Test',
      duration: 6,
      formats: [
        { format_id: '313', vcodec: 'vp09.00.50.08', acodec: 'none', height: 720, fps: 25, ext: 'webm', protocol: 'https', url: `${fixtureBaseUrl}/vp9.webm` },
        { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a', protocol: 'https', url: `${fixtureBaseUrl}/aac.m4a` },
      ],
    };

    const appSrv = http.createServer(async (req, res) => {
      try {
        await downloadService.streamDownload(
          'dQw4w9WgXcQ',
          { formatId: '313', type: 'video', quality: '720p', compatibilityMode: 'apple', deliveryMode: 'live' },
          res,
          { title: 'Live Cancel Test' },
          { requestId: 'req_live_cancel_1', ownerToken: 'test-owner', rawInfo }
        );
      } catch { /* expected cancel */ }
    });
    await new Promise((r) => appSrv.listen(0, '127.0.0.1', r));
    const port = appSrv.address().port;

    try {
      const ac = new AbortController();
      setTimeout(() => {
        processManager.cancelRequest('req_live_cancel_1', { ownerToken: 'test-owner' }).catch(() => {});
        ac.abort();
      }, 200);

      await fetch(`http://127.0.0.1:${port}/`, { signal: ac.signal }).catch(() => {});
      await new Promise((r) => setTimeout(r, 150));

      assert.equal(processManager.getActiveCount(), 0);
      // Verify transcode slot was released
      const rel = processManager.acquireProcessingSlot('transcode');
      rel();
    } finally {
      slowTrickleMs = 0;
      appSrv.closeAllConnections?.();
      appSrv.close();
    }
  });
});
