/**
 * YT Quick Download — Video Routes
 */

const { Router } = require('express');
const { validateVideoId } = require('../middleware/validate');
const { createDownloadRateLimiter } = require('../middleware/rateLimit');
const videoController = require('../controllers/video.controller');

const router = Router();
const downloadRateLimiter = createDownloadRateLimiter();

// GET /api/video/capabilities — Verified FFmpeg & hardware acceleration capabilities
router.get('/capabilities', videoController.getCapabilities);

// POST /api/video/estimate — Processing route and ETA estimation
router.post('/estimate', videoController.estimateDownload);

// GET /api/video/formats/:videoId — Available download formats
router.get('/formats/:videoId', validateVideoId, videoController.getFormats);

// POST /api/video/download-ticket — Issue short-lived single-purpose download ticket
router.post('/download-ticket', videoController.issueDownloadTicket);

// GET /api/video/download/:requestId/progress — Live processing/conversion progress
router.get('/download/:requestId/progress', videoController.getDownloadProgress);

// POST /api/video/download/:requestId/cancel — Cancel an active/pending download
router.post('/download/:requestId/cancel', videoController.cancelDownload);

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
