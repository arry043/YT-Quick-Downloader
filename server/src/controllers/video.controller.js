/**
 * YT Quick Download — Video Controller
 */

const ytdlpService = require('../services/ytdlp.service');
const downloadService = require('../services/download.service');
const ticketService = require('../services/ticket.service');
const processManager = require('../services/process-manager.service');
const hardwareAccel = require('../services/media/hardware-acceleration.service');
const processingDecision = require('../services/media/processing-decision.service');
const {
  validateMode,
  validateConversionQuality,
  validateDeliveryPreference,
  validateHardwarePreference,
} = require('../services/media/codec-compatibility.service');
const logger = require('../utils/logger');
const { sanitizeVideoId, sanitizeFormatId, sanitizeRequestId } = require('../utils/sanitize');

/**
 * GET /api/video/formats/:videoId
 * Returns available download formats for a video.
 */
async function getFormats(req, res, next) {
  try {
    const { videoId } = req;
    logger.info(`Fetching formats for video: ${videoId}`);

    const data = await ytdlpService.getFormats(videoId);

    if (data.isLive) {
      return res.status(400).json({
        error: 'Live streams cannot be downloaded.',
        isLive: true,
      });
    }

    res.json(data);
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/video/download-ticket
 * Issues a short-lived, single-purpose download ticket and cancel token.
 */
async function issueDownloadTicket(req, res) {
  const { videoId, formatId, type, quality, requestId } = req.body || {};
  const safeVideoId = sanitizeVideoId(videoId);
  if (!safeVideoId) {
    return res.status(400).json({ error: 'Invalid video ID. Must be an 11-character alphanumeric string.' });
  }

  const safeType = type === 'audio' ? 'audio' : 'video';
  const safeFormatId = formatId ? sanitizeFormatId(String(formatId)) : '';
  if (formatId && !safeFormatId) {
    return res.status(400).json({ error: 'Invalid formatId parameter.' });
  }

  const safeRequestId = requestId ? sanitizeRequestId(String(requestId)) : null;
  if (requestId && !safeRequestId) {
    return res.status(400).json({ error: 'Invalid requestId parameter.' });
  }

  const safeQuality = typeof quality === 'string' ? quality.slice(0, 40) : '';
  const issued = ticketService.issueTicket({
    videoId: safeVideoId,
    formatId: safeFormatId,
    type: safeType,
    quality: safeQuality,
    requestId: safeRequestId || undefined,
    ownerKey: req.authOwner || 'public',
  });

  return res.json(issued);
}

/**
 * POST /api/video/download/:requestId/cancel
 * Cancels an active or pending download request by opaque requestId.
 */
async function cancelDownload(req, res, next) {
  try {
    const requestId = sanitizeRequestId(req.params.requestId);
    if (!requestId) {
      return res.status(400).json({ error: 'Invalid requestId parameter.' });
    }

    const cancelToken = req.cancelToken || req.body?.cancelToken || null;
    const result = await processManager.cancelRequest(requestId, {
      ownerToken: req.authOwner || 'public',
      cancelToken,
    });

    logger.info(`[CANCEL_ACK] requestId=${requestId} outcome=${result.outcome} found=${result.found} cleanupComplete=${result.cleanupComplete}`);
    return res.json({ ok: true, requestId, ...result });
  } catch (err) {
    return next(err);
  }
}

/**
 * HEAD /api/video/download/:videoId
 * Lightweight probe endpoint to avoid triggering heavy download work on HEAD requests.
 */
async function downloadVideoHead(req, res) {
  const { videoId } = req;
  logger.info(`HEAD probe for download endpoint: video=${videoId}`);
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Content-Type', 'application/octet-stream');
  return res.status(200).end();
}

/**
 * GET /api/video/capabilities
 * Returns detected FFmpeg hardware acceleration capabilities.
 */
async function getCapabilities(req, res, next) {
  try {
    const caps = await hardwareAccel.detectCapabilities();
    return res.json(caps);
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/video/download/:requestId/progress
 * Returns live ephemeral processing/conversion progress for an active request.
 */
async function getDownloadProgress(req, res, next) {
  try {
    const requestId = sanitizeRequestId(req.params.requestId);
    if (!requestId) {
      return res.status(400).json({ error: 'Invalid requestId parameter.' });
    }
    const cancelToken = req.cancelToken || req.get('x-cancel-token') || null;
    const progress = processManager.getRequestProgress(requestId, {
      ownerToken: req.authOwner || 'public',
      cancelToken,
    });
    if (!progress) {
      return res.status(404).json({ error: 'Progress not found for requestId.' });
    }
    return res.json({ requestId, ...progress });
  } catch (err) {
    return next(err);
  }
}

/**
 * GET /api/video/download/:videoId?formatId=...&type=...&quality=...
 * Streams the download to the client.
 */
async function downloadVideo(req, res, next) {
  try {
    const { videoId } = req;
    const {
      formatId,
      type,
      quality,
      title,
      mode,
      compatibilityMode,
      conversionQuality,
      deliveryMode,
      hardwareAcceleration,
    } = req.query;
    const safeType = type === 'audio' ? 'audio' : 'video';
    const safeFormatId = formatId ? sanitizeFormatId(String(formatId)) : null;
    const safeQuality = typeof quality === 'string' ? quality.slice(0, 40) : '';
    const safeMode = typeof mode === 'string' ? mode.slice(0, 20) : '';
    const defaultMode = process.env.DEFAULT_COMPATIBILITY_MODE || process.env.DEFAULT_DOWNLOAD_MODE || 'original';
    const defaultConvQuality = process.env.DEFAULT_CONVERSION_QUALITY || 'balanced';
    const defaultDelivery = process.env.DEFAULT_DELIVERY_MODE || 'auto';
    const defaultHw = process.env.HARDWARE_ACCELERATION || 'auto';
    const safeCompatMode = validateMode(compatibilityMode || defaultMode, validateMode(defaultMode, 'original'));
    const safeConvQuality = validateConversionQuality(conversionQuality || defaultConvQuality);
    const safeDeliveryMode = validateDeliveryPreference(deliveryMode || defaultDelivery);
    const safeHwAccel = validateHardwarePreference(hardwareAcceleration || defaultHw);

    if (formatId && !safeFormatId) {
      return res.status(400).json({ error: 'Invalid formatId parameter.' });
    }

    const rawReqId = req.downloadTicket?.requestId || req.get('x-request-id') || req.query.requestId;
    const requestId = rawReqId ? sanitizeRequestId(String(rawReqId)) : null;

    logger.info(
      `Starting download: video=${videoId}, format=${safeFormatId}, type=${safeType}, quality=${safeQuality}, `
      + `mode=${safeMode || 'auto'}, compat=${safeCompatMode}, delivery=${safeDeliveryMode}, requestId=${requestId || 'auto'}`
    );

    const videoInfo = { title: title || 'video' };

    await downloadService.streamDownload(
      videoId,
      {
        formatId: safeFormatId,
        type: safeType,
        quality: safeQuality,
        performanceMode: safeMode,
        compatibilityMode: safeCompatMode,
        conversionQuality: safeConvQuality,
        deliveryMode: safeDeliveryMode,
        hardwareAcceleration: safeHwAccel,
      },
      res,
      videoInfo,
      {
        requestId,
        ownerToken: req.authOwner || 'public',
        cancelToken: req.downloadTicket?.cancelToken || null,
        req,
      }
    );
  } catch (err) {
    if (err.isCancelled) {
      if (!res.headersSent) {
        return res.status(499).json({ error: 'Download cancelled.' });
      }
      if (!res.destroyed) res.destroy();
      return;
    }
    if (!res.headersSent) {
      next(err);
    } else if (!res.destroyed) {
      res.destroy();
    }
  }
}

/**
 * GET /api/video/info/:videoId
 * Returns video metadata without format list.
 */
async function getInfo(req, res, next) {
  try {
    const { videoId } = req;
    const info = await ytdlpService.getInfo(videoId);
    res.json(info);
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/video/thumbnail/:videoId
 * Returns thumbnail URL.
 */
async function getThumbnail(req, res, next) {
  try {
    const { videoId } = req;
    const thumbnailUrl = `https://img.youtube.com/vi/${videoId}/maxresdefault.jpg`;
    res.json({ thumbnail: thumbnailUrl, videoId });
  } catch (err) {
    next(err);
  }
}

/**
 * GET /api/video/filesize/:videoId/:formatId
 * Returns the exact resolved filesize for a specific format.
 */
async function getFilesize(req, res, next) {
  try {
    const { videoId } = req;
    const safeFormatId = sanitizeFormatId(String(req.params.formatId || ''));
    if (!safeFormatId) {
      return res.status(400).json({ error: 'Invalid formatId parameter.' });
    }
    logger.info(`Fetching exact resolved filesize: videoId=${videoId}, formatId=${safeFormatId}`);

    const filesize = await ytdlpService.getFormatFilesize(videoId, safeFormatId);
    res.json({ videoId, formatId: safeFormatId, filesize });
  } catch (err) {
    next(err);
  }
}

/**
 * POST /api/video/estimate
 * Returns ETA, recommended execution route, and system resource snapshot.
 */
async function estimateDownload(req, res, next) {
  try {
    const body = req.body || {};
    const defaultMode = process.env.DEFAULT_COMPATIBILITY_MODE || process.env.DEFAULT_DOWNLOAD_MODE || 'original';
    const compatibilityMode = validateMode(body.compatibilityMode || defaultMode, validateMode(defaultMode, 'original'));
    const deliveryPreference = validateDeliveryPreference(body.deliveryPreference || process.env.DEFAULT_DELIVERY_MODE || 'auto');
    const hardwarePreference = validateHardwarePreference(body.hardwarePreference || process.env.HARDWARE_ACCELERATION || 'auto');
    const durationSec = Math.max(0, Number(body.durationSec) || 0);
    const sourceSizeBytes = Math.max(0, Number(body.sourceSizeBytes) || 0);
    const height = Math.max(0, Number(body.height) || 1080);
    const fps = Math.max(1, Number(body.fps) || 30);
    const sourceVideoCodec = String(body.sourceVideoCodec || 'vp9').toLowerCase();
    const networkSpeedBps = Math.max(0, Number(body.networkSpeedBps) || 25 * 1024 * 1024);

    const caps = await hardwareAccel.detectCapabilities();
    const needsTranscode =
      compatibilityMode === 'apple' ||
      compatibilityMode === 'universal' ||
      compatibilityMode === 'editing' ||
      (compatibilityMode === 'auto' && ['vp9', 'av1', 'av01'].includes(sourceVideoCodec));

    const targetCodec =
      compatibilityMode === 'universal' || compatibilityMode === 'editing'
        ? 'h264'
        : 'hevc';

    let encoder = targetCodec === 'h264' ? 'libx264' : 'libx265';
    let hardwareAccelerated = false;
    if (needsTranscode) {
      const selected = hardwareAccel.selectEncoder({
        targetCodec,
        hwPreference: hardwarePreference,
        capabilities: caps,
      });
      if (selected) {
        encoder = selected.encoder;
        hardwareAccelerated = selected.hardwareAccelerated;
      }
    }

    const processingPlan = {
      videoAction: needsTranscode ? 'transcode' : 'copy',
      compatibilityMode,
      outputVideoCodec: needsTranscode ? targetCodec : sourceVideoCodec,
      encoder,
      hardwareAccelerated,
      height,
      fps,
    };

    const routeDecision = processingDecision.selectTranscodeExecutionRoute({
      processingPlan,
      durationSec,
      sourceSizeBytes,
      deliveryPreference,
      networkSpeedBps,
    });

    const estimates = processingDecision.estimateCompletionTimes({
      sourceSizeBytes,
      durationSec,
      networkBps: networkSpeedBps,
      encodingSpeedMultiplier: hardwareAccelerated ? 2.35 : 0.65,
    });

    res.json({
      compatibilityMode,
      route: routeDecision.route,
      reason: routeDecision.reason,
      estimates,
      hardware: {
        platform: caps.platform,
        encoder,
        hardwareAccelerated,
      },
      resources: processingDecision.getSystemResourceSnapshot(),
    });
  } catch (err) {
    next(err);
  }
}

module.exports = {
  getFormats,
  getCapabilities,
  estimateDownload,
  getDownloadProgress,
  issueDownloadTicket,
  cancelDownload,
  downloadVideoHead,
  downloadVideo,
  getInfo,
  getThumbnail,
  getFilesize,
};
