/**
 * YT Quick Download — Strategy-Based Streaming Download Service
 *
 * Orchestrates format resolution, strategy selection (direct-stream, mux-stream,
 * audio-stream, temporary-file fallback), backpressure-aware streaming,
 * request-scoped cancellation, and guaranteed resource cleanup.
 */

const logger = require('../utils/logger');
const { sanitizeFilename, parseByteLimit } = require('../utils/sanitize');
const { DOWNLOAD_TIMEOUT_MS, MAX_DOWNLOAD_FILESIZE } = require('../utils/constants');
const processManager = require('./process-manager.service');
const formatResolver = require('./format-resolver.service');
const { DownloadMetrics } = require('./download-metrics.service');
const { executeDirectStream } = require('./strategies/direct-stream.strategy');
const { executeMuxStream } = require('./strategies/mux-stream.strategy');
const { executeAudioStream } = require('./strategies/audio-stream.strategy');
const { executeFinalizedMp4 } = require('./strategies/finalized-mp4.strategy');
const { executeBufferedTranscode } = require('./strategies/buffered-transcode.strategy');
const { executeTemporaryFile } = require('./strategies/temporary-file.strategy');

const VALID_MODES = new Set(['auto', 'standard', 'performance']);

function resolvePerformanceMode(requestedMode) {
  const normalized = typeof requestedMode === 'string' ? requestedMode.trim().toLowerCase() : '';
  if (VALID_MODES.has(normalized)) return normalized;
  const envMode = (process.env.DOWNLOAD_PERFORMANCE_MODE || 'auto').trim().toLowerCase();
  return VALID_MODES.has(envMode) ? envMode : 'auto';
}

