/**
 * YT Quick Download — Intelligent Processing Decision & ETA Engine (Phase 6)
 *
 * Calculates approximate completion times for eligible processing routes
 * (direct, lossless remux, audio-only transcode, live hardware transcode,
 * independent producer-consumer buffered transcode) and selects the fastest
 * compatible route without sacrificing requested resolution, FPS, or quality.
 */

const os = require('os');

function isHybridEnabled() {
  return String(process.env.ENABLE_HYBRID_PROCESSING || 'true').toLowerCase() !== 'false';
}

function isIndependentBufferingEnabled() {
  return String(process.env.ENABLE_INDEPENDENT_BUFFERING || 'true').toLowerCase() !== 'false';
}

/**
 * Estimate completion time (in seconds) for each eligible route.
 * All estimates are explicitly approximate.
 */
function estimateCompletionTimes({
  durationSec = 0,
  sourceSizeBytes = 0,
  estimatedOutputBytes = 0,
  networkBps = 20 * 1024 * 1024, // conservative 20 MiB/s default if unknown
  downstreamBps = 25 * 1024 * 1024,
  encodingSpeedMultiplier = 2.35,
  queueWaitSec = 0,
  finalizationSec = 2,
} = {}) {
  const safeNetBps = Math.max(256 * 1024, Number(networkBps) || 20 * 1024 * 1024);
  const safeDownBps = Math.max(256 * 1024, Number(downstreamBps) || 25 * 1024 * 1024);
  const safeEncSpeed = Math.max(0.2, Number(encodingSpeedMultiplier) || 2.35);
  const srcBytes = Math.max(0, Number(sourceSizeBytes) || 0);
  const outBytes = Math.max(srcBytes, Number(estimatedOutputBytes) || srcBytes);
  const dur = Math.max(0, Number(durationSec) || 0);

  const tDownload = srcBytes > 0 ? srcBytes / safeNetBps : 0;
  const tEncode = dur > 0 ? dur / safeEncSpeed : 0;
  const tDeliver = outBytes > 0 ? outBytes / safeDownBps : 0;

  return {
    directSec: Math.round(tDownload),
    remuxLiveSec: Math.round(Math.max(tDownload, tDeliver)),
    bufferedTranscodeSec: Math.round(queueWaitSec + tDownload + tEncode + finalizationSec + tDeliver),
    liveTranscodeSec: Math.round(queueWaitSec + Math.max(tDownload, tEncode, tDeliver)),
    approximate: true,
  };
}

/**
 * Choose the optimal transcode execution mode ('buffered' vs 'live') when
 * video transcoding is required.
 */
function selectTranscodeExecutionRoute({
  processingPlan,
  durationSec = 0,
  sourceSizeBytes = 0,
  deliveryPreference = 'auto',
} = {}) {
  if (!processingPlan || processingPlan.videoAction !== 'transcode') {
    return {
      route: processingPlan?.deliveryMode === 'finalized' ? 'finalized' : 'live',
      estimatedSec: null,
      reason: processingPlan?.reason || 'No video transcode required',
    };
  }

  const encSpeed = processingPlan.hardwareAccelerated ? 2.35 : 0.65;
  const estimates = estimateCompletionTimes({
    durationSec,
    sourceSizeBytes,
    encodingSpeedMultiplier: encSpeed,
  });

  if (deliveryPreference === 'finalized') {
    return {
      route: isIndependentBufferingEnabled() ? 'buffered-transcode' : 'finalized',
      estimatedSec: estimates.bufferedTranscodeSec,
      reason: 'Finalized compatible MP4 requested with independent source buffering',
    };
  }

  if (deliveryPreference === 'live') {
    return {
      route: 'live',
      estimatedSec: estimates.liveTranscodeSec,
      reason: 'Live streaming requested',
    };
  }

  // Hybrid auto decision:
  // For editing mode or long/large sources (> 200 MiB) when independent buffering
  // is enabled, producer-consumer buffered transcoding decouples slow network
  // segments from VideoToolbox and produces a +faststart seekable MP4.
  const thresholdMb = Math.max(1, parseInt(process.env.BUFFERED_TRANSCODE_THRESHOLD_MB, 10) || 200);
  if (
    isHybridEnabled()
    && isIndependentBufferingEnabled()
    && (processingPlan.compatibilityMode === 'editing' || sourceSizeBytes > thresholdMb * 1024 * 1024)
  ) {
    return {
      route: 'buffered-transcode',
      estimatedSec: estimates.bufferedTranscodeSec,
      reason: 'Independent producer-consumer transcode prevents network/encoder coupling on large media',
    };
  }

  return {
    route: 'live',
    estimatedSec: estimates.liveTranscodeSec,
    reason: 'Live hardware transcoding selected for earliest Chrome download visibility',
  };
}

function getSystemResourceSnapshot() {
  return {
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus()?.length || 1,
    freeMemMb: Math.round(os.freemem() / (1024 * 1024)),
    totalMemMb: Math.round(os.totalmem() / (1024 * 1024)),
  };
}

module.exports = {
  isHybridEnabled,
  isIndependentBufferingEnabled,
  estimateCompletionTimes,
  selectTranscodeExecutionRoute,
  getSystemResourceSnapshot,
};
