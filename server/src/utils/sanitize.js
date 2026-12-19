/**
 * YT Quick Download — Input Sanitization
 */

const { VIDEO_ID_REGEX } = require('./constants');

/**
 * Validate and sanitize a YouTube video ID.
 * @param {string} videoId
 * @returns {string|null} Clean video ID or null if invalid
 */
function sanitizeVideoId(videoId) {
  if (!videoId || typeof videoId !== 'string') return null;
  const trimmed = videoId.trim();
  return VIDEO_ID_REGEX.test(trimmed) ? trimmed : null;
}

/**
 * Sanitize a filename for safe file system use.
 * @param {string} name
 * @returns {string}
 */
function sanitizeFilename(name) {
  if (!name || typeof name !== 'string') return 'video';
  return name
    .replace(/[<>:"/\\|?*\x00-\x1f]/g, '_')
    .replace(/_{2,}/g, '_')
    .replace(/^\.+/, '')
    .slice(0, 200)
    .trim() || 'video';
}

/**
 * Sanitize a format ID string.
 * @param {string} formatId
 * @returns {string|null}
 */
function sanitizeFormatId(formatId) {
  if (!formatId || typeof formatId !== 'string') return null;
  const trimmed = formatId.trim();
  // Format IDs are typically numeric or alphanumeric with + for merged formats
  if (/^[a-zA-Z0-9+_-]{1,50}$/.test(trimmed)) return trimmed;
  return null;
}

/**
 * Sanitize an opaque requestId / clientId string.
 * @param {string} requestId
 * @returns {string|null}
 */
function sanitizeRequestId(requestId) {
  if (!requestId || typeof requestId !== 'string') return null;
  const trimmed = requestId.trim();
  if (/^[a-zA-Z0-9_-]{8,80}$/.test(trimmed)) return trimmed;
  return null;
}

/**
 * Parse a human-readable byte limit like "2G", "500M", "1024K" into bytes.
 * @param {string|number} value
 * @param {number} fallbackBytes
 * @returns {number}
 */
function parseByteLimit(value, fallbackBytes = 2 * 1024 * 1024 * 1024) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value);
  }
  if (typeof value !== 'string') return fallbackBytes;
  const match = value.trim().match(/^(\d+(?:\.\d+)?)\s*([KMGT]?)(?:i?B)?$/i);
  if (!match) return fallbackBytes;
  const num = parseFloat(match[1]);
  const unit = (match[2] || '').toUpperCase();
  const multipliers = {
    '': 1,
    K: 1024,
    M: 1024 ** 2,
    G: 1024 ** 3,
    T: 1024 ** 4,
  };
  return Math.floor(num * (multipliers[unit] || 1));
}

module.exports = {
  sanitizeVideoId,
  sanitizeFilename,
  sanitizeFormatId,
  sanitizeRequestId,
  parseByteLimit,
};