function getDownloadTimeoutMs() {
  const parsed = parseInt(process.env.DOWNLOAD_TIMEOUT_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DOWNLOAD_TIMEOUT_MS;
}

function getMaxDownloadBytes() {
  return parseByteLimit(process.env.MAX_DOWNLOAD_FILESIZE || MAX_DOWNLOAD_FILESIZE);
}

/**
 * Stream a video/audio download to the HTTP response using the optimal strategy.
 */
async function streamDownload(videoId, options, res, videoInfo = {}, context = {}) {
  const {
    requestId = null,
    ownerToken = 'public',
    cancelToken = null,
    req = null,
    rawInfo = null,
  } = context;

  const entry = processManager.registerRequest(requestId, {
    videoId,
    ownerToken,
    cancelToken,
  });

  let releaseSlot;
  try {
    releaseSlot = processManager.acquireSlot();
  } catch (err) {
    await processManager.cleanupRequest(entry);
    throw err;
  }

  const timeoutMs = getDownloadTimeoutMs();
  const inactivityMs = Math.max(30000, parseInt(process.env.INACTIVITY_TIMEOUT_MS, 10) || 180000);
  const maxBytes = getMaxDownloadBytes();
  const tStart = Date.now();
  let tFirstByte = null;

  const timeoutTimer = setTimeout(() => {
    if (!entry.controller.signal.aborted) {
      logger.warn(`Download exceeded max safety duration (${Math.round(timeoutMs / 1000)}s): request=${entry.requestId}`);
      entry.controller.abort(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s`));
    }
  }, timeoutMs);

  let inactivityTimer = null;
  const touchActivity = () => {
    if (inactivityTimer) clearTimeout(inactivityTimer);
    inactivityTimer = setTimeout(() => {
      if (!entry.controller.signal.aborted) {
        logger.warn(`Download stalled (no progress for ${Math.round(inactivityMs / 1000)}s): request=${entry.requestId}`);
        entry.controller.abort(new Error(`Download stalled after ${Math.round(inactivityMs / 1000)}s of inactivity`));
      }
    }, inactivityMs);
  };
  touchActivity();

  const onResClose = () => {
    if (!res.writableEnded && !entry.cancelled) {
      logger.debug(`Client disconnected for video=${videoId}, request=${entry.requestId}`);
      entry.cancelled = true;
      if (!entry.controller.signal.aborted) {
        entry.controller.abort(new Error('Client disconnected'));
      }
    }
  };
  res.on('close', onResClose);

  const onFirstByte = () => {
    if (tFirstByte === null) {
      tFirstByte = Date.now() - tStart;
      logger.info(`First media byte ready in ${tFirstByte}ms (video=${videoId}, request=${entry.requestId})`);
    }
  };

  const performanceMode = resolvePerformanceMode(options.performanceMode);
  const metrics = new DownloadMetrics({
    requestId: entry.requestId,
    mode: performanceMode,
    quality: options.quality || options.type || '',
  });
  let terminalOutcome = 'already_completed';

  try {
    const plan = await formatResolver.resolveDownloadPlan(videoId, options, {
      signal: entry.controller.signal,
      rawInfo,
    });
    metrics.strategy = plan.strategy;
    metrics.markFormatResolved();

    if (
      plan.processingPlan
      && (String(process.env.ENABLE_MEDIA_DIAGNOSTICS || '').toLowerCase() === 'true'
        || String(process.env.ENABLE_DOWNLOAD_METRICS || '').toLowerCase() === 'true')
    ) {
      const p = plan.processingPlan;
      logger.info(
        `[MEDIA_PLAN] requestId=${entry.requestId} quality=${p.requestedQuality || options.quality || 'n/a'} `
        + `source=${p.sourceVideoCodec}+${p.sourceAudioCodec} output=${p.outputVideoCodec}+${p.outputAudioCodec} `
        + `encoder=${p.encoder || 'copy'} hardware=${p.hardwareAccelerated} `
        + `videoAction=${p.videoAction} audioAction=${p.audioAction} delivery=${p.deliveryMode} container=${p.outputContainer}`
      );
    }

    const safeTitle = sanitizeFilename(videoInfo.title || plan.title || 'video');
    const qualitySuffix = options.quality || options.type || 'download';
    const filename = `${safeTitle} - ${qualitySuffix}.${plan.ext}`;

    const strategyArgs = {
      videoId,
      options,
      plan,
      title: safeTitle,
      filename,
      req,
      res,
      entry,
      maxBytes,
      timeoutMs,
      onFirstByte,
      performanceMode,
      metrics,
      onActivity: touchActivity,
    };

    try {
      if (plan.strategy === 'direct-stream') {
        return await executeDirectStream(strategyArgs);
      }
      if (plan.strategy === 'mux-stream') {
        return await executeMuxStream(strategyArgs);
      }
      if (plan.strategy === 'finalized-mp4') {
        return await executeFinalizedMp4(strategyArgs);
      }
      if (plan.strategy === 'buffered-transcode') {
        return await executeBufferedTranscode(strategyArgs);
      }
      if (plan.strategy === 'audio-stream') {
        return await executeAudioStream(strategyArgs);
      }
      return await executeTemporaryFile(strategyArgs);
    } catch (strategyErr) {
      // Controlled compatibility fallback ONLY before response headers are committed
      const allowFinalizedFallback = String(process.env.ALLOW_FINALIZED_FALLBACK || 'true').toLowerCase() !== 'false';
      const canFallback = Boolean(strategyErr.canFallback)
        && !res.headersSent
        && !entry.cancelled
        && !entry.controller.signal.aborted
        && plan.strategy !== 'temporary-file';

      if (!canFallback) {
        terminalOutcome = entry.cancelled ? 'already_cancelled' : 'already_failed';
        throw strategyErr;
      }

      logger.warn(`Streaming strategy "${plan.strategy}" failed before headers (${strategyErr.message}); falling back.`);

      // Terminate any leftover children/streams from the failed streaming attempt
      for (const proc of [...entry.children]) {
        await processManager.terminateProcess(proc);
      }
      for (const s of [...entry.streams]) {
        try { if (!s.destroyed) s.destroy(); } catch { /* ignore */ }
      }

      if (allowFinalizedFallback && plan.strategy === 'mux-stream' && plan.processingPlan && plan.videoFormat?.url) {
        return await executeFinalizedMp4(strategyArgs);
      }

      return await executeTemporaryFile(strategyArgs);
    }
  } catch (err) {
    terminalOutcome = entry.cancelled || err?.isCancelled ? 'already_cancelled' : 'already_failed';
    throw err;
  } finally {
    clearTimeout(timeoutTimer);
    if (inactivityTimer) clearTimeout(inactivityTimer);
    res.removeListener('close', onResClose);
    metrics.beginCleanup(entry.cancelled || terminalOutcome === 'already_cancelled');
    const cleanupRes = await processManager.cleanupRequest(entry, { terminalOutcome });
    metrics.finish({
      cancelled: entry.cancelled || terminalOutcome === 'already_cancelled',
      cleanupDurationMs: cleanupRes?.durationMs ?? null,
    });
    releaseSlot();
  }
}

module.exports = { streamDownload };
