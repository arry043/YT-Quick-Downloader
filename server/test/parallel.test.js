const { describe, it, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const crypto = require('node:crypto');

process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

const { probeRangeSupport } = require('../src/services/range-probe.service');
const { OrderedByteStream, getGlobalBufferedBytes } = require('../src/services/ordered-buffer.service');
const {
  AdaptiveConcurrencyController,
  getGlobalActiveConnections,
  tryAcquireGlobalConnection,
  releaseGlobalConnection,
} = require('../src/services/adaptive-concurrency.service');
const { createParallelMediaStream } = require('../src/services/parallel-download.service');

function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function collectStream(stream) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    stream.on('data', (c) => chunks.push(c));
    stream.on('end', () => resolve(Buffer.concat(chunks)));
    stream.on('error', reject);
  });
}

describe('Adaptive Parallel Download Engine', () => {
  const servers = [];

  afterEach(() => {
    while (servers.length > 0) {
      const s = servers.pop();
      s.closeAllConnections?.();
      s.close();
    }
    delete process.env.INITIAL_SEGMENT_SIZE_KB;
    delete process.env.MAX_ORDERED_BUFFER_MB;
    delete process.env.MAX_GLOBAL_MEDIA_CONNECTIONS;
    delete process.env.RETRY_BASE_DELAY_MS;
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

  it('OrderedByteStream reassembles out-of-order segments byte-perfectly and releases memory', async () => {
    const s0 = Buffer.from('AAAA');
    const s1 = Buffer.from('BBBBBB');
    const s2 = Buffer.from('CC');
    const ordered = new OrderedByteStream({ totalSegments: 3 });

    ordered.addSegment(2, [s2]);
    ordered.addSegment(0, [s0]);
    ordered.addSegment(1, [s1]);

    const result = await collectStream(ordered);
    assert.equal(result.toString(), 'AAAABBBBBBCC');
    assert.equal(getGlobalBufferedBytes(), 0);
  });

  it('OrderedByteStream enforces bounded buffer when head-of-line segment is slow', () => {
    const ordered = new OrderedByteStream({ totalSegments: 10, maxBufferBytes: 1024 });
    // Segment 0 is always allowed even if full
    assert.equal(ordered.canScheduleSegment(0, 512), true);
    ordered.addSegment(1, [Buffer.alloc(600)]);
    // Segment 2 (600 bytes) would exceed 1024 -> blocked
    assert.equal(ordered.canScheduleSegment(2, 600), false);
    // Segment 0 (head-of-line) is still allowed to prevent deadlock
    assert.equal(ordered.canScheduleSegment(0, 600), true);
    ordered.destroy();
  });

  it('probeRangeSupport validates 206, Content-Range, Content-Encoding, and rejects HTTP 200', async () => {
    const url200 = await startServer((req, res) => {
      res.writeHead(200, { 'Content-Length': '100' });
      res.end(Buffer.alloc(100));
    });
    const probe200 = await probeRangeSupport(`${url200}/file`);
    assert.equal(probe200.supported, false);

    const urlGzip = await startServer((req, res) => {
      res.writeHead(206, {
        'Content-Range': 'bytes 0-0/100',
        'Content-Encoding': 'gzip',
        'Content-Length': '1',
      });
      res.end('a');
    });
    const probeGzip = await probeRangeSupport(`${urlGzip}/file`);
    assert.equal(probeGzip.supported, false);

    const urlOk = await startServer((req, res) => {
      res.writeHead(206, {
        'Content-Range': 'bytes 0-0/2048',
        'Content-Length': '1',
        'ETag': '"v1"',
      });
      res.end('X');
    });
    const probeOk = await probeRangeSupport(`${urlOk}/file`);
    assert.equal(probeOk.supported, true);
    assert.equal(probeOk.totalLength, 2048);
    assert.equal(probeOk.etag, '"v1"');
    assert.equal(probeOk.firstByte.toString(), 'X');
  });

  it('Parallel downloader achieves exact SHA-256 match with out-of-order segments and partial last segment', async () => {
    // 3.3 MiB source payload (not a multiple of 512 KiB segment size)
    const source = crypto.randomBytes(3 * 1024 * 1024 + 300 * 1024 + 17);
    const expectedHash = sha256(source);
    process.env.INITIAL_SEGMENT_SIZE_KB = '512';

    const baseUrl = await startServer((req, res) => {
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      assert.ok(m, 'Expected Range header');
      const start = parseInt(m[1], 10);
      const end = m[2] ? parseInt(m[2], 10) : source.length - 1;
      const slice = source.subarray(start, end + 1);

      // Delay earlier segments more than later segments to force out-of-order arrival
      const delay = start > 0 && start < 1024 * 1024 ? 40 : 5;
      setTimeout(() => {
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${source.length}`,
          'Content-Length': String(slice.length),
          'ETag': '"sha-test-v1"',
        });
        res.end(slice);
      }, delay);
    });

    const parallel = await createParallelMediaStream({
      url: `${baseUrl}/media.mp4`,
      performanceMode: 'performance',
    });
    assert.ok(parallel);
    assert.equal(parallel.totalLength, source.length);

    const output = await collectStream(parallel.stream);
    assert.equal(output.length, source.length);
    assert.equal(sha256(output), expectedHash);
    assert.equal(getGlobalActiveConnections(), 0);
    assert.equal(getGlobalBufferedBytes(), 0);
  });

  it('Retries truncated segments (missing bytes only) and handles HTTP 429 Retry-After', async () => {
    const source = crypto.randomBytes(1500 * 1024);
    const expectedHash = sha256(source);
    process.env.INITIAL_SEGMENT_SIZE_KB = '512';
    process.env.RETRY_BASE_DELAY_MS = '50';

    let seg1Requests = 0;
    const baseUrl = await startServer((req, res) => {
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(m[1], 10);
      const end = parseInt(m[2], 10);
      const slice = source.subarray(start, end + 1);

      if (start === 1) {
        seg1Requests += 1;
        if (seg1Requests === 1) {
          // Return HTTP 429 once
          res.writeHead(429, { 'Retry-After': '0' });
          res.end('Too Many Requests');
          return;
        }
        if (seg1Requests === 2) {
          // Truncate halfway to test missing-byte-only retry
          const half = Math.floor(slice.length / 2);
          res.writeHead(206, {
            'Content-Range': `bytes ${start}-${end}/${source.length}`,
            'Content-Length': String(slice.length),
            'ETag': '"retry-v1"',
          });
          res.write(slice.subarray(0, half));
          res.destroy();
          return;
        }
      }

      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${source.length}`,
        'Content-Length': String(slice.length),
        'ETag': '"retry-v1"',
      });
      res.end(slice);
    });

    const parallel = await createParallelMediaStream({
      url: `${baseUrl}/retry.mp4`,
      performanceMode: 'auto',
    });
    const output = await collectStream(parallel.stream);
    assert.equal(sha256(output), expectedHash);
    assert.ok(seg1Requests >= 3, 'Expected 429 retry + partial-byte retry');
  });

  it('Fails safely if resource ETag changes mid-download', async () => {
    const source = crypto.randomBytes(1500 * 1024);
    process.env.INITIAL_SEGMENT_SIZE_KB = '512';

    const baseUrl = await startServer((req, res) => {
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(m[1], 10);
      const end = parseInt(m[2], 10);
      const slice = source.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${source.length}`,
        'Content-Length': String(slice.length),
        'ETag': start === 0 ? '"etag-1"' : '"etag-changed"',
      });
      res.end(slice);
    });

    const parallel = await createParallelMediaStream({
      url: `${baseUrl}/changing.mp4`,
      performanceMode: 'auto',
    });
    await assert.rejects(() => collectStream(parallel.stream), /ETag changed/);
    assert.equal(getGlobalActiveConnections(), 0);
  });

  it('AdaptiveConcurrencyController scales up on improving throughput and down on 429 / backpressure', async () => {
    const ctrl = new AdaptiveConcurrencyController({ performanceMode: 'auto' });
    ctrl.cooldownMs = 0;
    assert.equal(ctrl.getTargetConnections(), 2);

    // Window 1 baseline
    ctrl.windowStartMs = Date.now() - 1100;
    ctrl.recordBytes(2 * 1024 * 1024);
    ctrl.evaluate({ bufferUtilizationPct: 10, downstreamPaused: false });

    // Window 2: +50% improvement -> scale up
    ctrl.windowStartMs = Date.now() - 1100;
    ctrl.recordBytes(3 * 1024 * 1024);
    ctrl.evaluate({ bufferUtilizationPct: 20, downstreamPaused: false });
    const peak = ctrl.getTargetConnections();
    assert.ok(peak > 2);

    // Downstream backpressure / buffer > 75% -> scale down
    ctrl.windowStartMs = Date.now() - 1100;
    ctrl.evaluate({ bufferUtilizationPct: 90, downstreamPaused: true });
    assert.equal(ctrl.getTargetConnections(), peak - 1);

    // HTTP 429 -> halves concurrency
    ctrl.recordRateLimit(1);
    assert.equal(ctrl.getTargetConnections(), 1);
  });

  it('Global connection limit is enforced and cancellation releases all permits immediately', async () => {
    process.env.MAX_GLOBAL_MEDIA_CONNECTIONS = '2';
    assert.equal(tryAcquireGlobalConnection(), true);
    assert.equal(tryAcquireGlobalConnection(), true);
    assert.equal(tryAcquireGlobalConnection(), false);
    releaseGlobalConnection();
    releaseGlobalConnection();
    assert.equal(getGlobalActiveConnections(), 0);

    // Mid-download cancellation test
    const source = crypto.randomBytes(2 * 1024 * 1024);
    process.env.INITIAL_SEGMENT_SIZE_KB = '512';
    const ac = new AbortController();

    const baseUrl = await startServer((req, res) => {
      const m = (req.headers.range || '').match(/bytes=(\d+)-(\d*)/);
      const start = parseInt(m[1], 10);
      const end = parseInt(m[2], 10);
      const slice = source.subarray(start, end + 1);
      res.writeHead(206, {
        'Content-Range': `bytes ${start}-${end}/${source.length}`,
        'Content-Length': String(slice.length),
      });
      if (start === 0) {
        res.end(slice);
      } else {
        setTimeout(() => {
          if (!res.destroyed) res.end(slice);
        }, 500);
      }
    });

    const parallel = await createParallelMediaStream({
      url: `${baseUrl}/cancel.mp4`,
      signal: ac.signal,
      performanceMode: 'auto',
    });

    setTimeout(() => ac.abort(), 30);
    await assert.rejects(() => collectStream(parallel.stream), /Cancelled/);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(getGlobalActiveConnections(), 0);
    assert.equal(getGlobalBufferedBytes(), 0);
  });
});
