/**
 * YT Quick Download — Global Resource Manager & Adaptive Concurrency Engine
 *
 * Enforces global connection limits across all active downloads and dynamically
 * adjusts per-download parallel connections using rolling throughput windows,
 * hysteresis, cooldowns, HTTP 429/error signals, and downstream backpressure.
 */

let globalActiveConnections = 0;

function getMaxGlobalConnections() {
  const val = parseInt(process.env.MAX_GLOBAL_MEDIA_CONNECTIONS, 10);
  return Number.isFinite(val) && val >= 1 && val <= 64 ? val : 12;
}

function getInitialParallelConnections() {
  const val = parseInt(process.env.INITIAL_PARALLEL_CONNECTIONS, 10);
  return Number.isFinite(val) && val >= 1 && val <= 16 ? val : 2;
}

function getMaxParallelConnections() {
  const val = parseInt(process.env.MAX_PARALLEL_CONNECTIONS, 10);
  return Number.isFinite(val) && val >= 1 && val <= 16 ? val : 8;
}

function isAdaptiveEnabled() {
  return String(process.env.ENABLE_ADAPTIVE_CONCURRENCY || 'true').toLowerCase() !== 'false';
}

function getGlobalActiveConnections() {
  return globalActiveConnections;
}

function tryAcquireGlobalConnection() {
  if (globalActiveConnections >= getMaxGlobalConnections()) {
    return false;
  }
  globalActiveConnections += 1;
  return true;
}

function releaseGlobalConnection() {
  globalActiveConnections = Math.max(0, globalActiveConnections - 1);
}

class AdaptiveConcurrencyController {
  constructor({ performanceMode = 'auto', isAudio = false } = {}) {
    this.mode = ['auto', 'standard', 'performance'].includes(performanceMode)
      ? performanceMode
      : 'auto';
    this.isAudio = isAudio;

    const maxCfg = getMaxParallelConnections();
    const initCfg = getInitialParallelConnections();

    if (this.mode === 'standard') {
      this.minConnections = 1;
      this.maxConnections = 1;
      this.targetConnections = 1;
      this.adaptive = false;
    } else if (this.isAudio) {
      // Keep audio lightweight so it never starves video or exhausts global slots
      this.minConnections = 1;
      this.maxConnections = Math.min(2, maxCfg);
      this.targetConnections = Math.min(2, initCfg);
      this.adaptive = isAdaptiveEnabled();
    } else if (this.mode === 'performance') {
      this.minConnections = 1;
      this.maxConnections = maxCfg;
      this.targetConnections = Math.min(maxCfg, Math.max(initCfg, Math.min(4, maxCfg)));
      this.adaptive = isAdaptiveEnabled();
    } else {
      // auto
      this.minConnections = 1;
      this.maxConnections = maxCfg;
      this.targetConnections = Math.min(maxCfg, initCfg);
      this.adaptive = isAdaptiveEnabled();
    }

    this.windowStartMs = Date.now();
    this.windowBytes = 0;
    this.prevWindowBps = 0;
    this.stagnantWindows = 0;
    this.lastAdjustmentMs = Date.now();
    this.cooldownMs = 1500;
    this.recentErrors = 0;
    this.rateLimitCooldownUntil = 0;
  }

  recordBytes(n) {
    this.windowBytes += n;
  }

  recordRateLimit(retryAfterSec = 0) {
    this.recentErrors += 1;
    const backoffMs = Math.max(3000, (Number(retryAfterSec) || 3) * 1000);
    this.rateLimitCooldownUntil = Date.now() + backoffMs;
    if (this.adaptive) {
      this.targetConnections = Math.max(this.minConnections, Math.floor(this.targetConnections / 2));
      this.lastAdjustmentMs = Date.now();
    }
  }

  recordError() {
    this.recentErrors += 1;
    if (this.adaptive && this.recentErrors >= 2) {
      this.targetConnections = Math.max(this.minConnections, this.targetConnections - 1);
      this.recentErrors = 0;
      this.lastAdjustmentMs = Date.now();
    }
  }

  evaluate({ bufferUtilizationPct = 0, downstreamPaused = false } = {}) {
    if (!this.adaptive) return this.targetConnections;

    const now = Date.now();
    const elapsedMs = now - this.windowStartMs;
    if (elapsedMs < 1000) return this.targetConnections;

    const currentBps = this.windowBytes / (elapsedMs / 1000);
    this.windowStartMs = now;
    this.windowBytes = 0;

    if (now < this.rateLimitCooldownUntil) {
      this.prevWindowBps = currentBps;
      return this.targetConnections;
    }

    if (now - this.lastAdjustmentMs < this.cooldownMs) {
      this.prevWindowBps = currentBps;
      return this.targetConnections;
    }

    // Scale down only if ordered buffer is genuinely backing up (> 75% full)
    if (bufferUtilizationPct > 75) {
      if (this.targetConnections > this.minConnections) {
        this.targetConnections -= 1;
        this.lastAdjustmentMs = now;
      }
      this.prevWindowBps = currentBps;
      return this.targetConnections;
    }

    // First observation window: probe upward (+1) if healthy and no backpressure
    if (this.prevWindowBps === 0 && currentBps > 0) {
      this.prevWindowBps = currentBps;
      if (
        bufferUtilizationPct < 65
        && this.recentErrors === 0
        && this.targetConnections < this.maxConnections
      ) {
        this.targetConnections = Math.min(this.maxConnections, this.targetConnections + 1);
        this.lastAdjustmentMs = now;
        this._probingUp = true;
      }
      return this.targetConnections;
    }

    // Scale up if throughput improved by >= 10% and buffer has headroom
    if (
      this.prevWindowBps > 0
      && currentBps >= this.prevWindowBps * 1.10
      && bufferUtilizationPct < 65
      && this.recentErrors === 0
      && this.targetConnections < this.maxConnections
    ) {
      const step = this.mode === 'performance' && this.targetConnections < 4 ? 2 : 1;
      this.targetConnections = Math.min(this.maxConnections, this.targetConnections + step);
      this.stagnantWindows = 0;
      this.lastAdjustmentMs = now;
      this._probingUp = true;
    } else if (this._probingUp && currentBps < this.prevWindowBps * 0.90) {
      // Last probe-up hurt throughput -> revert by 1
      this.targetConnections = Math.max(this.minConnections, this.targetConnections - 1);
      this._probingUp = false;
      this.lastAdjustmentMs = now;
    } else {
      this._probingUp = false;
      this.stagnantWindows = 0;
    }

    this.recentErrors = Math.max(0, this.recentErrors - 1);
    this.prevWindowBps = currentBps;
    return this.targetConnections;
  }

  getTargetConnections() {
    return this.targetConnections;
  }
}

module.exports = {
  AdaptiveConcurrencyController,
  tryAcquireGlobalConnection,
  releaseGlobalConnection,
  getGlobalActiveConnections,
  getMaxGlobalConnections,
  getInitialParallelConnections,
  getMaxParallelConnections,
};
