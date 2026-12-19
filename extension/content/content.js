/**
 * YT Quick Download — Content Script Entry Point
 * Wires together the detector, injector, and background messaging.
 */

/* global window, YTQD_Detector, YTQD_Injector, YTQD_Messaging, YTQD_CONSTANTS, chrome */

(function () {
  'use strict';

  // Prevent double initialization
  if (window.__ytqd_initialized) return;
  window.__ytqd_initialized = true;

  console.log('[YT Quick Download] Content script loaded');

  // Initialize SPA detector
  YTQD_Detector.init();
  YTQD_Injector.initDownloadProgress();

  // When video changes, notify injector
  YTQD_Detector.onVideoChange((videoId) => {
    console.log('[YTQD] Video detected:', videoId);
    YTQD_Injector.onVideoDetected(videoId);
  });

  // Listen for messages from background (e.g., keyboard shortcut, download progress)
  YTQD_Messaging.onMessage((action, data, sendResponse) => {
    switch (action) {
      case YTQD_CONSTANTS.MSG.OPEN_MODAL:
        YTQD_Injector.openModalForCurrentVideo();
        sendResponse({ ok: true });
        return false;

      case YTQD_CONSTANTS.MSG.DOWNLOAD_PROGRESS:
        YTQD_Injector.updateDownloadProgress(data);
        sendResponse({ ok: true });
        return false;

      case YTQD_CONSTANTS.MSG.HISTORY_UPDATED:
        YTQD_Injector.syncFromHistory(data?.history);
        sendResponse({ ok: true });
        return false;

      case YTQD_CONSTANTS.MSG.DOWNLOAD_COMPLETE:
        YTQD_Injector.updateDownloadProgress({ forceRefresh: true });
        YTQD_Injector.showToast(
          `Download complete: ${data.filename || 'video'}`,
          'success'
        );
        sendResponse({ ok: true });
        return false;

      case YTQD_CONSTANTS.MSG.DOWNLOAD_ERROR:
        YTQD_Injector.updateDownloadProgress({ forceRefresh: true });
        YTQD_Injector.showToast(
          data.error || 'Download failed',
          'error'
        );
        sendResponse({ ok: true });
        return false;

      case YTQD_CONSTANTS.MSG.GET_CURRENT_VIDEO:
        sendResponse({ videoId: YTQD_Detector.getCurrentVideoId() });
        return false;

      default:
        sendResponse({ ok: true });
        return false;
    }
  });
})();
