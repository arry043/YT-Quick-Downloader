/**
 * YT Quick Download — Background Service Worker (Manifest V3)
 */

/* global chrome */

const API_BASE = 'http://localhost:3000/api';
const MSG = {
  FETCH_FORMATS:     'FETCH_FORMATS',
  START_DOWNLOAD:    'START_DOWNLOAD',
  DOWNLOAD_PROGRESS: 'DOWNLOAD_PROGRESS',
  DOWNLOAD_COMPLETE: 'DOWNLOAD_COMPLETE',
  DOWNLOAD_ERROR:    'DOWNLOAD_ERROR',
  GET_ACTIVE_DOWNLOADS: 'GET_ACTIVE_DOWNLOADS',
  GET_HISTORY:       'GET_HISTORY',
  CLEAR_HISTORY:     'CLEAR_HISTORY',
  GET_SETTINGS:      'GET_SETTINGS',
  UPDATE_SETTINGS:   'UPDATE_SETTINGS',
  GET_CURRENT_VIDEO: 'GET_CURRENT_VIDEO',
  OPEN_MODAL:        'OPEN_MODAL',
  FETCH_FILESIZE:    'FETCH_FILESIZE',
};

// ── Helpers ──

async function getSettings() {
  return new Promise((resolve) => {
    chrome.storage.local.get('ytqd_settings', (result) => {
      resolve({
        preferredQuality: '1080p',
        preferredFormat: 'mp4',
        backendUrl: API_BASE,
        showToastNotifications: true,
        ...(result.ytqd_settings || {}),
      });
    });
  });
}

async function getApiBase() {
  const settings = await getSettings();
  return settings.backendUrl || API_BASE;
}

async function apiRequest(path, options = {}) {
  const base = await getApiBase();
  const url = `${base}${path}`;
  const response = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  if (!response.ok) {
    const err = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(err.error || `API error: ${response.status}`);
  }
  return response.json();
}

// ── Storage helpers ──

function storageGet(keys) {
  return new Promise((resolve) => chrome.storage.local.get(keys, resolve));
}

function storageSet(items) {
  return new Promise((resolve) => chrome.storage.local.set(items, resolve));
}

async function getHistory() {
  const { ytqd_history } = await storageGet('ytqd_history');
  return ytqd_history || [];
}

async function addToHistory(entry) {
  const history = await getHistory();
  history.unshift({
    ...entry,
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
    timestamp: Date.now(),
  });
  if (history.length > 100) history.length = 100;
  await storageSet({ ytqd_history: history });
}

async function addActiveDownload(downloadId, info) {
  const { ytqd_active } = await storageGet('ytqd_active');
  const active = ytqd_active || {};
  active[downloadId] = {
    ...info,
    downloadId,
    startTime: Date.now(),
    progress: 0,
    bytesReceived: 0,
    totalBytes: 0,
    speedBps: 0,
    etaSeconds: null,
    state: 'in_progress',
  };
  await storageSet({ ytqd_active: active });
}

async function removeActiveDownload(downloadId) {
  const { ytqd_active } = await storageGet('ytqd_active');
  const active = ytqd_active || {};
  delete active[downloadId];
  await storageSet({ ytqd_active: active });
  progressSamplesByDownloadId.delete(Number(downloadId));
}

function extractBaseName(filename) {
  if (!filename) return '';
  const normalized = String(filename).replace(/\\/g, '/');
  const parts = normalized.split('/');
  return parts[parts.length - 1] || '';
}

function downloadsSearch(query) {
  return new Promise((resolve, reject) => {
    chrome.downloads.search(query, (items) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve(items || []);
    });
  });
}

function sendMessageToTab(tabId, action, data) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { action, data }, () => {
    // Ignore delivery errors (tab might be gone or no content script on page).
    void chrome.runtime.lastError;
  });
}

function calculateSpeed(downloadId, bytesReceived) {
  const now = Date.now();
  const previous = progressSamplesByDownloadId.get(downloadId);
  let speedBps = 0;

  if (previous && now > previous.timeMs && bytesReceived >= previous.bytesReceived) {
    const bytesDelta = bytesReceived - previous.bytesReceived;
    const secondsDelta = (now - previous.timeMs) / 1000;
    if (secondsDelta > 0) {
      speedBps = bytesDelta / secondsDelta;
    }
  }

  progressSamplesByDownloadId.set(downloadId, { bytesReceived, timeMs: now });
  return speedBps;
}

