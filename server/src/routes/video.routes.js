/**
 * YT Quick Download — Video Routes
 */

const { Router } = require('express');
const { validateVideoId } = require('../middleware/validate');
const { createDownloadRateLimiter } = require('../middleware/rateLimit');
const videoController = require('../controllers/video.controller');

const router = Router();
const downloadRateLimiter = createDownloadRateLimiter();

// GET /api/video/formats/:videoId — Available download formats
router.get('/formats/:videoId', validateVideoId, videoController.getFormats);

// GET /api/video/download/:videoId — Stream download
router.head('/download/:videoId', validateVideoId, videoController.downloadVideoHead);
router.get('/download/:videoId', downloadRateLimiter, validateVideoId, videoController.downloadVideo);

// GET /api/video/info/:videoId — Video metadata
router.get('/info/:videoId', validateVideoId, videoController.getInfo);

// GET /api/video/thumbnail/:videoId — Thumbnail URL
router.get('/thumbnail/:videoId', validateVideoId, videoController.getThumbnail);

// GET /api/video/filesize/:videoId/:formatId — Fetch exact resolved filesize
router.get('/filesize/:videoId/:formatId', validateVideoId, videoController.getFilesize);

module.exports = router;
