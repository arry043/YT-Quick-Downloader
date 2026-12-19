/**
 * YT Quick Download — Rate Limiting Middleware
 */

const rateLimit = require('express-rate-limit');

function createRateLimiter() {
  const windowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60000;
  return rateLimit({
    windowMs,
    max: parseInt(process.env.RATE_LIMIT_MAX, 10) || 30,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many requests. Please try again later.',
      retryAfter: Math.ceil(windowMs / 1000),
    },
  });
}

function createDownloadRateLimiter() {
  const windowMs = parseInt(process.env.RATE_LIMIT_WINDOW_MS, 10) || 60000;
  return rateLimit({
    windowMs,
    max: parseInt(process.env.DOWNLOAD_RATE_LIMIT_MAX, 10) || 10,
    standardHeaders: true,
    legacyHeaders: false,
    message: {
      error: 'Too many download requests. Please try again later.',
      retryAfter: Math.ceil(windowMs / 1000),
    },
  });
}

module.exports = createRateLimiter;
module.exports.createDownloadRateLimiter = createDownloadRateLimiter;
