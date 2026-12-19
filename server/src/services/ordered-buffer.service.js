/**
 * YT Quick Download — Bounded Ordered Stream Reassembly Buffer
 *
 * Reassembles out-of-order segment buffers into a strict sequential Node.js
 * Readable stream while enforcing per-download and global memory budgets
 * and propagating downstream backpressure.
 */

const { Readable } = require('stream');

let globalBufferedBytes = 0;

function getMaxOrderedBufferBytes() {
  const mb = parseInt(process.env.MAX_ORDERED_BUFFER_MB, 10);
  const clampedMb = Number.isFinite(mb) && mb >= 2 && mb <= 256 ? mb : 32;
  return clampedMb * 1024 * 1024;
}

function getMaxGlobalBufferBytes() {
  const mb = parseInt(process.env.MAX_GLOBAL_MEDIA_BUFFER_MB, 10);
  const clampedMb = Number.isFinite(mb) && mb >= 4 && mb <= 1024 ? mb : 96;
  return clampedMb * 1024 * 1024;
}

function getGlobalBufferedBytes() {
  return globalBufferedBytes;
}

class OrderedByteStream extends Readable {
  constructor({ totalSegments, maxBufferBytes, onDrain, onError, onEmit } = {}) {
    super({ highWaterMark: 256 * 1024 });
    this.totalSegments = totalSegments;
    this.maxBufferBytes = maxBufferBytes || getMaxOrderedBufferBytes();
    this.onDrain = onDrain || null;
    this.onError = onError || null;
    this.onEmit = onEmit || null;

    this.nextExpectedIndex = 0;
    this.segments = new Map(); // index -> Buffer[]
    this.bufferedBytes = 0;
    this.inFlightReservedBytes = 0;
    this.downstreamPaused = false;
    this.finished = false;
    this.failed = false;
  }

  getUtilizationPct() {
    return Math.min(100, ((this.bufferedBytes + this.inFlightReservedBytes) / this.maxBufferBytes) * 100);
  }

  /**
   * Check whether the scheduler can start another segment without exceeding
   * per-download or global memory budgets. Always allows nextExpectedIndex
   * so head-of-line segments never deadlock.
   */
  canScheduleSegment(segmentIndex, segmentBytes) {
    if (this.finished || this.failed || this.destroyed) return false;
    if (segmentIndex === this.nextExpectedIndex) return true;

    const perStreamTotal = this.bufferedBytes + this.inFlightReservedBytes + segmentBytes;
    if (perStreamTotal > this.maxBufferBytes) return false;

    const globalTotal = globalBufferedBytes + segmentBytes;
    if (globalTotal > getMaxGlobalBufferBytes()) return false;

    return true;
  }

  reserveInFlight(bytes) {
    this.inFlightReservedBytes += bytes;
  }

  releaseInFlight(bytes) {
    this.inFlightReservedBytes = Math.max(0, this.inFlightReservedBytes - bytes);
  }

  /**
   * Supply a completed segment's chunks (array of Buffers or single Buffer).
   */
  addSegment(index, chunks) {
    if (this.finished || this.failed || this.destroyed) return;
    if (index < this.nextExpectedIndex || this.segments.has(index)) return;

    const list = Array.isArray(chunks) ? chunks : [chunks];
    let bytes = 0;
    for (const c of list) bytes += c.length;

    this.segments.set(index, list);
    this.bufferedBytes += bytes;
    globalBufferedBytes += bytes;

    this._flushContiguous();
  }

  _flushContiguous() {
    if (this.downstreamPaused || this.finished || this.failed || this.destroyed) return;

    while (this.segments.has(this.nextExpectedIndex)) {
      const chunks = this.segments.get(this.nextExpectedIndex);
      this.segments.delete(this.nextExpectedIndex);
      this.nextExpectedIndex += 1;

      for (const chunk of chunks) {
        if (chunk.length === 0) continue;
        this.bufferedBytes = Math.max(0, this.bufferedBytes - chunk.length);
        globalBufferedBytes = Math.max(0, globalBufferedBytes - chunk.length);
        if (this.onEmit) this.onEmit(chunk.length);

        const ok = this.push(chunk);
        if (!ok) {
          this.downstreamPaused = true;
          // If more chunks remain in this segment, put them back?
          // Better: push remaining chunks of this already-dequeued segment cleanly
          // or only track per-chunk. Since segments are <= 8 MiB and push() buffers
          // internally, we just stop pulling the *next* segment until _read().
        }
      }

      if (this.downstreamPaused) break;
    }

    if (this.nextExpectedIndex >= this.totalSegments && !this.finished) {
      this.finished = true;
      this.push(null);
    }

    if (this.onDrain && !this.downstreamPaused) {
      this.onDrain();
    }
  }

  _read() {
    if (this.downstreamPaused) {
      this.downstreamPaused = false;
    }
    this._flushContiguous();
    if (this.onDrain && !this.downstreamPaused) {
      this.onDrain();
    }
  }

  fail(err) {
    if (this.failed || this.finished) return;
    this.failed = true;
    this._releaseAllBuffers();
    this.destroy(err);
  }

  _releaseAllBuffers() {
    if (this.bufferedBytes > 0) {
      globalBufferedBytes = Math.max(0, globalBufferedBytes - this.bufferedBytes);
      this.bufferedBytes = 0;
    }
    this.inFlightReservedBytes = 0;
    this.segments.clear();
  }

  _destroy(err, callback) {
    this._releaseAllBuffers();
    if (err && this.onError) this.onError(err);
    callback(err);
  }
}

module.exports = {
  OrderedByteStream,
  getMaxOrderedBufferBytes,
  getMaxGlobalBufferBytes,
  getGlobalBufferedBytes,
};
