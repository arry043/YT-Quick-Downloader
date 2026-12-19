/**
 * YT Quick Download — Shared Constants
 * Used by both content scripts and popup.
 */

/* global window */

const YTQD_CONSTANTS = {
  // ──────────────────────────────────────────
  // Backend API
  // ──────────────────────────────────────────
  API_BASE_URL: 'http://localhost:3000/api',

  // ──────────────────────────────────────────
  // Extension Messaging Actions
  // ──────────────────────────────────────────
  MSG: {
    FETCH_FORMATS:     'FETCH_FORMATS',
    START_DOWNLOAD:    'START_DOWNLOAD',
    DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
    DOWNLOAD_COMPLETE: 'DOWNLOAD_COMPLETE',
    DOWNLOAD_ERROR:    'DOWNLOAD_ERROR',
    HISTORY_UPDATED:   'HISTORY_UPDATED',
    CANCEL_DOWNLOAD:   'CANCEL_DOWNLOAD',
    PAUSE_DOWNLOAD:    'PAUSE_DOWNLOAD',
    RESUME_DOWNLOAD:   'RESUME_DOWNLOAD',
    OPEN_FILE:         'OPEN_FILE',
    SHOW_IN_FOLDER:    'SHOW_IN_FOLDER',
    REMOVE_HISTORY_ITEM: 'REMOVE_HISTORY_ITEM',
    RETRY_DOWNLOAD:    'RETRY_DOWNLOAD',
    GET_ACTIVE_DOWNLOADS: 'GET_ACTIVE_DOWNLOADS',
    GET_HISTORY:       'GET_HISTORY',
    CLEAR_HISTORY:     'CLEAR_HISTORY',
    GET_SETTINGS:      'GET_SETTINGS',
    UPDATE_SETTINGS:   'UPDATE_SETTINGS',
    GET_CURRENT_VIDEO: 'GET_CURRENT_VIDEO',
    OPEN_MODAL:        'OPEN_MODAL',
    FETCH_FILESIZE:    'FETCH_FILESIZE',
  },

  // ──────────────────────────────────────────
  // YouTube DOM Selectors (stable IDs/tags)
  // ──────────────────────────────────────────
  SELECTORS: {
    // Primary action bar container
    ACTIONS_CONTAINER:    '#actions #actions-inner, #actions ytd-menu-renderer, ytd-watch-metadata #actions',
    // Fallback containers — YouTube changes layout periodically
    ACTIONS_FALLBACK_1:   '#top-level-buttons-computed',
    ACTIONS_FALLBACK_2:   'ytd-watch-metadata ytd-menu-renderer',
    // Like button — we insert before this
    LIKE_BUTTON:          'like-button-view-model, ytd-toggle-button-renderer, segmented-like-dislike-button-view-model',
    // Above the fold container for MutationObserver
    ABOVE_FOLD:           '#above-the-fold, ytd-watch-metadata',
    // Player
    PLAYER:               '#movie_player, ytd-player',
    // Video title
    VIDEO_TITLE:          'h1.ytd-watch-metadata yt-formatted-string, h1.ytd-video-primary-info-renderer',
  },

  // ──────────────────────────────────────────
  // CSS classes & IDs for injected elements
  // ──────────────────────────────────────────
  DOM: {
    BUTTON_ID:      'ytqd-download-btn',
    MODAL_ID:       'ytqd-modal-overlay',
    TOAST_ID:       'ytqd-toast-container',
    INJECTED_ATTR:  'data-ytqd-injected',
  },

  // ──────────────────────────────────────────
  // Quality Presets
  // ──────────────────────────────────────────
  QUALITIES: {
    VIDEO: ['360p', '480p', '720p', '1080p', '1440p', '2160p'],
    AUDIO: ['128kbps', '320kbps'],
  },

  DOWNLOAD_STATUS: {
    PREPARING:   'preparing',
    DOWNLOADING: 'downloading',
    PAUSED:      'paused',
    COMPLETED:   'completed',
    FAILED:      'failed',
    CANCELLED:   'cancelled',
  },

  // ──────────────────────────────────────────
  // Misc
  // ──────────────────────────────────────────
  VIDEO_ID_REGEX: /^[a-zA-Z0-9_-]{11}$/,
  MAX_HISTORY: 100,
  FORMAT_CACHE_TTL: 5 * 60 * 1000, // 5 minutes

  generateClientId() {
    return `ytqd_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  },

  generateAttemptId() {
    return `att_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  },

  isSupportedYouTubeUrl(url) {
    try {
      const u = new URL(url);
      if (!u.hostname.endsWith('youtube.com')) return false;
      if (u.pathname === '/watch') {
        const vid = u.searchParams.get('v');
        return Boolean(vid && YTQD_CONSTANTS.VIDEO_ID_REGEX.test(vid));
      }
      return /^\/(shorts|embed)\/[a-zA-Z0-9_-]{11}/.test(u.pathname);
    } catch {
      return false;
    }
  },
};

// Make available in content scripts, popup, and service worker
if (typeof globalThis !== 'undefined') {
  globalThis.YTQD_CONSTANTS = YTQD_CONSTANTS;
}
