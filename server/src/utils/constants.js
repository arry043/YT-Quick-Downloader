/**
 * YT Quick Download — Server Constants
 */

module.exports = {
  VIDEO_ID_REGEX: /^[a-zA-Z0-9_-]{11}$/,

  // yt-dlp format filter for common qualities
  QUALITY_MAP: {
    '2160p': 'bestvideo[height<=2160]+bestaudio/best[height<=2160]',
    '1440p': 'bestvideo[height<=1440]+bestaudio/best[height<=1440]',
    '1080p': 'bestvideo[height<=1080]+bestaudio/best[height<=1080]',
    '720p':  'bestvideo[height<=720]+bestaudio/best[height<=720]',
    '480p':  'bestvideo[height<=480]+bestaudio/best[height<=480]',
    '360p':  'bestvideo[height<=360]+bestaudio/best[height<=360]',
  },

  AUDIO_QUALITY_MAP: {
    '320kbps': 'bestaudio',
    '256kbps': 'bestaudio[abr<=256]/bestaudio',
    '192kbps': 'bestaudio[abr<=192]/bestaudio',
    '128kbps': 'bestaudio[abr<=128]/bestaudio',
  },

  AUDIO_BITRATE_MAP: {
    '320kbps': '320k',
    '256kbps': '256k',
    '192kbps': '192k',
    '128kbps': '128k',
  },

  // Download safety limits
  MAX_CONCURRENT_DOWNLOADS: 3,
  DOWNLOAD_TIMEOUT_MS: 10 * 60 * 1000,
  MAX_DOWNLOAD_FILESIZE: '2G',
  DOWNLOAD_TICKET_TTL_MS: 2 * 60 * 1000,
  PROCESS_KILL_GRACE_MS: 3000,

  // yt-dlp error patterns for known edge cases
  ERROR_PATTERNS: {
    BOT_CHECK:       /Sign in to confirm you.?re not a bot|Use --cookies-from-browser or --cookies/i,
    AGE_RESTRICTED:  /Sign in to confirm your age/i,
    LIVE_STREAM:     /is a live event/i,
    UNAVAILABLE:     /Video unavailable|This video is not available/i,
    PRIVATE:         /Private video|This video is private/i,
    PREMIUM:         /requires payment|premium/i,
    REGION_BLOCKED:  /not available in your country|geo.?restrict/i,
    REMOVED:         /been removed|no longer available/i,
  },

  // Cache TTL for format data (5 minutes)
  FORMAT_CACHE_TTL: 5 * 60 * 1000,
};
