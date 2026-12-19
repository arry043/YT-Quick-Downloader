/**
 * YT Quick Download — Lightweight Download Performance Instrumentation
 *
 * Tracks per-download throughput, latency milestones, buffer utilization,
 * backpressure, CPU/memory, and detected bottleneck without per-chunk logging
 * or ever logging sensitive URLs, tickets, or credentials.
 */

const logger = require('../utils/logger');

function isMetricsEnabled() {
  return String(process.env.ENABLE_DOWNLOAD_METRICS || '').toLowerCase() === 'true';
}

function getMetricsIntervalMs() {
  const parsed = parseInt(process.env.DOWNLOAD_METRICS_INTERVAL_MS, 10);
  return Number.isFinite(parsed) && parsed >= 250 ? parsed : 2000;
}

class DownloadMetrics {
  constructor({ requestId, strategy = 'unknown', quality = '', codecs = '', protocol = 'https' } = {}) {
    this.requestId = requestId || 'unknown';
    this.strategy = strategy;
    this.quality = quality;
    this.codecs = codecs;
    this.protocol = protocol;

    this.startedAtNs = process.hrtime.bigint();
    this.lastSampleNs = this.startedAtNs;
    this.lastCpuUsage = process.cpuUsage();

    this.formatResolutionMs = null;
    this.timeToUpstreamResponseMs = null;
    this.timeToFirstUpstreamByteMs = null;
    this.timeToFirstOutputByteMs = null;
    this.totalDurationMs = null;
    this.cancellationDurationMs = null;

    this.videoBytesReceived = 0;
    this.audioBytesReceived = 0;
    this.ffmpegOutputBytes = 0;
    this.responseBytesWritten = 0;

    this.prevVideoBytes = 0;
    this.prevAudioBytes = 0;
    this.prevFfmpegBytes = 0;
    this.prevResponseBytes = 0;

    this.activeConnections = 0;
    this.peakConnections = 0;
    this.retryCount = 0;
    this.bufferUtilizationPct = 0;
    this.backpressureNs = 0n;
    this.backpressureStartNs = null;
    this.peakMemoryMb = 0;
    this.peakThroughputBps = 0;

    this._timer = null;
    if (isMetricsEnabled()) {
      const intervalMs = getMetricsIntervalMs();
      this._timer = setInterval(() => this.logSnapshot(), intervalMs);
      if (this._timer.unref) this._timer.unref();
    }
  }

  elapsedMs() {
    return Number(process.hrtime.bigint() - this.startedAtNs) / 1e6;
  }

  markFormatResolved() {
    if (this.formatResolutionMs === null) this.formatResolutionMs = this.elapsedMs();
  }

  markUpstreamResponse() {
    if (this.timeToUpstreamResponseMs === null) this.timeToUpstreamResponseMs = this.elapsedMs();
  }

  markFirstUpstreamByte() {
    if (this.timeToFirstUpstreamByteMs === null) this.timeToFirstUpstreamByteMs = this.elapsedMs();
  }

  markFirstOutputByte() {
    if (this.timeToFirstOutputByteMs === null) this.timeToFirstOutputByteMs = this.elapsedMs();
  }

  addVideoBytes(n) {
    this.videoBytesReceived += n;
  }

  addAudioBytes(n) {
    this.audioBytesReceived += n;
  }

  addFfmpegOutputBytes(n) {
    this.ffmpegOutputBytes += n;
  }

  addResponseBytes(n) {
    this.responseBytesWritten += n;
  }

  setActiveConnections(count) {
    this.activeConnections = count;
    if (count > this.peakConnections) this.peakConnections = count;
  }

  incrementRetry() {
    this.retryCount += 1;
  }

  setBufferUtilization(pct) {
    this.bufferUtilizationPct = Math.min(100, Math.max(0, pct));
  }

  beginBackpressure() {
    if (this.backpressureStartNs === null) {
      this.backpressureStartNs = process.hrtime.bigint();
    }
  }

  endBackpressure() {
    if (this.backpressureStartNs !== null) {
      this.backpressureNs += process.hrtime.bigint() - this.backpressureStartNs;
      this.backpressureStartNs = null;
    }
  }

  detectBottleneck({ combinedInputBps, ffmpegOutBps, httpOutBps, backpressurePct }) {
    if (backpressurePct > 25) return 'downstream';
    if (this.strategy === 'mux-stream' && combinedInputBps > 0 && ffmpegOutBps > 0 && ffmpegOutBps < combinedInputBps * 0.6) {
      return 'ffmpeg';
    }
    if (combinedInputBps > 0 && httpOutBps >= combinedInputBps * 0.85) return 'upstream';
    return 'balanced';
  }

