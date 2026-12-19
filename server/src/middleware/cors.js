/**
 * YT Quick Download — CORS Middleware
 */

const cors = require('cors');

function escapeRegex(str) {
  return str.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function createCorsMiddleware() {
  const allowedOriginsEnv = process.env.ALLOWED_ORIGINS || '';
  const patterns = allowedOriginsEnv
    .split(',')
    .map((o) => o.trim())
    .filter(Boolean);

  return cors({
    origin: (origin, callback) => {
      // Requests without an Origin header (e.g. chrome.downloads, curl, server-to-server)
      // are allowed when credentials are disabled; public deployments should pair with API_KEY.
      if (!origin) return callback(null, true);

      // Check against patterns (supports wildcards like chrome-extension://*)
      const allowed = patterns.some((pattern) => {
        if (pattern.includes('*')) {
          const escaped = pattern.split('*').map(escapeRegex).join('.*');
          const regex = new RegExp(`^${escaped}$`);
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
    methods: ['GET', 'POST', 'HEAD', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'Authorization', 'X-API-Key', 'X-Download-Ticket', 'X-Cancel-Token'],
    credentials: false,
    maxAge: 86400,
  });
}

module.exports = createCorsMiddleware;
