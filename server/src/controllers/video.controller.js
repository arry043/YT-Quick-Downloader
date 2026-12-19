/**
 * YT Quick Download — Video Controller
 */

const ytdlpService = require('../services/ytdlp.service');
const downloadService = require('../services/download.service');
const logger = require('../utils/logger');
const { sanitizeFormatId } = require('../utils/sanitize');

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
 * GET /api/video/download/:videoId?formatId=...&type=...&quality=...
 * Streams the download to the client.
 */
async function downloadVideo(req, res, next) {
  try {
    const { videoId } = req;
    const { formatId, type, quality, title } = req.query;
    const safeType = type === 'audio' ? 'audio' : 'video';
    const safeFormatId = formatId ? sanitizeFormatId(String(formatId)) : null;
    const safeQuality = typeof quality === 'string' ? quality.slice(0, 40) : '';

    if (formatId && !safeFormatId) {
      return res.status(400).json({ error: 'Invalid formatId parameter.' });
    }

    logger.info(`Starting download: video=${videoId}, format=${safeFormatId}, type=${safeType}, quality=${safeQuality}`);

    // Fast path: Use title directly from client query parameters to avoid ytdlp getFormats latency
    const videoInfo = { title: title || 'video' };

    await downloadService.streamDownload(
      videoId,
      { formatId: safeFormatId, type: safeType, quality: safeQuality },
      res,
      videoInfo
    );
  } catch (err) {
    if (!res.headersSent) {
      next(err);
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
    // Use standard YouTube thumbnail URL pattern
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

module.exports = { getFormats, downloadVideoHead, downloadVideo, getInfo, getThumbnail, getFilesize };
