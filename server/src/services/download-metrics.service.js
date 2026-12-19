/**
 * YT Quick Download — Accurate Download Performance Instrumentation
 *
 * Enforces strict single-boundary byte accounting (never double-counting
 * network acquisition, ordered buffer emission, FFmpeg input, FFmpeg output,
 * or HTTP response writes) and evidence-based bottleneck classification.
 */

const logger = require('../utils/logger');

function isMetricsEnabled() {
  return String(process.env.ENABLE_DOWNLOAD_METRICS || '').toLowerCase() === 'true';
}

function getMetricsIntervalMs() {
  const parsed = parseInt(process.env.DOWNLOAD_METRICS_INTERVAL_MS, 10);
  return Number.isFinite(parsed) && parsed >= 250 ? parsed : 2000;
}

function isCompactLogFormat() {
  return String(process.env.DOWNLOAD_METRICS_FORMAT || '').toLowerCase() === 'compact';
}

class DownloadMetrics {
  constructor({ requestId, mode = 'auto', strategy = 'unknown', quality = '', codecs = '', protocol = 'https' } = {}) {
    this.requestId = requestId || 'unknown';
    this.mode = mode;
    this.strategy = strategy;
    this.quality = quality;
    this.codecs = codecs;
    this.protocol = protocol;

    this.startedAtNs = process.hrtime.bigint();
    this.lastSampleNs = this.startedAtNs;
    this.lastCpuUsage = process.cpuUsage();

    // Milestones (ms)
    this.formatResolutionMs = null;
    this.timeToUpstreamResponseMs = null;
    this.timeToFirstUpstreamByteMs = null;
    this.timeToFirstOutputByteMs = null;
    this.totalDurationMs = null;
    this.cleanupDurationMs = null;

    // Distinct pipeline byte counters (strictly separated boundaries)
    this.networkVideoBytesReceived = 0;
    this.networkAudioBytesReceived = 0;
    this.uniqueVideoBytesReceived = 0;
    this.uniqueAudioBytesReceived = 0;
    this.retryBytesReceived = 0;
    this.orderedVideoBytesEmitted = 0;
    this.orderedAudioBytesEmitted = 0;
    this.ffmpegVideoInputBytes = 0;
    this.ffmpegAudioInputBytes = 0;
    this.ffmpegOutputBytes = 0;
    this.httpResponseBytesWritten = 0;

    // Previous interval snapshots for delta rates
    this._prev = {
      netVideo: 0,
      netAudio: 0,
      orderedOut: 0,
      ffIn: 0,
      ffOut: 0,
      httpOut: 0,
    };

    // Resource & buffer state
    this.activeConnections = 0;
    this.peakConnections = 0;
    this.retryCount = 0;
    this.orderedBufferBytes = 0;
    this.maxOrderedBufferBytes = 32 * 1024 * 1024;
    this.peakOrderedBufferBytes = 0;
    this.globalBufferBytes = 0;
    this.maxGlobalBufferBytes = 96 * 1024 * 1024;
    this.backpressureNs = 0n;
    this.backpressureStartNs = null;
    this.peakMemoryMb = 0;
    this.peakThroughputBps = 0;
    this.intervalSamplesBps = [];

    // Bottleneck hysteresis
    this._lastClassification = {
      classification: 'initializing',
      confidence: 'low',
      reason: 'Warming up pipeline',
    };
    this._candidateClassification = null;
    this._candidateStreak = 0;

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

  // Network acquisition boundary (counts each byte read from socket once)
  addNetworkBytes(n, { isAudio = false, isRetry = false } = {}) {
    if (n <= 0) return;
    if (isAudio) {
      this.networkAudioBytesReceived += n;
      if (!isRetry) this.uniqueAudioBytesReceived += n;
    } else {
      this.networkVideoBytesReceived += n;
      if (!isRetry) this.uniqueVideoBytesReceived += n;
    }
    if (isRetry) this.retryBytesReceived += n;
  }

  // Ordered buffer emission boundary
  addOrderedEmittedBytes(n, { isAudio = false } = {}) {
    if (n <= 0) return;
    if (isAudio) this.orderedAudioBytesEmitted += n;
    else this.orderedVideoBytesEmitted += n;
  }

  // FFmpeg input boundary
  addFfmpegInputBytes(n, { isAudio = false } = {}) {
    if (n <= 0) return;
    if (isAudio) this.ffmpegAudioInputBytes += n;
    else this.ffmpegVideoInputBytes += n;
  }

  // FFmpeg stdout boundary (counted once)
  addFfmpegOutputBytes(n) {
    if (n > 0) this.ffmpegOutputBytes += n;
  }

  // HTTP response write boundary (counted once)
  addResponseBytes(n) {
    if (n > 0) this.httpResponseBytesWritten += n;
  }

  setActiveConnections(count) {
    this.activeConnections = count;
    if (count > this.peakConnections) this.peakConnections = count;
  }

  incrementRetry() {
    this.retryCount += 1;
  }

  updateBufferState({ orderedBytes = 0, maxOrderedBytes = 32 * 1024 * 1024, globalBytes = 0, maxGlobalBytes = 96 * 1024 * 1024 } = {}) {
    this.orderedBufferBytes = orderedBytes;
    this.maxOrderedBufferBytes = maxOrderedBytes;
    if (orderedBytes > this.peakOrderedBufferBytes) this.peakOrderedBufferBytes = orderedBytes;
    this.globalBufferBytes = globalBytes;
    this.maxGlobalBufferBytes = maxGlobalBytes;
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

  getNetworkTotalBytes() {
    return this.networkVideoBytesReceived + this.networkAudioBytesReceived;
  }

  getUniqueTotalBytes() {
    return this.uniqueVideoBytesReceived + this.uniqueAudioBytesReceived;
  }

  /**
   * Evidence-based bottleneck classification with startup warm-up and hysteresis.
   */
  setLocalStage(stage) {
    this.localStage = stage || null;
  }

  classifyBottleneck({
    elapsedMs,
    netTotalBps,
    ffInBps,
    ffOutBps,
    httpOutBps,
    backpressurePct,
    bufferPct,
    nodeCpuPct,
  }) {
    if (this.cleanupState) {
      return { classification: this.cleanupState, confidence: 'high', reason: 'Request cleanup in progress' };
    }
    if (elapsedMs < 1500) {
      return {
        classification: 'initializing',
        confidence: 'low',
        reason: 'Startup warm-up window',
      };
    }

    if (this.httpResponseBytesWritten < 65536 && this.getNetworkTotalBytes() < 65536) {
      return {
        classification: 'insufficient-data',
        confidence: 'low',
        reason: 'Fewer than 64 KiB transferred',
      };
    }

    if ([netTotalBps, ffInBps, ffOutBps, httpOutBps].every(rate => rate === 0)) {
      if (this.localStage === 'converting') {
        return {
          classification: 'ffmpeg-processing',
          confidence: 'high',
          reason: 'Local FFmpeg transcoding active on buffered media',
        };
      }
      if (this.localStage === 'finalizing' || this.localStage === 'validating') {
        return {
          classification: 'finalization',
          confidence: 'high',
          reason: `Local MP4 ${this.localStage} in progress`,
        };
      }
      return { classification: 'idle', confidence: 'high', reason: 'No media transferred this interval' };
    }

    let candidate;
    if (backpressurePct > 20) {
      candidate = {
        classification: 'downstream',
        confidence: backpressurePct > 40 ? 'high' : 'medium',
        reason: `HTTP response backpressure at ${backpressurePct.toFixed(1)}%`,
      };
    } else if (bufferPct > 85) {
      candidate = {
        classification: 'ordered-buffer',
        confidence: 'high',
        reason: `Ordered buffer at ${bufferPct.toFixed(0)}% waiting on head-of-line segment`,
      };
    } else if (
      this.strategy === 'mux-stream'
      && ffInBps > 0
      && ffOutBps > 0
      && ffOutBps < ffInBps * 0.55
      && nodeCpuPct > 75
    ) {
      candidate = {
        classification: 'ffmpeg-processing',
        confidence: 'medium',
        reason: `FFmpeg output (${(ffOutBps / 1048576).toFixed(1)} MiB/s) lagging input (${(ffInBps / 1048576).toFixed(1)} MiB/s)`,
      };
    } else if (
      this.strategy === 'mux-stream'
      && netTotalBps > 0
      && ffInBps > 0
      && netTotalBps < ffOutBps * 0.85
      && bufferPct < 15
    ) {
      candidate = {
        classification: 'ffmpeg-input-starvation',
        confidence: 'medium',
        reason: 'Ordered buffer empty while FFmpeg awaits upstream segments',
      };
    } else if (httpOutBps > 0 && netTotalBps > 0 && httpOutBps >= netTotalBps * 0.82 && backpressurePct < 5) {
      candidate = {
        classification: 'balanced',
        confidence: 'high',
        reason: 'Stable input and output with bounded buffers',
      };
    } else {
      candidate = {
        classification: 'upstream',
        confidence: 'medium',
        reason: 'Throughput governed by upstream delivery rate',
      };
    }

    // Hysteresis: require 2 consecutive matching intervals to switch away from balanced/upstream
    if (
      this._lastClassification.classification === 'initializing'
      || this._lastClassification.classification === 'insufficient-data'
      || candidate.classification === this._lastClassification.classification
    ) {
      this._lastClassification = candidate;
      this._candidateStreak = 0;
      return candidate;
    }

    if (this._candidateClassification === candidate.classification) {
      this._candidateStreak += 1;
    } else {
      this._candidateClassification = candidate.classification;
      this._candidateStreak = 1;
    }

    if (this._candidateStreak >= 2) {
      this._lastClassification = candidate;
      this._candidateStreak = 0;
    }

    return this._lastClassification;
  }

  sampleInterval() {
    const nowNs = process.hrtime.bigint();
    const dtSec = Math.max(0.001, Number(nowNs - this.lastSampleNs) / 1e9);
    this.lastSampleNs = nowNs;

    const netVideoBps = (this.networkVideoBytesReceived - this._prev.netVideo) / dtSec;
    const netAudioBps = (this.networkAudioBytesReceived - this._prev.netAudio) / dtSec;
    const netTotalBps = netVideoBps + netAudioBps;

    const orderedTotal = this.orderedVideoBytesEmitted + this.orderedAudioBytesEmitted;
    const orderedOutBps = (orderedTotal - this._prev.orderedOut) / dtSec;

    const ffInTotal = this.ffmpegVideoInputBytes + this.ffmpegAudioInputBytes;
    const ffInBps = (ffInTotal - this._prev.ffIn) / dtSec;
    const ffOutBps = (this.ffmpegOutputBytes - this._prev.ffOut) / dtSec;
    const httpOutBps = (this.httpResponseBytesWritten - this._prev.httpOut) / dtSec;

    this._prev = {
      netVideo: this.networkVideoBytesReceived,
      netAudio: this.networkAudioBytesReceived,
      orderedOut: orderedTotal,
      ffIn: ffInTotal,
      ffOut: this.ffmpegOutputBytes,
      httpOut: this.httpResponseBytesWritten,
    };

    if (httpOutBps > this.peakThroughputBps) this.peakThroughputBps = httpOutBps;
    if (httpOutBps > 0) this.intervalSamplesBps.push(httpOutBps);

    const cpuDelta = process.cpuUsage(this.lastCpuUsage);
    this.lastCpuUsage = process.cpuUsage();
    const nodeCpuPct = Math.min(100, ((cpuDelta.user + cpuDelta.system) / 1e6 / dtSec) * 100);

    const mem = process.memoryUsage();
    const rssMb = mem.rss / (1024 * 1024);
    if (rssMb > this.peakMemoryMb) this.peakMemoryMb = rssMb;

    const totalElapsedNs = Math.max(1, Number(nowNs - this.startedAtNs));
    const currentBpNs = Number(this.backpressureNs)
      + (this.backpressureStartNs !== null ? Number(nowNs - this.backpressureStartNs) : 0);
    const backpressurePct = Math.min(100, (currentBpNs / totalElapsedNs) * 100);

    const bufferPct = this.maxOrderedBufferBytes > 0
      ? Math.min(100, (this.orderedBufferBytes / this.maxOrderedBufferBytes) * 100)
      : 0;

    const diagnosis = this.classifyBottleneck({
      elapsedMs: this.elapsedMs(),
      netTotalBps,
      ffInBps,
      ffOutBps,
      httpOutBps,
      backpressurePct,
      bufferPct,
      nodeCpuPct,
    });

    return {
      netVideoMiBs: netVideoBps / 1048576,
      netAudioMiBs: netAudioBps / 1048576,
      netTotalMiBs: netTotalBps / 1048576,
      orderedOutMiBs: orderedOutBps / 1048576,
      ffInMiBs: ffInBps / 1048576,
      ffOutMiBs: ffOutBps / 1048576,
      httpOutMiBs: httpOutBps / 1048576,
      nodeCpuPct,
      rssMb,
      heapUsedMb: mem.heapUsed / 1048576,
      externalMb: mem.external / 1048576,
      orderedBufMb: this.orderedBufferBytes / 1048576,
      maxOrderedBufMb: this.maxOrderedBufferBytes / 1048576,
      globalBufMb: this.globalBufferBytes / 1048576,
      maxGlobalBufMb: this.maxGlobalBufferBytes / 1048576,
      backpressurePct,
      diagnosis,
    };
  }

  logSnapshot() {
    const s = this.sampleInterval();
    if (isCompactLogFormat()) {
      logger.info(
        `[PERFORMANCE] req=${this.requestId} strategy=${this.strategy} `
        + `net=${s.netTotalMiBs.toFixed(2)}MiB/s ffOut=${s.ffOutMiBs.toFixed(2)}MiB/s `
        + `http=${s.httpOutMiBs.toFixed(2)}MiB/s conns=${this.activeConnections} `
        + `buf=${s.orderedBufMb.toFixed(0)}/${s.maxOrderedBufMb.toFixed(0)}MiB `
        + `nodeCpu=${s.nodeCpuPct.toFixed(0)}% rss=${s.rssMb.toFixed(0)}MiB `
        + `bp=${s.backpressurePct.toFixed(1)}% bottleneck=${s.diagnosis.classification}(${s.diagnosis.confidence})`
      );
      return;
    }

    logger.info(
      `\n[PERFORMANCE]\n`
      + `Request: ${this.requestId} | Mode: ${this.mode} | Strategy: ${this.strategy} | Quality: ${this.quality || 'n/a'}\n`
      + `Network: Video=${s.netVideoMiBs.toFixed(2)} MiB/s | Audio=${s.netAudioMiBs.toFixed(2)} MiB/s | Total=${s.netTotalMiBs.toFixed(2)} MiB/s | Retries=${this.retryCount}\n`
      + `Pipeline: Ordered=${s.orderedOutMiBs.toFixed(2)} MiB/s | FFmpegIn=${s.ffInMiBs.toFixed(2)} MiB/s | FFmpegOut=${s.ffOutMiBs.toFixed(2)} MiB/s | HTTP=${s.httpOutMiBs.toFixed(2)} MiB/s\n`
      + `Resources: Conns=${this.activeConnections} | OrderedBuf=${s.orderedBufMb.toFixed(1)}/${s.maxOrderedBufMb.toFixed(0)} MiB | GlobalBuf=${s.globalBufMb.toFixed(1)}/${s.maxGlobalBufMb.toFixed(0)} MiB | RSS=${s.rssMb.toFixed(0)} MiB | NodeCPU=${s.nodeCpuPct.toFixed(0)}% | Backpressure=${s.backpressurePct.toFixed(1)}%\n`
      + `Diagnosis: Bottleneck=${s.diagnosis.classification} | Confidence=${s.diagnosis.confidence} | Reason="${s.diagnosis.reason}"`
    );
  }

  beginCleanup(cancelled) {
    this.cleanupState = cancelled ? 'cancelling' : 'cleanup';
  }

  finish({ cancelled = false, cleanupDurationMs = null } = {}) {
    if (this._timer) {
      clearInterval(this._timer);
      this._timer = null;
    }
    this.endBackpressure();

    const totalMs = this.elapsedMs();
    this.totalDurationMs = totalMs;
    this.cleanupDurationMs = cleanupDurationMs;

    const rssMb = process.memoryUsage().rss / 1048576;
    if (rssMb > this.peakMemoryMb) this.peakMemoryMb = rssMb;

    const totalSec = Math.max(0.001, totalMs / 1000);
    const avgThroughputBps = this.httpResponseBytesWritten / totalSec;

    let medianThroughputBps = avgThroughputBps;
    if (this.intervalSamplesBps.length > 0) {
      const sorted = [...this.intervalSamplesBps].sort((a, b) => a - b);
      medianThroughputBps = sorted[Math.floor(sorted.length / 2)];
    }

    const summary = {
      requestId: this.requestId,
      quality: this.quality,
      strategy: this.strategy,
      terminalState: cancelled ? 'cancelled' : 'completed',
      totalDurationMs: Math.round(totalMs),
      timeToFirstOutputByteMs: this.timeToFirstOutputByteMs !== null ? Math.round(this.timeToFirstOutputByteMs) : null,
      networkTotalBytes: this.getNetworkTotalBytes(),
      uniqueMediaBytes: this.getUniqueTotalBytes(),
      retryBytes: this.retryBytesReceived,
      httpResponseBytesWritten: this.httpResponseBytesWritten,
      avgOutputMiBs: Number((avgThroughputBps / 1048576).toFixed(2)),
      peakOutputMiBs: Number((this.peakThroughputBps / 1048576).toFixed(2)),
      medianOutputMiBs: Number((medianThroughputBps / 1048576).toFixed(2)),
      peakConnections: this.peakConnections,
      peakOrderedBufferMiB: Number((this.peakOrderedBufferBytes / 1048576).toFixed(2)),
      peakNodeRssMiB: Number(this.peakMemoryMb.toFixed(1)),
      retryCount: this.retryCount,
      cleanupDurationMs: cleanupDurationMs !== null ? Math.round(cleanupDurationMs) : null,
    };

    if (isMetricsEnabled()) {
      const tag = cancelled ? '[DOWNLOAD_CANCELLED]' : '[DOWNLOAD_COMPLETE]';
      logger.info(
        `${tag} req=${summary.requestId} strategy=${summary.strategy} quality=${summary.quality || 'n/a'} `
        + `duration=${summary.totalDurationMs}ms ttfb=${summary.timeToFirstOutputByteMs ?? 'n/a'}ms `
        + `netBytes=${summary.networkTotalBytes} uniqueBytes=${summary.uniqueMediaBytes} retryBytes=${summary.retryBytes} `
        + `httpBytes=${summary.httpResponseBytesWritten} avg=${summary.avgOutputMiBs}MiB/s `
        + `peak=${summary.peakOutputMiBs}MiB/s median=${summary.medianOutputMiBs}MiB/s `
        + `peakConns=${summary.peakConnections} peakBuf=${summary.peakOrderedBufferMiB}MiB `
        + `peakRss=${summary.peakNodeRssMiB}MiB retries=${summary.retryCount}`
      );
    }

    return summary;
  }
}

module.exports = { DownloadMetrics, isMetricsEnabled };