function buildDownloadProgress(downloadId, info, item) {
  const bytesReceived = Math.max(0, Number(item?.bytesReceived || info?.bytesReceived || 0));
  const rawTotalBytes = Number(item?.totalBytes || info?.totalBytes || 0);
  const totalBytes = rawTotalBytes > 0 ? rawTotalBytes : 0;

  let progress = Number(info?.progress || 0);
  if (totalBytes > 0) {
    progress = Math.min(100, Math.max(0, (bytesReceived / totalBytes) * 100));
  }

  const instantSpeed = calculateSpeed(downloadId, bytesReceived);
  const speedBps = instantSpeed > 0 ? instantSpeed : Number(info?.speedBps || 0);
  const etaSeconds = speedBps > 0 && totalBytes > bytesReceived
    ? Math.ceil((totalBytes - bytesReceived) / speedBps)
    : null;

  const state = item?.state || info?.state || 'in_progress';
  const filename = extractBaseName(item?.filename) || info?.filename || '';

  return {
    downloadId,
    videoId: info?.videoId || '',
    title: info?.title || filename || 'Video',
    quality: info?.quality || '—',
    format: info?.format || '',
    type: info?.type || 'video',
    tabId: info?.tabId || null,
    filename,
    bytesReceived,
    totalBytes,
    progress,
    speedBps,
    etaSeconds,
    state,
    startTime: info?.startTime || Date.now(),
  };
}

function notifyProgressUpdate(info, progress) {
  if (!info || !progress) return;
  sendMessageToTab(info.tabId, MSG.DOWNLOAD_PROGRESS, { downloads: [progress] });
}

function extractDownloadFingerprint(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const videoId = parts[parts.length - 1] || '';
    if (!videoId) return '';
    const params = parsed.searchParams;
    const formatId = params.get('formatId') || '';
    const type = params.get('type') || '';
    const quality = params.get('quality') || '';
    return `${videoId}|${formatId}|${type}|${quality}`;
  } catch {
    return '';
  }
}

function urlsMatch(urlStr1, urlStr2) {
  if (!urlStr1 || !urlStr2) return false;
  try {
    const u1 = new URL(urlStr1);
    const u2 = new URL(urlStr2);
    
    // Compare pathname (normalize by ignoring leading/trailing slashes and lowercasing)
    const p1 = u1.pathname.replace(/^\/|\/$/g, '').toLowerCase();
    const p2 = u2.pathname.replace(/^\/|\/$/g, '').toLowerCase();
    if (p1 !== p2) {
      // If full pathname doesn't match, check if both are video downloads and have the same videoId
      const isDl1 = p1.includes('video/download');
      const isDl2 = p2.includes('video/download');
      if (!isDl1 || !isDl2) return false;
    }

    // Compare videoId from pathname
    const parts1 = u1.pathname.split('/').filter(Boolean);
    const parts2 = u2.pathname.split('/').filter(Boolean);
    const vid1 = parts1[parts1.length - 1];
    const vid2 = parts2[parts2.length - 1];
    if (vid1 !== vid2) return false;

    // Compare formatId and type search parameters
    if (u1.searchParams.get('formatId') !== u2.searchParams.get('formatId')) return false;
    if (u1.searchParams.get('type') !== u2.searchParams.get('type')) return false;
    
    return true;
  } catch {
    return false;
  }
}

function findPendingVideoMatch(item) {
  if (!item) return null;

  // 1. Try highly robust URL structural matching
  for (const [key, info] of pendingDownloadByUrl.entries()) {
    if (urlsMatch(item.url, key) || urlsMatch(item.finalUrl, key) || urlsMatch(item.url, info.downloadUrl) || urlsMatch(item.finalUrl, info.downloadUrl)) {
      return { key, info };
    }
  }

  // 2. Fallback to direct string matching
  if (item.url && pendingDownloadByUrl.has(item.url)) {
    return { key: item.url, info: pendingDownloadByUrl.get(item.url) };
  }

  if (item.finalUrl && pendingDownloadByUrl.has(item.finalUrl)) {
    return { key: item.finalUrl, info: pendingDownloadByUrl.get(item.finalUrl) };
  }

  // 3. Fallback to fingerprint comparison
  const fingerprints = [
    extractDownloadFingerprint(item.url),
    extractDownloadFingerprint(item.finalUrl),
  ].filter(Boolean);

  if (fingerprints.length > 0) {
    for (const [key, info] of pendingDownloadByUrl.entries()) {
      if (fingerprints.includes(info.fingerprint)) {
        return { key, info };
      }
    }
  }

  // 4. Fallback to single pending item if it looks like a backend download
  const values = [...pendingDownloadByUrl.entries()];
  const looksLikeBackendDownload =
    String(item.url || '').includes('/video/download/')
    || String(item.finalUrl || '').includes('/video/download/');

  if (values.length === 1 && looksLikeBackendDownload) {
    const [key, info] = values[0];
    return { key, info };
  }

  return null;
}

