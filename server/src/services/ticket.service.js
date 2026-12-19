/**
 * YT Quick Download — Short-Lived Download Ticket Service
 *
 * Issues cryptographically random, single-purpose, short-lived download tickets
 * so permanent API keys never need to appear in download URLs, Chrome history,
 * or query parameters.
 */

const crypto = require('crypto');
const { DOWNLOAD_TICKET_TTL_MS } = require('../utils/constants');

const MAX_TICKETS = 500;
const tickets = new Map();

function getTicketTtlMs() {
  const parsed = parseInt(process.env.DOWNLOAD_TICKET_TTL_MS, 10);
  return Number.isFinite(parsed) && parsed >= 5000 ? parsed : DOWNLOAD_TICKET_TTL_MS;
}

function pruneExpired() {
  const now = Date.now();
  for (const [token, entry] of tickets.entries()) {
    if (now > entry.expiresAt) {
      tickets.delete(token);
    }
  }
}

/**
 * Issue a single-purpose download ticket.
 */
function issueTicket({ videoId, formatId = '', type = 'video', quality = '', requestId, ownerKey = '' }) {
  pruneExpired();

  if (tickets.size >= MAX_TICKETS) {
    const oldestKey = tickets.keys().next().value;
    if (oldestKey) tickets.delete(oldestKey);
  }

  const ticket = crypto.randomBytes(24).toString('base64url');
  const cancelToken = crypto.randomBytes(18).toString('base64url');
  const ttlMs = getTicketTtlMs();
  const expiresAt = Date.now() + ttlMs;

  tickets.set(ticket, {
    videoId,
    formatId: formatId || '',
    type: type || 'video',
    quality: quality || '',
    requestId: requestId || crypto.randomBytes(12).toString('hex'),
    cancelToken,
    ownerKey: ownerKey || '',
    expiresAt,
  });

  return {
    ticket,
    cancelToken,
    requestId: tickets.get(ticket).requestId,
    expiresAt,
  };
}

/**
 * Validate and consume a download ticket (single-use).
 * Returns ticket payload or null if invalid/expired/mismatched.
 */
function consumeTicket(ticket, { videoId, formatId = '', type = 'video' } = {}) {
  pruneExpired();
  if (!ticket || typeof ticket !== 'string') return null;

  const entry = tickets.get(ticket);
  if (!entry) return null;

  // Single-use: remove immediately once looked up
  tickets.delete(ticket);

  if (Date.now() > entry.expiresAt) {
    return null;
  }

  if (videoId && entry.videoId !== videoId) {
    return null;
  }

  if (entry.formatId && formatId && entry.formatId !== formatId) {
    return null;
  }

  if (type && entry.type !== type) {
    return null;
  }

  return entry;
}

/**
 * Clear all tickets (useful for tests).
 */
function clearTickets() {
  tickets.clear();
}

module.exports = { issueTicket, consumeTicket, clearTickets };
