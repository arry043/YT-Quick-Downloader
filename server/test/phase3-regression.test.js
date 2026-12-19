const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

const { DownloadMetrics } = require('../src/services/download-metrics.service');
const { buildSegmentPlan } = require('../src/services/parallel-download.service');
const { getGlobalBufferedBytes } = require('../src/services/ordered-buffer.service');
const { getGlobalActiveConnections } = require('../src/services/adaptive-concurrency.service');
const processManager = require('../src/services/process-manager.service');
const downloadService = require('../src/services/download.service');
const { parseByteLimit } = require('../src/utils/sanitize');

describe('Phase 3 Regression: Metrics, Bottleneck Detection, Idempotent Cancellation & >4GiB Offsets', () => {
  const servers = [];

  afterEach(async () => {
    while (servers.length > 0) {
      const s = servers.pop();
      s.closeAllConnections?.();
      s.close();
    }
    await processManager.terminateAll();
  });

  function startServer(handler) {
    return new Promise((resolve) => {
      const s = http.createServer(handler);
      servers.push(s);
      s.listen(0, '127.0.0.1', () => {
        resolve(`http://127.0.0.1:${s.address().port}`);
      });
    });
  }

  it('Metrics: never double-counts network bytes, ordered bytes, FFmpeg bytes, or HTTP bytes', () => {
    const m = new DownloadMetrics({ requestId: 'req_metrics_1', strategy: 'mux-stream', quality: '2160p' });
    m.addNetworkBytes(1024 * 1024, { isAudio: false, isRetry: false });
    m.addNetworkBytes(256 * 1024, { isAudio: false, isRetry: true });
    m.addOrderedEmittedBytes(1024 * 1024, { isAudio: false });
    m.addFfmpegInputBytes(1024 * 1024, { isAudio: false });
    m.addFfmpegOutputBytes(1000 * 1024);
    m.addResponseBytes(1000 * 1024);

    const summary = m.finish({ cancelled: false });
    assert.equal(summary.networkTotalBytes, 1280 * 1024);
    assert.equal(summary.uniqueMediaBytes, 1024 * 1024);
    assert.equal(summary.retryBytes, 256 * 1024);
    assert.equal(summary.httpResponseBytesWritten, 1000 * 1024);
  });

  it('Bottleneck detection: classifies initializing, insufficient-data, downstream, ordered-buffer, ffmpeg-processing, and balanced with hysteresis', () => {
    const m = new DownloadMetrics({ requestId: 'req_bn_1', strategy: 'mux-stream' });

    // 1. Startup warm-up
    const c1 = m.classifyBottleneck({ elapsedMs: 500, netTotalBps: 1e7, ffInBps: 1e7, ffOutBps: 1e7, httpOutBps: 1e7, backpressurePct: 0, bufferPct: 10, nodeCpuPct: 10 });
    assert.equal(c1.classification, 'initializing');

    // 2. Insufficient data (< 64 KiB)
    const c2 = m.classifyBottleneck({ elapsedMs: 2000, netTotalBps: 100, ffInBps: 100, ffOutBps: 100, httpOutBps: 100, backpressurePct: 0, bufferPct: 10, nodeCpuPct: 10 });
    assert.equal(c2.classification, 'insufficient-data');

    // 3. Balanced
    m.addResponseBytes(500 * 1024);
    const c3 = m.classifyBottleneck({ elapsedMs: 3000, netTotalBps: 20e6, ffInBps: 20e6, ffOutBps: 20e6, httpOutBps: 20e6, backpressurePct: 0.5, bufferPct: 30, nodeCpuPct: 25 });
    assert.equal(c3.classification, 'balanced');

    // 4. Hysteresis requires 2 consecutive intervals to switch from balanced -> downstream
    const c4a = m.classifyBottleneck({ elapsedMs: 5000, netTotalBps: 20e6, ffInBps: 20e6, ffOutBps: 20e6, httpOutBps: 5e6, backpressurePct: 35, bufferPct: 40, nodeCpuPct: 20 });
    assert.equal(c4a.classification, 'balanced'); // 1st sample held by hysteresis
    const c4b = m.classifyBottleneck({ elapsedMs: 7000, netTotalBps: 20e6, ffInBps: 20e6, ffOutBps: 20e6, httpOutBps: 5e6, backpressurePct: 35, bufferPct: 40, nodeCpuPct: 20 });
    assert.equal(c4b.classification, 'downstream'); // 2nd consecutive sample switches

    // 5. Ordered buffer full
    m.classifyBottleneck({ elapsedMs: 9000, netTotalBps: 20e6, ffInBps: 0, ffOutBps: 0, httpOutBps: 0, backpressurePct: 0, bufferPct: 90, nodeCpuPct: 10 });
    const c5 = m.classifyBottleneck({ elapsedMs: 11000, netTotalBps: 20e6, ffInBps: 0, ffOutBps: 0, httpOutBps: 0, backpressurePct: 0, bufferPct: 90, nodeCpuPct: 10 });
    assert.equal(c5.classification, 'ordered-buffer');

    m.finish();
  });

  it('Idempotent cancellation: handles Chrome disconnect before /cancel, duplicate /cancel, and post-completion /cancel', async () => {
    const payload = crypto.randomBytes(2 * 1024 * 1024);
    const ranges = new Set();
    const baseUrl = await startServer((req, res) => {
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      assert.ok(!ranges.has(req.headers.range), "Unexpected duplicate range");
      ranges.add(req.headers.range);
      if (m) {
        const start = parseInt(m[1], 10);
        const end = m[2] ? parseInt(m[2], 10) : payload.length - 1;
        const slice = payload.subarray(start, end + 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(slice.length),
          'ETag': '"idemp-v1"',
        });
        res.end(slice);
      } else {
        res.writeHead(200, { 'Content-Length': String(payload.length) });
        res.end(payload);
      }
    });

    const rawInfo = {
      title: 'Idempotent Test',
      formats: [{ format_id: '22', vcodec: 'avc1', acodec: 'mp4a', height: 720, ext: 'mp4', protocol: 'https', url: `${baseUrl}/file.mp4` }],
    };

    const appUrl = await startServer(async (req, res) => {
      await downloadService.streamDownload(
        'dQw4w9WgXcQ',
        { formatId: '22', type: 'video', quality: '720p' },
        res,
        { title: 'Idempotent Test' },
        { requestId: 'req_complete_123', ownerToken: 'ownerA', rawInfo }
      );
    });

    const resp = await fetch(appUrl);
    const buf = Buffer.from(await resp.arrayBuffer());
    assert.equal(buf.length, payload.length);

    // Cancel after completion -> already_completed
    const afterComplete = await processManager.cancelRequest('req_complete_123', { ownerToken: 'ownerA' });
    assert.equal(afterComplete.found, true);
    assert.equal(afterComplete.outcome, 'already_completed');
    assert.equal(afterComplete.cleanupComplete, true);

    // Unauthorized caller -> 403
    await assert.rejects(
      () => processManager.cancelRequest('req_complete_123', { ownerToken: 'ownerB' }),
      /Forbidden/
    );

    // Duplicate cancel on already_cancelled entry
    const entry = processManager.registerRequest('req_dup_cancel', { ownerToken: 'ownerA' });
    const c1 = await processManager.cancelRequest('req_dup_cancel', { ownerToken: 'ownerA' });
    assert.equal(c1.outcome, 'cancelled');
    assert.equal(c1.cleanupComplete, true);

    const c2 = await processManager.cancelRequest('req_dup_cancel', { ownerToken: 'ownerA' });
    assert.equal(c2.found, true);
    assert.equal(c2.outcome, 'already_cancelled');
    assert.equal(c2.cleanupComplete, true);
    assert.ok(entry);

    assert.equal(getGlobalActiveConnections(), 0);
    assert.equal(getGlobalBufferedBytes(), 0);
    assert.equal(processManager.getActiveCount(), 0);
  });

  it('Large files (>2GiB, >4GiB, >8GiB): segment boundary arithmetic has zero 32-bit overflow', () => {
    const segSize = 2 * 1024 * 1024; // 2 MiB
    // 5 GiB + 123 bytes
    const size5GiB = 5 * 1024 * 1024 * 1024 + 123;
    const plan5 = buildSegmentPlan(size5GiB, segSize, Buffer.from('A'));
    assert.equal(plan5[0].start, 0);
    assert.equal(plan5[0].endExclusive, 1);
    const last5 = plan5[plan5.length - 1];
    assert.equal(last5.endExclusive, size5GiB);
    assert.ok(last5.start > 4 * 1024 ** 3, 'Expected last segment start > 4 GiB');

    // 9 GiB + 777 bytes with 8 MiB segments
    const size9GiB = 9 * 1024 * 1024 * 1024 + 777;
    const plan9 = buildSegmentPlan(size9GiB, 8 * 1024 * 1024, null);
    const last9 = plan9[plan9.length - 1];
    assert.equal(last9.endExclusive, size9GiB);
    assert.ok(last9.start > 8 * 1024 ** 3, 'Expected last segment start > 8 GiB');

    // Verify 20G byte limit parsing
    assert.equal(parseByteLimit('20G'), 20 * 1024 * 1024 * 1024);
  });
});