  sampleInterval() {
    const nowNs = process.hrtime.bigint();
    const dtSec = Math.max(0.001, Number(nowNs - this.lastSampleNs) / 1e9);
    this.lastSampleNs = nowNs;

    const vBps = (this.videoBytesReceived - this.prevVideoBytes) / dtSec;
    const aBps = (this.audioBytesReceived - this.prevAudioBytes) / dtSec;
    const ffBps = (this.ffmpegOutputBytes - this.prevFfmpegBytes) / dtSec;
    const httpBps = (this.responseBytesWritten - this.prevResponseBytes) / dtSec;

    this.prevVideoBytes = this.videoBytesReceived;
    this.prevAudioBytes = this.audioBytesReceived;
    this.prevFfmpegBytes = this.ffmpegOutputBytes;
    this.prevResponseBytes = this.responseBytesWritten;

    const combinedInputBps = vBps + aBps;
    if (httpBps > this.peakThroughputBps) this.peakThroughputBps = httpBps;

    const cpuDelta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    const cpuPct = Math.min(100, ((cpuDelta.user + cpuDelta.system) / 1e6 / dtSec) * 100);

    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    if (rssMb > this.peakMemoryMb) this.peakMemoryMb = rssMb;

    const totalElapsedNs = Math.max(1, Number(nowNs - this.startedAtNs));
    const currentBpNs = Number(this.backpressureNs)
      + (this.backpressureStartNs !== null ? Number(nowNs - this.backpressureStartNs) : 0);
    const backpressurePct = Math.min(100, (currentBpNs / totalElapsedNs) * 100);

    return {
      vMbps: vBps / (1024 * 1024),
      aMbps: aBps / (1024 * 1024),
      combinedMbps: combinedInputBps / (1024 * 1024),
      ffMbps: ffBps / (1024 * 1024),
      httpMbps: httpBps / (1024 * 1024),
      cpuPct,
      rssMb,
      backpressurePct,
      bottleneck: this.detectBottleneck({
        combinedInputBps,
        ffmpegOutBps: ffBps,
        httpOutBps: httpBps,
        backpressurePct,
      }),
    };
  }

  logSnapshot() {
    const s = this.sampleInterval();
    logger.info(
      `[PERFORMANCE] req=${this.requestId} strategy=${this.strategy} `
      + `video=${s.vMbps.toFixed(2)}MB/s audio=${s.aMbps.toFixed(2)}MB/s `
      + `combined=${s.combinedMbps.toFixed(2)}MB/s ffmpeg=${s.ffMbps.toFixed(2)}MB/s `
      + `http=${s.httpMbps.toFixed(2)}MB/s conns=${this.activeConnections} `
      + `buf=${this.bufferUtilizationPct.toFixed(0)}% cpu=${s.cpuPct.toFixed(0)}% `
      + `mem=${s.rssMb.toFixed(0)}MB bp=${s.backpressurePct.toFixed(1)}% `
      + `bottleneck=${s.bottleneck}`
    );
  }

  finish({ cancelled = false } = {}) {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.endBackpressure();
    const totalMs = this.elapsedMs();
    this.totalDurationMs = totalMs;
    if (cancelled) {
      this.cancellationDurationMs = totalMs;
    }
    const rssMb = process.memoryUsage().rss / (1024 * 1024);
    if (rssMb > this.peakMemoryMb) this.peakMemoryMb = rssMb;

    const totalSec = Math.max(0.001, totalMs / 1000);
    const avgThroughputBps = this.responseBytesWritten / totalSec;

    return {
      requestId: this.requestId,
      strategy: this.strategy,
      totalDurationMs: Math.round(totalMs),
      timeToFirstOutputByteMs: this.timeToFirstOutputByteMs !== null ? Math.round(this.timeToFirstOutputByteMs) : null,
      responseBytesWritten: this.responseBytesWritten,
      avgThroughputMBs: avgThroughputBps / (1024 * 1024),
      peakThroughputMBs: this.peakThroughputBps / (1024 * 1024),
      peakMemoryMb: this.peakMemoryMb,
      peakConnections: this.peakConnections,
      retryCount: this.retryCount,
    };
  }
}

module.exports = { DownloadMetrics, isMetricsEnabled };
