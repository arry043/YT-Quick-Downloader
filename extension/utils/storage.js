/**
 * YT Quick Download — Chrome Storage Helpers
 * Persistent storage for client-owned download history, settings, and preferences.
 * Uses a serialized write queue to prevent concurrent read-modify-write races.
 */

/* global chrome, globalThis, YTQD_CONSTANTS */

let _historyWriteChain = Promise.resolve();
let _activeWriteChain = Promise.resolve();
let _settingsWriteChain = Promise.resolve();

function serializeHistoryOp(fn) {
  const next = _historyWriteChain.then(fn, fn);
  _historyWriteChain = next.catch(() => {});
  return next;
}

function serializeActiveOp(fn) {
  const next = _activeWriteChain.then(fn, fn);
  _activeWriteChain = next.catch(() => {});
  return next;
}

function serializeSettingsOp(fn) {
  const next = _settingsWriteChain.then(fn, fn);
  _settingsWriteChain = next.catch(() => {});
  return next;
}

const ACTIVE_STATUSES = new Set(['preparing', 'downloading', 'paused']);
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'cancelled']);

function sanitizeHistoryPatch(patch) {
  if (!patch || typeof patch !== 'object') return {};
  const copy = { ...patch };
  // Never persist credentials, tickets, signed URLs, or server paths
  delete copy.apiKey;
  delete copy.ticket;
  delete copy.cancelToken;
  delete copy.headers;
  delete copy.downloadUrl;
  delete copy.url;
  delete copy.finalUrl;
  delete copy.tempDir;
  return copy;
}

