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

module.exports = { sanitizeVideoId, sanitizeFilename, sanitizeFormatId };
