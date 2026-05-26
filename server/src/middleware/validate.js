/**
 * YT Quick Download — Validation Middleware
 */

const { sanitizeVideoId } = require('../utils/sanitize');

/**
 * Middleware to validate :videoId route parameter.
 */
function validateVideoId(req, res, next) {
  const videoId = sanitizeVideoId(req.params.videoId);
  if (!videoId) {
    return res.status(400).json({
      error: 'Invalid video ID. Must be an 11-character alphanumeric string.',
    });
  }
  req.videoId = videoId;
  next();
}

module.exports = { validateVideoId };
