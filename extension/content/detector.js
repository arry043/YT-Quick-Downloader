/**
 * YT Quick Download — YouTube SPA Navigation Detector
 * Listens for yt-navigate-finish, popstate, and yt-page-data-updated
 * to reliably detect video page changes in YouTube's SPA.
 */

/* global window, document, YTQD_CONSTANTS */

const YTQD_Detector = (() => {
  let _currentVideoId = null;
  let _callbacks = [];
  let _initialized = false;

  function extractVideoId(url) {
    try {
      const u = new URL(url);
      if (u.pathname === '/watch') {
        const vid = u.searchParams.get('v');
        if (vid && YTQD_CONSTANTS.VIDEO_ID_REGEX.test(vid)) return vid;
      }
      const shorts = u.pathname.match(/^\/shorts\/([a-zA-Z0-9_-]{11})/);
      if (shorts) return shorts[1];
      const embed = u.pathname.match(/^\/embed\/([a-zA-Z0-9_-]{11})/);
      if (embed) return embed[1];
      return null;
    } catch { return null; }
  }

  function checkPage() {
    const videoId = extractVideoId(window.location.href);
    if (videoId !== _currentVideoId) {
      _currentVideoId = videoId;
      _callbacks.forEach((cb) => { try { cb(videoId); } catch (e) { console.error('[YTQD]', e); } });
    }
  }

  function init() {
    if (_initialized) return;
    _initialized = true;
    document.addEventListener('yt-navigate-finish', () => setTimeout(checkPage, 300));
    window.addEventListener('popstate', () => setTimeout(checkPage, 300));
    document.addEventListener('yt-page-data-updated', () => setTimeout(checkPage, 500));
    if (document.readyState === 'complete') setTimeout(checkPage, 1000);
    else window.addEventListener('load', () => setTimeout(checkPage, 1000));
    console.log('[YTQD Detector] Initialized');
  }

  function onVideoChange(callback) { if (typeof callback === 'function') _callbacks.push(callback); }
  function getCurrentVideoId() { return _currentVideoId; }
  function forceCheck() { _currentVideoId = null; checkPage(); }

  return { init, onVideoChange, getCurrentVideoId, extractVideoId, forceCheck };
})();

if (typeof window !== 'undefined') window.YTQD_Detector = YTQD_Detector;
