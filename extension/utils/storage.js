/**
 * YT Quick Download — Chrome Storage Helpers
 * Persistent storage for download history, settings, and preferences.
 */

/* global chrome, window, YTQD_CONSTANTS */

const YTQD_Storage = {
  // ──────────────────────────────────────────
  // Low-level helpers
  // ──────────────────────────────────────────

  /**
   * Get value(s) from chrome.storage.local.
   * @param {string|string[]} keys
   * @returns {Promise<Object>}
   */
  get(keys) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.get(keys, (result) => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve(result);
        }
      });
    });
  },

  /**
   * Set value(s) in chrome.storage.local.
   * @param {Object} items
   * @returns {Promise<void>}
   */
  set(items) {
    return new Promise((resolve, reject) => {
      chrome.storage.local.set(items, () => {
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
        } else {
          resolve();
        }
      });
    });
  },

  // ──────────────────────────────────────────
  // Download History
  // ──────────────────────────────────────────

  /**
   * Get full download history array.
   * @returns {Promise<Array>}
   */
  async getHistory() {
    const { ytqd_history } = await this.get('ytqd_history');
    return ytqd_history || [];
  },

  /**
   * Add a download entry to history.
   * @param {Object} entry - { videoId, title, quality, format, size, timestamp, status }
   */
  async addToHistory(entry) {
    const history = await this.getHistory();
    const maxHistory = (typeof YTQD_CONSTANTS !== 'undefined')
      ? YTQD_CONSTANTS.MAX_HISTORY
      : 100;

    history.unshift({
      ...entry,
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      timestamp: Date.now(),
    });

    // Trim to max history size
    if (history.length > maxHistory) {
      history.length = maxHistory;
    }

    await this.set({ ytqd_history: history });
  },

  /**
   * Clear all download history.
   */
  async clearHistory() {
    await this.set({ ytqd_history: [] });
  },

  // ──────────────────────────────────────────
  // Settings / Preferences
  // ──────────────────────────────────────────

  /**
   * Get user settings.
   * @returns {Promise<Object>}
   */
  async getSettings() {
    const { ytqd_settings } = await this.get('ytqd_settings');
    return {
      preferredQuality: '1080p',
      preferredFormat: 'mp4',
      backendUrl: 'http://localhost:3000/api',
      showToastNotifications: true,
      autoSelectBestQuality: false,
      ...ytqd_settings,
    };
  },

  /**
   * Update user settings (partial update).
   * @param {Object} updates - Key-value pairs to update
   */
  async updateSettings(updates) {
    const current = await this.getSettings();
    await this.set({
      ytqd_settings: { ...current, ...updates },
    });
  },

  /**
   * Get the last selected quality for quick access.
   * @returns {Promise<string>}
   */
  async getPreferredQuality() {
    const settings = await this.getSettings();
    return settings.preferredQuality;
  },

  /**
   * Save the last selected quality.
   * @param {string} quality
   */
  async setPreferredQuality(quality) {
    await this.updateSettings({ preferredQuality: quality });
  },

  // ──────────────────────────────────────────
  // Active Downloads Tracking
  // ──────────────────────────────────────────

  /**
   * Get active (in-progress) downloads.
   * @returns {Promise<Object>} Map of downloadId → download info
   */
  async getActiveDownloads() {
    const { ytqd_active } = await this.get('ytqd_active');
    return ytqd_active || {};
  },

  /**
   * Track a new active download.
   * @param {number} downloadId - Chrome download ID
   * @param {Object} info       - { videoId, title, quality, format }
   */
  async addActiveDownload(downloadId, info) {
    const active = await this.getActiveDownloads();
    active[downloadId] = { ...info, startTime: Date.now(), progress: 0 };
    await this.set({ ytqd_active: active });
  },

  /**
   * Update progress for an active download.
   * @param {number} downloadId
   * @param {number} progress - 0–100
   */
  async updateDownloadProgress(downloadId, progress) {
    const active = await this.getActiveDownloads();
    if (active[downloadId]) {
      active[downloadId].progress = progress;
      await this.set({ ytqd_active: active });
    }
  },

  /**
   * Remove a download from active tracking.
   * @param {number} downloadId
   */
  async removeActiveDownload(downloadId) {
    const active = await this.getActiveDownloads();
    delete active[downloadId];
    await this.set({ ytqd_active: active });
  },
};

if (typeof window !== 'undefined') {
  window.YTQD_Storage = YTQD_Storage;
}
