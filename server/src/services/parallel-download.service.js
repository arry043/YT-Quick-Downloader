/**
 * YT Quick Download — Adaptive Parallel Segment Download Engine
 *
 * Acquires eligible HTTP Byte-Range media resources using adaptive parallel
 * connections, bounded ordered reassembly, segment-level retries (missing
 * bytes only), and full AbortSignal cancellation.
 */

const streamService = require('./stream.service');
const { probeRangeSupport } = require('./range-probe.service');
const { OrderedByteStream, getGlobalBufferedBytes, getMaxGlobalBufferBytes } = require('./ordered-buffer.service');
const {
  AdaptiveConcurrencyController,
  tryAcquireGlobalConnection,
  releaseGlobalConnection,
} = require('./adaptive-concurrency.service');
const logger = require('../utils/logger');

function isParallelEnabled() {
  return String(process.env.ENABLE_PARALLEL_DOWNLOADS || 'true').toLowerCase() !== 'false';
}

function getSegmentSizeBytes() {
  const kb = parseInt(process.env.INITIAL_SEGMENT_SIZE_KB, 10);
  const minKb = parseInt(process.env.MIN_SEGMENT_SIZE_KB, 10) || 512;
  const maxKb = parseInt(process.env.MAX_SEGMENT_SIZE_KB, 10) || 8192;
  const clampedKb = Number.isFinite(kb) && kb >= minKb && kb <= maxKb ? kb : 2048;
  return clampedKb * 1024;
}

function getMaxSegmentRetries() {
  const val = parseInt(process.env.MAX_SEGMENT_RETRIES, 10);
  return Number.isFinite(val) && val >= 0 && val <= 10 ? val : 3;
}

function getConnectTimeoutMs() {
  const val = parseInt(process.env.SEGMENT_CONNECT_TIMEOUT_MS, 10);
  return Number.isFinite(val) && val >= 1000 ? val : 10000;
}

function getIdleTimeoutMs() {
  const val = parseInt(process.env.SEGMENT_IDLE_TIMEOUT_MS, 10);
  return Number.isFinite(val) && val >= 1000 ? val : 20000;
}

function getRetryBaseDelayMs() {
  const val = parseInt(process.env.RETRY_BASE_DELAY_MS, 10);
  return Number.isFinite(val) && val >= 50 ? val : 500;
}

function parseRetryAfterSeconds(headerVal) {
  if (!headerVal) return 0;
  const num = Number(headerVal);
  if (Number.isFinite(num) && num >= 0) return Math.min(60, num);
  const dateMs = Date.parse(headerVal);
  if (Number.isFinite(dateMs)) {
    return Math.max(0, Math.min(60, Math.ceil((dateMs - Date.now()) / 1000)));
  }
  return 0;
}

function buildSegmentPlan(totalLength, segmentSize, firstByte = null) {
  const segments = [];
  let offset = 0;

  if (firstByte && firstByte.length === 1) {
    segments.push({
      index: 0,
      start: 0,
      endExclusive: 1,
      length: 1,
      preseeded: firstByte,
    });
    offset = 1;
  }

  let idx = segments.length;
  while (offset < totalLength) {
    const endExclusive = Math.min(totalLength, offset + segmentSize);
    segments.push({
      index: idx++,
      start: offset,
      endExclusive,
      length: endExclusive - offset,
      preseeded: null,
    });
    offset = endExclusive;
  }

  return segments;
}

/**
 * Attempt to create an adaptive parallel Readable stream for an upstream URL.
 * Returns null if parallel downloading is disabled, in 'standard' mode,
 * or if the upstream does not safely support byte ranges.
 */
