/**
 * YT Quick Download — CORS Middleware
 */

const cors = require('cors');

function createCorsMiddleware() {
  const allowedOriginsEnv = process.env.ALLOWED_ORIGINS || '';
  const patterns = allowedOriginsEnv
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  return cors({
    origin: (origin, callback) => {
      // Allow requests with no origin (e.g., server-to-server, curl)
      if (!origin) return callback(null, true);

      // Check against patterns (supports wildcards like chrome-extension://*)
      const allowed = patterns.some((pattern) => {
        if (pattern.includes('*')) {
          const regex = new RegExp('^' + pattern.replace(/\*/g, '.*') + '$');
          return regex.test(origin);
        }
        return origin === pattern;
      });

      if (allowed) {
        callback(null, true);
      } else {
        // In development, allow all origins
        if (process.env.NODE_ENV === 'development') {
          callback(null, true);
        } else {
          callback(new Error('CORS not allowed'));
        }
      }
    },
    methods: ['GET', 'POST', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization'],
    credentials: true,
    maxAge: 86400,
  });
}

module.exports = createCorsMiddleware;