const YTQD_Storage = {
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

  /**
   * Get full download history array (newest first).
   * Migrates legacy `ytqd_history` entries if `downloadHistory` is absent.
   */
  async getHistory() {
    const data = await this.get(['downloadHistory', 'ytqd_history']);
    if (Array.isArray(data.downloadHistory)) {
      return data.downloadHistory;
    }
    if (Array.isArray(data.ytqd_history) && data.ytqd_history.length > 0) {
      const migrated = data.ytqd_history.map((item) => ({
        clientId: item.clientId || item.id || `ytqd_${item.timestamp || Date.now()}_legacy`,
        attemptId: item.attemptId || `att_${item.timestamp || Date.now()}_legacy`,
        chromeDownloadId: item.chromeDownloadId ?? null,
        videoId: item.videoId || '',
        title: item.title || 'Video',
        thumbnail: item.thumbnail || '',
        formatId: item.formatId || '',
        quality: item.quality || '—',
        type: item.type || 'video',
        ext: item.ext || item.format || 'mp4',
        filename: item.filename || '',
        status: item.status === 'complete' ? 'completed' : (item.status || 'completed'),
        bytesReceived: Number(item.bytesReceived || item.size || 0),
        totalBytes: Number(item.totalBytes || item.size || 0),
        progress: item.status === 'complete' ? 100 : (item.progress ?? null),
        speed: Number(item.speed || 0),
        eta: item.eta ?? null,
        createdAt: item.createdAt || item.timestamp || Date.now(),
        startedAt: item.startedAt || item.createdAt || item.timestamp || null,
        updatedAt: item.updatedAt || item.timestamp || Date.now(),
        completedAt: item.completedAt || null,
        error: item.error || null,
      }));
      await this.set({ downloadHistory: migrated });
      return migrated;
    }
    return [];
  },

  /**
   * Upsert a history record in place by clientId (or chromeDownloadId).
   * Serialized to prevent concurrent read-modify-write races.
   * Enforces state transition guards and never evicts active downloads.
   */
  upsertHistoryRecord(rawPatch) {
    return serializeHistoryOp(async () => {
      const patch = sanitizeHistoryPatch(rawPatch);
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
        const sameAttempt = !patch.attemptId || !existing.attemptId || patch.attemptId === existing.attemptId;

        // Guard against stale/late callbacks reverting terminal states for the same attempt
        if (sameAttempt && TERMINAL_STATUSES.has(existing.status) && ACTIVE_STATUSES.has(patch.status)) {
          return history;
        }

        // Prevent a failed previous attempt from overwriting a newer attempt
        if (patch.attemptId && existing.attemptId && patch.attemptId !== existing.attemptId && patch.status === 'failed' && existing.status === 'completed') {
          return history;
        }

        history[idx] = {
          ...existing,
          ...patch,
          clientId: existing.clientId || patch.clientId,
          attemptId: patch.attemptId || existing.attemptId || '',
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
          attemptId: patch.attemptId || '',
          chromeDownloadId: null,
          videoId: '',
          title: 'Video',
          thumbnail: '',
          formatId: '',
          quality: '—',
          type: 'video',
          ext: 'mp4',
          filename: '',
          status: 'preparing',
          bytesReceived: 0,
          totalBytes: 0,
          progress: null,
          speed: 0,
          eta: null,
          createdAt: patch.createdAt || now,
          startedAt: null,
          updatedAt: now,
          completedAt: null,
          error: null,
          ...patch,
        });
      }

      // Enforce MAX_HISTORY without ever evicting active downloads
      if (history.length > maxHistory) {
        for (let i = history.length - 1; i >= 0 && history.length > maxHistory; i--) {
          if (!ACTIVE_STATUSES.has(history[i].status)) {
            history.splice(i, 1);
          }
        }
      }

      await this.set({ downloadHistory: history });
      return history;
    });
  },

  removeHistoryRecord(clientId) {
    return serializeHistoryOp(async () => {
      if (!clientId) return this.getHistory();
      const history = await this.getHistory();
      const filtered = history.filter((item) => item.clientId !== clientId);
      await this.set({ downloadHistory: filtered });
      return filtered;
    });
  },

  async findHistoryRecord({ clientId, chromeDownloadId } = {}) {
    const history = await this.getHistory();
    return history.find((item) => {
      if (clientId && item.clientId === clientId) return true;
      if (typeof chromeDownloadId === 'number' && item.chromeDownloadId === chromeDownloadId) return true;
      return false;
    }) || null;
  },

  async addToHistory(entry) {
    return this.upsertHistoryRecord(entry);
  },

  clearHistory() {
    return serializeHistoryOp(async () => {
      // Preserve active downloads when clearing history
      const history = await this.getHistory();
      const activeOnly = history.filter((item) => ACTIVE_STATUSES.has(item.status));
      await this.set({ downloadHistory: activeOnly, ytqd_history: [] });
      return activeOnly;
    });
  },

  async getSettings() {
    const { ytqd_settings } = await this.get('ytqd_settings');
    return {
      preferredQuality: '1080p',
      preferredFormat: 'mp4',
      performanceMode: 'auto',
      compatibilityMode: 'original',
      conversionQuality: 'balanced',
      hardwareAcceleration: 'auto',
      deliveryMode: 'auto',
      backendUrl: (typeof YTQD_CONSTANTS !== 'undefined' ? YTQD_CONSTANTS.API_BASE_URL : 'http://localhost:3000/api'),
      apiKey: '',
      showToastNotifications: true,
      autoSelectBestQuality: false,
      ...ytqd_settings,
    };
  },

  async updateSettings(updates) {
    return serializeSettingsOp(async () => {
      const current = await this.getSettings();
      await this.set({
        ytqd_settings: { ...current, ...updates },
      });
    });
  },

  async getPreferredQuality() {
    const settings = await this.getSettings();
    return settings.preferredQuality;
  },

  async setPreferredQuality(quality) {
    await this.updateSettings({ preferredQuality: quality });
  },

  async getActiveDownloads() {
    const { ytqd_active } = await this.get('ytqd_active');
    return ytqd_active || {};
  },

  async addActiveDownload(downloadId, info) {
    return serializeActiveOp(async () => {
      const active = await this.getActiveDownloads();
      active[downloadId] = { ...sanitizeHistoryPatch(info), startTime: info.startTime || Date.now() };
      await this.set({ ytqd_active: active });
    });
  },

  async updateActiveDownload(downloadId, patch) {
    return serializeActiveOp(async () => {
      const active = await this.getActiveDownloads();
      const existing = active[downloadId];
      if (!existing) return;
      active[downloadId] = { ...existing, ...sanitizeHistoryPatch(patch) };
      await this.set({ ytqd_active: active });
    });
  },

  async removeActiveDownload(downloadId) {
    return serializeActiveOp(async () => {
      const active = await this.getActiveDownloads();
      delete active[downloadId];
      await this.set({ ytqd_active: active });
    });
  },
};

if (typeof globalThis !== 'undefined') {
  globalThis.YTQD_Storage = YTQD_Storage;
}
