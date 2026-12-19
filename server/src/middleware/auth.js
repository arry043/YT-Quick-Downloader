/**
 * YT Quick Download — Optional API Key Authentication Middleware
 *
 * When API_KEY is configured, requires a matching key via:
 *   - x-api-key header
 *   - Authorization: Bearer <key>
 *   - apiKey query parameter (used by chrome.downloads.download)
 */

const crypto = require('crypto');

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function apiKeyAuth(req, res, next) {
  const expectedKey = process.env.API_KEY;
  if (!expectedKey) {
    return next();
  }

  const headerKey = req.get('x-api-key');
  const authHeader = req.get('authorization');
  const bearerKey = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  const queryKey = typeof req.query?.apiKey === 'string' ? req.query.apiKey : null;

  const providedKey = headerKey || bearerKey || queryKey;
  if (!providedKey || !safeCompare(providedKey, expectedKey)) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing API key.' });
  }

  return next();
}

module.exports = apiKeyAuth;