async function handleGetActiveDownloads() {
  const { ytqd_active } = await storageGet('ytqd_active');
  const active = ytqd_active || {};
  const ids = Object.keys(active).map((id) => Number(id)).filter((id) => Number.isFinite(id));

  let liveDownloads = [];
  if (ids.length > 0) {
    const itemLists = await Promise.all(ids.map((id) => downloadsSearch({ id })));
    const itemById = new Map();
    itemLists.forEach((list) => {
      if (!Array.isArray(list)) return;
      list.forEach((item) => itemById.set(Number(item.id), item));
    });
    liveDownloads = ids.map((id) => buildDownloadProgress(id, active[id], itemById.get(id)));
  }

  const pending = [...pendingDownloadByUrl.values()]
    .sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0))
    .map((info, index) => ({
      downloadId: info.downloadId || `pending-${info.createdAt || Date.now()}-${index}`,
      videoId: info.videoId || '',
      title: info.title || 'Preparing video...',
      quality: info.quality || 'video',
      format: info.format || '',
      type: info.type || 'video',
      tabId: info.tabId || null,
      filename: '',
      bytesReceived: 0,
      totalBytes: 0,
      progress: info.progress !== undefined ? info.progress : 0,
      speedBps: 0,
      etaSeconds: null,
      state: 'in_progress',
      startTime: info.createdAt || Date.now(),
    }));

  return { downloads: [...liveDownloads, ...pending] };
}

// ── Format Cache ──
const formatCache = new Map();
const CACHE_TTL = 5 * 60 * 1000;
const pendingDownloadByUrl = new Map();
const PENDING_DOWNLOAD_TTL = 2 * 60 * 1000;
const progressSamplesByDownloadId = new Map();

// ── Message Handler ──

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { action, data } = message;

  switch (action) {
    case MSG.FETCH_FORMATS:
      handleFetchFormats(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.START_DOWNLOAD:
      handleStartDownload(data, sender.tab?.id).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.GET_HISTORY:
      getHistory().then((history) => sendResponse({ history }));
      return true;

    case MSG.GET_ACTIVE_DOWNLOADS:
      handleGetActiveDownloads().then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.CLEAR_HISTORY:
      storageSet({ ytqd_history: [] }).then(() => sendResponse({ ok: true }));
      return true;

    case MSG.GET_SETTINGS:
      getSettings().then((settings) => sendResponse({ settings }));
      return true;

    case MSG.UPDATE_SETTINGS:
      getSettings().then((current) => {
        const updated = { ...current, ...data };
        return storageSet({ ytqd_settings: updated });
      }).then(() => sendResponse({ ok: true }));
      return true;

    case MSG.FETCH_FILESIZE:
      handleFetchFilesize(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    default:
      sendResponse({ error: 'Unknown action' });
      return false;
  }
});

// ── Fetch Formats ──

async function handleFetchFormats({ videoId }) {
  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Invalid video ID');
  }

  const cached = formatCache.get(videoId);
  if (cached && Date.now() - cached.time < CACHE_TTL) {
    return cached.data;
  }

  const result = await apiRequest(`/video/formats/${videoId}`);
  formatCache.set(videoId, { data: result, time: Date.now() });

  if (formatCache.size > 20) {
    const oldest = [...formatCache.entries()].sort((a, b) => a[1].time - b[1].time);
    for (let i = 0; i < oldest.length - 10; i++) {
      formatCache.delete(oldest[i][0]);
    }
  }

  return result;
}

// ── Start Download ──

