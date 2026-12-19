/**
 * YT Quick Download — Global Error Handler
 */

const logger = require('../utils/logger');

// eslint-disable-next-line no-unused-vars
function errorHandler(err, req, res, _next) {
  logger.error(`${req.method} ${req.path} — ${err.message}`, { stack: err.stack });

  // CORS error
  if (err.message === 'CORS not allowed') {
    return res.status(403).json({ error: 'Origin not allowed' });
  }

  const statusCode = err.statusCode || err.status || 500;
  const isExposedClientError = Boolean(err.expose) && statusCode >= 400 && statusCode < 500;
  const message = process.env.NODE_ENV === 'production' && !isExposedClientError
    ? 'Internal server error'
    : err.message;

  res.status(statusCode).json({ error: message });
}

module.exports = errorHandler;
