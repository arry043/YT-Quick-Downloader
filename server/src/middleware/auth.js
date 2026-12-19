/**
 * YT Quick Download — API Key & Download Ticket Authentication Middleware
 *
 * Permanent API keys are ONLY accepted via headers:
 *   - x-api-key
 *   - Authorization: Bearer <key>
 *
 * Permanent API keys are NEVER accepted in query parameters.
 * Download endpoints additionally accept short-lived single-purpose download
 * tickets via `X-Download-Ticket` header (or `ticket` query param).
 */

const crypto = require('crypto');
const ticketService = require('../services/ticket.service');

function safeCompare(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a);
  const bufB = Buffer.from(b);
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

function extractApiKey(req) {
  const headerKey = req.get('x-api-key');
  const authHeader = req.get('authorization');
  const bearerKey = authHeader && authHeader.startsWith('Bearer ')
    ? authHeader.slice(7).trim()
    : null;
  return headerKey || bearerKey || null;
}

function apiKeyAuth(req, res, next) {
  const expectedKey = process.env.API_KEY;
  const providedKey = extractApiKey(req);

  // Check if this is a download GET/HEAD request carrying a download ticket
  const isDownloadRoute = /^\/download\/[a-zA-Z0-9_-]{11}$/.test(req.path);
  const rawTicket = req.get('x-download-ticket')
    || (typeof req.query?.ticket === 'string' ? req.query.ticket : null);

  if (isDownloadRoute && rawTicket && req.method === 'GET') {
    const videoId = req.path.split('/').pop();
    const formatId = typeof req.query?.formatId === 'string' ? req.query.formatId.trim() : '';
    const type = req.query?.type === 'audio' ? 'audio' : 'video';
    const consumed = ticketService.consumeTicket(rawTicket, { videoId, formatId, type });
    if (consumed) {
      req.downloadTicket = consumed;
      req.authOwner = consumed.ownerKey || providedKey || 'ticket';
      return next();
    }
    if (expectedKey) {
      return res.status(401).json({ error: 'Unauthorized: invalid or expired download ticket.' });
    }
  }

  // Allow cancel and progress endpoints with X-Cancel-Token
  const isCancelOrProgressRoute = (/^\/download\/[^/]+\/cancel$/.test(req.path) && req.method === 'POST')
    || (/^\/download\/[^/]+\/progress$/.test(req.path) && req.method === 'GET');
  if (isCancelOrProgressRoute && req.get('x-cancel-token')) {
    req.cancelToken = req.get('x-cancel-token');
    if (!expectedKey || (providedKey && safeCompare(providedKey, expectedKey))) {
      req.authOwner = providedKey || 'public';
      return next();
    }
    // Ownership is verified against the active request's cancelTokenHash in process-manager
    req.authOwner = providedKey || 'cancel-token';
    return next();
  }

  if (!expectedKey) {
    req.authOwner = providedKey || 'public';
    return next();
  }

  if (!providedKey || !safeCompare(providedKey, expectedKey)) {
    return res.status(401).json({ error: 'Unauthorized: invalid or missing API key.' });
  }

  req.authOwner = providedKey;
  return next();
}

module.exports = apiKeyAuth;