async function handleStartDownload(data, tabId) {
  const { videoId, formatId, quality, ext, title, type } = data;

  if (!videoId || !/^[a-zA-Z0-9_-]{11}$/.test(videoId)) {
    throw new Error('Invalid video ID');
  }

  const base = await getApiBase();

  // Build a clean filename: "Video Title - 1080p.mp4" or "Video Title - 320kbps.mp3"
  const safeTitle = (title || 'video')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);

  const qualitySuffix = quality || type || 'download';
  const fileExt = type === 'audio' ? 'mp3' : (ext || 'mp4');
  const filename = `${safeTitle} - ${qualitySuffix}.${fileExt}`;

  // Build download URL — include ALL params the backend needs
  const params = new URLSearchParams({
    formatId: formatId || '',
    type: type || 'video',
    quality: quality || '',
    title: title || '',
  });
  const downloadUrl = `${base}/video/download/${videoId}?${params.toString()}`;

  const trackingInfo = {
    videoId,
    title: safeTitle,
    quality: qualitySuffix,
    format: fileExt,
    type: type || 'video',
    tabId: tabId || null,
  };

  // Register in pendingDownloadByUrl immediately so client-side GET_ACTIVE_DOWNLOADS returns it
  const pendingId = `pending-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
  pendingDownloadByUrl.set(downloadUrl, {
    ...trackingInfo,
    downloadId: pendingId,
    downloadUrl,
    fingerprint: extractDownloadFingerprint(downloadUrl),
    createdAt: Date.now(),
    progress: 5,
  });

  // Preferred: direct downloads API. For heavy video processing fallback to helper tab if needed.
  if ((type || 'video') === 'video') {
    try {
      const downloadId = await startTrackedDownload(downloadUrl, filename, trackingInfo, 60000);
      pendingDownloadByUrl.delete(downloadUrl);
      return { ok: true, downloadId, method: 'downloads' };
    } catch (err) {
      pendingDownloadByUrl.delete(downloadUrl);
      console.warn('[YTQD] Direct video download start failed, using helper tab fallback:', err.message);
      await startVideoDownloadViaTab(downloadUrl, trackingInfo);
      return { ok: true, method: 'tab-fallback' };
    }
  }

  try {
    const downloadId = await startTrackedDownload(downloadUrl, filename, trackingInfo, 15000);
    pendingDownloadByUrl.delete(downloadUrl);
    return { ok: true, downloadId, method: 'downloads' };
  } catch (err) {
    pendingDownloadByUrl.delete(downloadUrl);
    throw err;
  }
}

async function startTrackedDownload(downloadUrl, filename, trackingInfo, timeoutMs) {
  const downloadId = await startDownloadWithTimeout(downloadUrl, filename, timeoutMs);
  await addActiveDownload(downloadId, {
    ...trackingInfo,
    filename,
  });

  try {
    const [item] = await downloadsSearch({ id: downloadId });
    const progress = buildDownloadProgress(downloadId, {
      ...trackingInfo,
      filename,
      downloadId,
      startTime: Date.now(),
      state: 'in_progress',
    }, item);
    notifyProgressUpdate(trackingInfo, progress);
  } catch (err) {
    console.warn('[YTQD] Could not fetch initial download stats:', err.message);
  }

  return downloadId;
}

function startDownloadWithTimeout(url, filename, timeoutMs) {
  return new Promise((resolve, reject) => {
    let done = false;
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error('Download start timeout'));
    }, timeoutMs);

    chrome.downloads.download(
      {
        url,
        filename,
        saveAs: false,
        conflictAction: 'uniquify',
      },
      (id) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (chrome.runtime.lastError) {
          reject(new Error(chrome.runtime.lastError.message));
          return;
        }
        if (typeof id !== 'number') {
          reject(new Error('Failed to start Chrome download.'));
          return;
        }
        resolve(id);
      }
    );
  });
}

async function startVideoDownloadViaTab(downloadUrl, trackingInfo) {
  pendingDownloadByUrl.set(downloadUrl, {
    ...trackingInfo,
    downloadUrl,
    fingerprint: extractDownloadFingerprint(downloadUrl),
    createdAt: Date.now(),
    helperTabId: null,
  });

  // Remove stale pending mappings to avoid memory growth across long sessions.
  const now = Date.now();
  for (const [url, info] of pendingDownloadByUrl.entries()) {
    if (!info.createdAt || now - info.createdAt > PENDING_DOWNLOAD_TTL) {
      pendingDownloadByUrl.delete(url);
    }
  }

  await new Promise((resolve, reject) => {
    chrome.tabs.create({ url: downloadUrl, active: false }, (tab) => {
      if (chrome.runtime.lastError) {
        pendingDownloadByUrl.delete(downloadUrl);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      if (tab && typeof tab.id === 'number') {
        const current = pendingDownloadByUrl.get(downloadUrl);
        if (current) {
          current.helperTabId = tab.id;
          pendingDownloadByUrl.set(downloadUrl, current);
        }

        // Safety cleanup: if no download item is created within TTL, remove stale helper tab.
        setTimeout(() => {
          const pending = pendingDownloadByUrl.get(downloadUrl);
          if (pending && pending.helperTabId === tab.id) {
            pendingDownloadByUrl.delete(downloadUrl);
            chrome.tabs.remove(tab.id, () => {
              void chrome.runtime.lastError;
            });
          }
        }, PENDING_DOWNLOAD_TTL);
      }
      resolve();
    });
  });
}

chrome.downloads.onCreated.addListener(async (item) => {
  const matched = findPendingVideoMatch(item);
  if (!matched) return;

  const { key, info: match } = matched;
  pendingDownloadByUrl.delete(key);
  try {
    await addActiveDownload(item.id, {
      ...match,
      filename: extractBaseName(item.filename || ''),
    });

    const progress = buildDownloadProgress(item.id, {
      ...match,
      filename: extractBaseName(item.filename || ''),
      downloadId: item.id,
      state: item.state || 'in_progress',
      startTime: Date.now(),
    }, item);
    notifyProgressUpdate(match, progress);

    if (typeof match.helperTabId === 'number') {
      chrome.tabs.remove(match.helperTabId, () => {
        // Ignore tab-close errors (tab may already be gone).
        void chrome.runtime.lastError;
      });
    }
  } catch (err) {
    console.warn('[YTQD] Failed to bind fallback-created video download to tracker:', err.message);
  }
});

// ── Download Progress Tracking ──

chrome.downloads.onChanged.addListener(async (delta) => {
  const { ytqd_active } = await storageGet('ytqd_active');
  const active = ytqd_active || {};
  const downloadId = Number(delta.id);
  const info = active[downloadId];

  if (!info) return;

  let item;
  try {
    const items = await downloadsSearch({ id: downloadId });
    item = items[0];
  } catch {
    item = undefined;
  }

  const progress = buildDownloadProgress(downloadId, info, item);
  active[downloadId] = {
    ...info,
    filename: progress.filename || info.filename || '',
    bytesReceived: progress.bytesReceived,
    totalBytes: progress.totalBytes,
    progress: progress.progress,
    speedBps: progress.speedBps,
    etaSeconds: progress.etaSeconds,
    state: progress.state,
  };
  await storageSet({ ytqd_active: active });
  notifyProgressUpdate(info, progress);

  const finalState = delta.state?.current || progress.state;
  if (finalState === 'complete') {
    await addToHistory({
      videoId: info.videoId,
      title: info.title,
      quality: info.quality,
      format: info.format,
      status: 'complete',
      size: progress.totalBytes || undefined,
    });
    await removeActiveDownload(downloadId);
    sendMessageToTab(info.tabId, MSG.DOWNLOAD_COMPLETE, {
      filename: info.title,
      quality: info.quality,
    });
    return;
  }

  if (finalState === 'interrupted') {
    await addToHistory({
      videoId: info.videoId,
      title: info.title,
      quality: info.quality,
      format: info.format,
      status: 'failed',
      error: delta.error?.current,
    });
    await removeActiveDownload(downloadId);
    sendMessageToTab(info.tabId, MSG.DOWNLOAD_ERROR, {
      error: `Download interrupted: ${delta.error?.current || 'unknown'}`,
    });
  }
});

// ── Keyboard Shortcut ──

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'download-video') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && tab.url?.includes('youtube.com/watch')) {
      chrome.tabs.sendMessage(tab.id, { action: MSG.OPEN_MODAL, data: {} });
    }
  }
});

// ── Extension Install ──

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('[YTQD] Extension installed');
    storageSet({
      ytqd_settings: {
        preferredQuality: '1080p',
        preferredFormat: 'mp4',
        backendUrl: API_BASE,
        showToastNotifications: true,
      },
      ytqd_history: [],
      ytqd_active: {},
    });
  }
});

// ── Fetch exact format filesize ──

async function handleFetchFilesize({ videoId, formatId }) {
  if (!videoId || !formatId) {
    throw new Error('Invalid parameters');
  }
  return apiRequest(`/video/filesize/${videoId}/${formatId}`);
}

console.log('[YTQD] Service worker loaded');