async function createParallelMediaStream({
  url,
  headers = {},
  signal,
  performanceMode = 'auto',
  isAudio = false,
  maxBytes = Infinity,
  metrics = null,
} = {}) {
  if (!isParallelEnabled() || performanceMode === 'standard') {
    return null;
  }

  const probe = await probeRangeSupport(url, { headers, signal });
  if (!probe.supported) {
    logger.debug(`[parallel] Falling back to single stream: ${probe.reason}`);
    return null;
  }

  if (probe.totalLength > maxBytes) {
    const err = new Error(`File size (${probe.totalLength} bytes) exceeds maximum allowed limit.`);
    err.statusCode = 413;
    err.expose = true;
    throw err;
  }

  // For tiny resources (<= 1 MiB), a single stream is faster than parallel scheduling
  if (probe.totalLength <= 1024 * 1024) {
    return null;
  }

  const segmentSize = getSegmentSizeBytes();
  const segments = buildSegmentPlan(probe.totalLength, segmentSize, probe.firstByte);

  const concurrency = new AdaptiveConcurrencyController({ performanceMode, isAudio });
  const maxRetries = getMaxSegmentRetries();
  const connectTimeoutMs = getConnectTimeoutMs();
  const idleTimeoutMs = getIdleTimeoutMs();
  const baseDelayMs = getRetryBaseDelayMs();

  let nextSegmentIdx = 0;
  let activeWorkers = 0;
  let aborted = Boolean(signal?.aborted);
  const activeControllers = new Set();
  const pendingTimers = new Set();

  const orderedStream = new OrderedByteStream({
    totalSegments: segments.length,
    onDrain: () => scheduleMore(),
    onError: () => abortAll(),
    onEmit: (n) => {
      if (metrics) {
        metrics.addOrderedEmittedBytes(n, { isAudio });
      }
    },
  });

  if (segments[0]?.preseeded) {
    if (metrics) {
      metrics.addNetworkBytes(segments[0].preseeded.length, { isAudio, isRetry: false });
    }
    // addSegment can synchronously call onDrain. Never schedule the probe byte again.
    nextSegmentIdx = 1;
    orderedStream.addSegment(0, [segments[0].preseeded]);
  }

  function abortAll() {
    if (aborted) return;
    aborted = true;
    for (const ctrl of activeControllers) {
      try { ctrl.abort(); } catch { /* ignore */ }
    }
    activeControllers.clear();
    for (const t of pendingTimers) {
      clearTimeout(t);
    }
    pendingTimers.clear();
  }

  if (signal) {
    signal.addEventListener('abort', () => {
      abortAll();
      orderedStream.fail(new Error('Cancelled by client'));
    }, { once: true });
  }

  function sleepCancelable(ms) {
    return new Promise((resolve, reject) => {
      if (aborted) return reject(new Error('Cancelled'));
      const timer = setTimeout(() => {
        pendingTimers.delete(timer);
        if (aborted) reject(new Error('Cancelled'));
        else resolve();
      }, ms);
      pendingTimers.add(timer);
    });
  }

  async function fetchSegmentWithRetry(seg) {
    let receivedBytes = 0;
    const chunks = [];
    let attempt = 0;

    while (receivedBytes < seg.length) {
      if (aborted || orderedStream.destroyed) {
        throw new Error('Cancelled');
      }

      const rangeStart = seg.start + receivedBytes;
      const rangeEndInclusive = seg.endExclusive - 1;
      const segCtrl = new AbortController();
      activeControllers.add(segCtrl);

      const connectTimer = setTimeout(() => segCtrl.abort(new Error('Segment connect timeout')), connectTimeoutMs);
      let idleTimer = null;

      const resetIdle = () => {
        if (idleTimer) clearTimeout(idleTimer);
        idleTimer = setTimeout(() => segCtrl.abort(new Error('Segment idle timeout')), idleTimeoutMs);
      };

      try {
        const resp = await streamService.fetchUpstreamSafe(url, {
          headers: { ...headers, 'Accept-Encoding': 'identity' },
          range: `bytes=${rangeStart}-${rangeEndInclusive}`,
          signal: segCtrl.signal,
        });
        clearTimeout(connectTimer);

        if (resp.status === 429) {
          const retryAfterSec = parseRetryAfterSeconds(resp.headers.get('retry-after'));
          concurrency.recordRateLimit(retryAfterSec);
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error('HTTP 429 Too Many Requests'), { retriable: true, retryAfterMs: retryAfterSec * 1000 });
        }

        if (resp.status === 401 || resp.status === 403 || resp.status === 416) {
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error(`Non-retriable HTTP ${resp.status}`), { retriable: false });
        }

        if (resp.status !== 206) {
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error(`Expected HTTP 206 for segment, got ${resp.status}`), { retriable: resp.status >= 500 });
        }

        // Verify resource validator consistency
        const etag = resp.headers.get('etag');
        const lastMod = resp.headers.get('last-modified');
        if (probe.etag && etag && etag !== probe.etag) {
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error('Upstream resource ETag changed during download'), { retriable: false });
        }
        if (!probe.etag && probe.lastModified && lastMod && lastMod !== probe.lastModified) {
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error('Upstream resource Last-Modified changed during download'), { retriable: false });
        }

        const expectedCr = `bytes ${rangeStart}-${rangeEndInclusive}/${probe.totalLength}`;
        const actualCr = (resp.headers.get('content-range') || '').trim();
        if (!actualCr.toLowerCase().startsWith(`bytes ${rangeStart}-${rangeEndInclusive}/`)) {
          if (resp.body) resp.body.cancel().catch(() => {});
          throw Object.assign(new Error(`Content-Range mismatch: expected ${expectedCr}, got ${actualCr}`), { retriable: false });
        }

        if (!resp.body) {
          throw Object.assign(new Error('Empty response body'), { retriable: true });
        }

        const reader = resp.body.getReader();
        resetIdle();

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          resetIdle();
          if (aborted) {
            reader.cancel().catch(() => {});
            throw new Error('Cancelled');
          }

          const buf = Buffer.from(value);
          const remaining = seg.length - receivedBytes;
          const usable = buf.length > remaining ? buf.subarray(0, remaining) : buf;
          if (usable.length > 0) {
            chunks.push(usable);
            receivedBytes += usable.length;
            concurrency.recordBytes(usable.length);
            if (metrics) {
              metrics.addNetworkBytes(usable.length, { isAudio, isRetry: attempt > 0 });
            }
          }
          if (receivedBytes >= seg.length) {
            reader.cancel().catch(() => {});
            break;
          }
        }

        if (receivedBytes < seg.length) {
          throw Object.assign(
            new Error(`Incomplete segment: got ${receivedBytes}/${seg.length} bytes`),
            { retriable: true }
          );
        }
      } catch (err) {
        clearTimeout(connectTimer);
        if (idleTimer) clearTimeout(idleTimer);
        activeControllers.delete(segCtrl);

        if (aborted || orderedStream.destroyed) throw err;
        if (err.retriable === false || attempt >= maxRetries) {
          throw err;
        }

        attempt += 1;
        if (metrics) metrics.incrementRetry();
        concurrency.recordError();

        const jitter = Math.floor(Math.random() * 200);
        const backoff = err.retryAfterMs || (baseDelayMs * (2 ** (attempt - 1)) + jitter);
        await sleepCancelable(backoff);
        continue;
      } finally {
        clearTimeout(connectTimer);
        if (idleTimer) clearTimeout(idleTimer);
        activeControllers.delete(segCtrl);
      }
    }

    return chunks;
  }

  function scheduleMore() {
    if (aborted || orderedStream.finished || orderedStream.failed || orderedStream.destroyed) {
      return;
    }

    const target = concurrency.evaluate({
      bufferUtilizationPct: orderedStream.getUtilizationPct(),
      downstreamPaused: orderedStream.downstreamPaused,
    });

    while (activeWorkers < target && nextSegmentIdx < segments.length) {
      const seg = segments[nextSegmentIdx];
      if (!orderedStream.canScheduleSegment(seg.index, seg.length)) {
        break;
      }
      if (!tryAcquireGlobalConnection()) {
        break;
      }

      nextSegmentIdx += 1;
      activeWorkers += 1;
      orderedStream.reserveInFlight(seg.length);

      if (metrics) {
        metrics.setActiveConnections(activeWorkers);
        metrics.updateBufferState({
          orderedBytes: orderedStream.bufferedBytes,
          maxOrderedBytes: orderedStream.maxBufferBytes,
          globalBytes: getGlobalBufferedBytes(),
          maxGlobalBytes: getMaxGlobalBufferBytes(),
        });
      }

      fetchSegmentWithRetry(seg)
        .then((chunks) => {
          orderedStream.releaseInFlight(seg.length);
          orderedStream.addSegment(seg.index, chunks);
        })
        .catch((err) => {
          orderedStream.releaseInFlight(seg.length);
          if (!aborted) {
            abortAll();
            orderedStream.fail(err);
          }
        })
        .finally(() => {
          activeWorkers -= 1;
          releaseGlobalConnection();
          if (metrics) {
            metrics.setActiveConnections(activeWorkers);
            metrics.updateBufferState({
              orderedBytes: orderedStream.bufferedBytes,
              maxOrderedBytes: orderedStream.maxBufferBytes,
              globalBytes: getGlobalBufferedBytes(),
              maxGlobalBytes: getMaxGlobalBufferBytes(),
            });
          }
          scheduleMore();
        });
    }
  }

  // Kick off initial segment(s) immediately
  scheduleMore();

  return {
    stream: orderedStream,
    totalLength: probe.totalLength,
    probe,
  };
}

module.exports = {
  createParallelMediaStream,
  buildSegmentPlan,
  isParallelEnabled,
  getSegmentSizeBytes,
};
