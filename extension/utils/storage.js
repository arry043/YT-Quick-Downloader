/**
 * YT Quick Download — Chrome Storage Helpers
 * Persistent storage for download history, settings, and preferences.
 */

/* global chrome, globalThis, YTQD_CONSTANTS */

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
  // Download History (client-owned, keyed by clientId)
  // ──────────────────────────────────────────

  /**
   * Get full download history array (newest first).
   * Migrates legacy `ytqd_history` entries if `downloadHistory` is absent.
   * @returns {Promise<Array>}
   */
  async getHistory() {
    const data = await this.get(['downloadHistory', 'ytqd_history']);
    if (Array.isArray(data.downloadHistory)) {
      return data.downloadHistory;
    }
    if (Array.isArray(data.ytqd_history) && data.ytqd_history.length > 0) {
      const migrated = data.ytqd_history.map((item) => ({
        clientId: item.clientId || item.id || `ytqd_${item.timestamp || Date.now()}_legacy`,
        chromeDownloadId: item.chromeDownloadId ?? null,
        videoId: item.videoId || '',
        formatId: item.formatId || '',
        type: item.type || 'video',
        quality: item.quality || '—',
        ext: item.ext || item.format || 'mp4',
        title: item.title || 'Video',
        status: item.status === 'complete' ? 'completed' : (item.status || 'completed'),
        bytesReceived: Number(item.bytesReceived || item.size || 0),
        totalBytes: Number(item.totalBytes || item.size || 0),
        progress: item.status === 'complete' ? 100 : Number(item.progress || 0),
        speed: Number(item.speed || 0),
        eta: item.eta ?? null,
        error: item.error || null,
        createdAt: item.createdAt || item.timestamp || Date.now(),
        updatedAt: item.updatedAt || item.timestamp || Date.now(),
      }));
      await this.set({ downloadHistory: migrated });
      return migrated;
    }
    return [];
  },

  /**
   * Upsert a history record in place by clientId (or chromeDownloadId).
   * Never stores raw download URLs or API keys.
   * @param {Object} patch
   * @returns {Promise<Array>} Updated history array
   */
  async upsertHistoryRecord(patch) {
    const history = await this.getHistory();
    const maxHistory = (typeof YTQD_CONSTANTS !== 'undefined')
      ? YTQD_CONSTANTS.MAX_HISTORY
      : 100;
    const now = Date.now();

    const idx = history.findIndex((item) => {
      if (patch.clientId && item.clientId === patch.clientId) return true;
      if (
        typeof patch.chromeDownloadId === 'number'
        && item.chromeDownloadId === patch.chromeDownloadId
      ) {
        return true;
      }
      return false;
    });

    if (idx !== -1) {
      const existing = history[idx];
      history[idx] = {
        ...existing,
        ...patch,
        clientId: existing.clientId || patch.clientId,
        createdAt: existing.createdAt || patch.createdAt || now,
        updatedAt: now,
      };
    } else {
      const clientId = patch.clientId || (
        typeof YTQD_CONSTANTS !== 'undefined'
          ? YTQD_CONSTANTS.generateClientId()
          : `ytqd_${now}_${Math.random().toString(36).slice(2, 8)}`
      );
      history.unshift({
        clientId,
        chromeDownloadId: null,
        videoId: '',
        formatId: '',
        type: 'video',
        quality: '—',
        ext: 'mp4',
        title: 'Video',
        status: 'preparing',
        bytesReceived: 0,
        totalBytes: 0,
        progress: 0,
        speed: 0,
        eta: null,
        error: null,
        ...patch,
        createdAt: patch.createdAt || now,
        updatedAt: now,
      });
    }

    if (history.length > maxHistory) {
      history.length = maxHistory;
    }

    await this.set({ downloadHistory: history });
    return history;
  },

  /**
   * Find a single history record by clientId or chromeDownloadId.
   */
  async findHistoryRecord({ clientId, chromeDownloadId } = {}) {
    const history = await this.getHistory();
    return history.find((item) => {
      if (clientId && item.clientId === clientId) return true;
      if (typeof chromeDownloadId === 'number' && item.chromeDownloadId === chromeDownloadId) return true;
      return false;
    }) || null;
  },

  /**
   * Add a download entry to history (wrapper over upsertHistoryRecord).
   */
  async addToHistory(entry) {
    return this.upsertHistoryRecord(entry);
  },

  /**
   * Clear all download history.
   */
  async clearHistory() {
    await this.set({ downloadHistory: [], ytqd_history: [] });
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
      backendUrl: (typeof YTQD_CONSTANTS !== 'undefined' ? YTQD_CONSTANTS.API_BASE_URL : 'http://localhost:3000/api'),
      apiKey: '',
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

if (typeof globalThis !== 'undefined') {
  globalThis.YTQD_Storage = YTQD_Storage;
}
