/**
 * YT Quick Download — Chrome Messaging Helpers
 * Promisified wrappers around chrome.runtime messaging.
 */

/* global chrome, window */

const YTQD_Messaging = {
  /**
   * Send a message to the background service worker.
   * @param {string} action - Message action type from YTQD_CONSTANTS.MSG
   * @param {Object} data   - Payload data
   * @returns {Promise<Object>} Response from background
   */
  sendToBackground(action, data = {}) {
    return new Promise((resolve, reject) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
          reject(new Error('Extension context invalidated'));
          return;
        }
        chrome.runtime.sendMessage({ action, data }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          if (response && response.error) {
            reject(new Error(response.error));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  },

  /**
   * Send a message to a specific tab's content script.
   * @param {number} tabId  - Chrome tab ID
   * @param {string} action - Message action type
   * @param {Object} data   - Payload data
   * @returns {Promise<Object>} Response from content script
   */
  sendToContent(tabId, action, data = {}) {
    return new Promise((resolve, reject) => {
      try {
        if (typeof chrome === 'undefined' || !chrome.runtime || !chrome.runtime.id) {
          reject(new Error('Extension context invalidated'));
          return;
        }
        chrome.tabs.sendMessage(tabId, { action, data }, (response) => {
          if (chrome.runtime.lastError) {
            reject(new Error(chrome.runtime.lastError.message));
            return;
          }
          resolve(response);
        });
      } catch (err) {
        reject(err);
      }
    });
  },

  /**
   * Listen for messages and call handler.
   * Handler receives (action, data, sendResponse) and should return true
   * if it will call sendResponse asynchronously.
   * @param {Function} handler
   */
  onMessage(handler) {
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      const { action, data } = message;
      return handler(action, data, sendResponse, sender);
    });
  },
};

if (typeof window !== 'undefined') {
  window.YTQD_Messaging = YTQD_Messaging;
}
