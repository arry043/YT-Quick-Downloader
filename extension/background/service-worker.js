/**
 * YT Quick Download — Background Service Worker (Manifest V3)
 */

/* global chrome, importScripts, YTQD_CONSTANTS, YTQD_Storage */

importScripts('../utils/constants.js', '../utils/storage.js');

const MSG = YTQD_CONSTANTS.MSG;
const STATUS = YTQD_CONSTANTS.DOWNLOAD_STATUS;
const CACHE_TTL = YTQD_CONSTANTS.FORMAT_CACHE_TTL;
const PENDING_DOWNLOAD_TTL = 2 * 60 * 1000;
const SESSION_PENDING_KEY = 'ytqd_pending_downloads';

// Ephemeral caches (pending downloads are mirrored to chrome.storage.session)
const formatCache = new Map();
const pendingDownloadByUrl = new Map();
const progressSamplesByDownloadId = new Map();
const cancelledClientIds = new Set();

// ── Session-backed Pending Download Helpers ──

async function loadPendingMap() {
  if (chrome.storage?.session) {
    try {
      const result = await chrome.storage.session.get(SESSION_PENDING_KEY);
      const stored = result?.[SESSION_PENDING_KEY];
      if (stored && typeof stored === 'object') {
        pendingDownloadByUrl.clear();
        for (const [k, v] of Object.entries(stored)) {
          pendingDownloadByUrl.set(k, v);
        }
      }
    } catch (err) {
      console.warn('[YTQD] Failed to read chrome.storage.session:', err.message);
    }
  }
  return pendingDownloadByUrl;
}

async function savePendingMap() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({
      [SESSION_PENDING_KEY]: Object.fromEntries(pendingDownloadByUrl.entries()),
    });
  } catch (err) {
    console.warn('[YTQD] Failed to write chrome.storage.session:', err.message);
  }
}

async function setPendingDownload(url, info) {
  await loadPendingMap();
  pendingDownloadByUrl.set(url, info);
  await savePendingMap();
}

async function deletePendingDownload(url) {
  await loadPendingMap();
  if (pendingDownloadByUrl.delete(url)) {
    await savePendingMap();
  }
}

async function deletePendingByClientId(clientId) {
  if (!clientId) return null;
  await loadPendingMap();
  let removed = null;
  for (const [url, info] of pendingDownloadByUrl.entries()) {
    if (info?.clientId === clientId) {
      removed = info;
      pendingDownloadByUrl.delete(url);
    }
  }
  if (removed) {
    await savePendingMap();
  }
  return removed;
}

async function pruneStalePendingDownloads() {
  await loadPendingMap();
  const now = Date.now();
  let changed = false;
  for (const [url, info] of pendingDownloadByUrl.entries()) {
    if (!info?.createdAt || now - info.createdAt > PENDING_DOWNLOAD_TTL) {
      pendingDownloadByUrl.delete(url);
      changed = true;
    }
  }
  if (changed) {
    await savePendingMap();
  }
}

// ── Broadcast Helpers ──

function sendMessageToTab(tabId, action, data) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { action, data }, () => {
    void chrome.runtime.lastError;
  });
}

function broadcastHistoryUpdated(history) {
  // Notify extension pages (e.g., popup)
  chrome.runtime.sendMessage({ action: MSG.HISTORY_UPDATED, data: { history } }, () => {
    void chrome.runtime.lastError;
  });

  // Notify YouTube tabs so floating widget stays in sync
  chrome.tabs.query({ url: ['*://*.youtube.com/*'] }, (tabs) => {
    if (chrome.runtime.lastError || !Array.isArray(tabs)) return;
    tabs.forEach((tab) => {
      if (tab?.id) {
        sendMessageToTab(tab.id, MSG.HISTORY_UPDATED, { history });
      }
    });
  });
}

// ── API Helpers ──

async function getApiConfig() {
  const settings = await YTQD_Storage.getSettings();
  return {
    base: (settings.backendUrl || YTQD_CONSTANTS.API_BASE_URL).replace(/\/+$/, ''),
    apiKey: (settings.apiKey || '').trim(),
  };
}

async function apiRequest(path, options = {}) {
  const { base, apiKey } = await getApiConfig();
  const url = `${base}${path}`;
  const headers = {
    'Content-Type': 'application/json',
    ...(apiKey ? { 'x-api-key': apiKey } : {}),
    ...(options.headers || {}),
  };

  const response = await fetch(url, { ...options, headers });
  if (!response.ok) {
    const err = await response.json().catch(() => ({ error: response.statusText }));
    throw new Error(err.error || `API error: ${response.status}`);
  }
  return response.json();
}

// ── Download Stat Helpers ──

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

function downloadsCancel(downloadId) {
  return new Promise((resolve) => {
    chrome.downloads.cancel(downloadId, () => {
      void chrome.runtime.lastError;
      resolve();
    });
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
    clientId: info?.clientId || '',
    downloadId,
    chromeDownloadId: downloadId,
    videoId: info?.videoId || '',
    formatId: info?.formatId || '',
    title: info?.title || filename || 'Video',
    quality: info?.quality || '—',
    format: info?.format || info?.ext || '',
    type: info?.type || 'video',
    tabId: info?.tabId || null,
    filename,
    bytesReceived,
    totalBytes,
    progress,
    speedBps,
    etaSeconds,
    state,
    startTime: info?.startTime || info?.createdAt || Date.now(),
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

    const p1 = u1.pathname.replace(/^\/|\/$/g, '').toLowerCase();
    const p2 = u2.pathname.replace(/^\/|\/$/g, '').toLowerCase();
    if (p1 !== p2) {
      const isDl1 = p1.includes('video/download');
      const isDl2 = p2.includes('video/download');
      if (!isDl1 || !isDl2) return false;
    }

    const parts1 = u1.pathname.split('/').filter(Boolean);
    const parts2 = u2.pathname.split('/').filter(Boolean);
    const vid1 = parts1[parts1.length - 1];
    const vid2 = parts2[parts2.length - 1];
    if (vid1 !== vid2) return false;

    if (u1.searchParams.get('formatId') !== u2.searchParams.get('formatId')) return false;
    if (u1.searchParams.get('type') !== u2.searchParams.get('type')) return false;

    return true;
  } catch {
    return false;
  }
}

function findPendingVideoMatch(item) {
  if (!item) return null;

  for (const [key, info] of pendingDownloadByUrl.entries()) {
    if (
      urlsMatch(item.url, key)
      || urlsMatch(item.finalUrl, key)
      || urlsMatch(item.url, info.downloadUrl)
      || urlsMatch(item.finalUrl, info.downloadUrl)
    ) {
      return { key, info };
    }
  }

  if (item.url && pendingDownloadByUrl.has(item.url)) {
    return { key: item.url, info: pendingDownloadByUrl.get(item.url) };
  }

  if (item.finalUrl && pendingDownloadByUrl.has(item.finalUrl)) {
    return { key: item.finalUrl, info: pendingDownloadByUrl.get(item.finalUrl) };
  }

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
  await pruneStalePendingDownloads();

  const active = await YTQD_Storage.getActiveDownloads();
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
      clientId: info.clientId || '',
      downloadId: info.downloadId || `pending-${info.createdAt || Date.now()}-${index}`,
      chromeDownloadId: null,
      videoId: info.videoId || '',
      formatId: info.formatId || '',
      title: info.title || 'Preparing video...',
      quality: info.quality || 'video',
      format: info.format || '',
      type: info.type || 'video',
      tabId: info.tabId || null,
      filename: '',
      bytesReceived: 0,
      totalBytes: 0,
      progress: info.progress !== undefined ? info.progress : 5,
      speedBps: 0,
      etaSeconds: null,
      state: 'in_progress',
      startTime: info.createdAt || Date.now(),
    }));

  return { downloads: [...liveDownloads, ...pending] };
}

// ── Message Handler ──

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  const { action, data } = message || {};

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

    case MSG.CANCEL_DOWNLOAD:
      handleCancelDownload(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.RETRY_DOWNLOAD:
      handleRetryDownload(data, sender.tab?.id).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.GET_HISTORY:
      YTQD_Storage.getHistory().then((history) => sendResponse({ history })).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.GET_ACTIVE_DOWNLOADS:
      handleGetActiveDownloads().then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.CLEAR_HISTORY:
      YTQD_Storage.clearHistory().then(() => {
        broadcastHistoryUpdated([]);
        sendResponse({ ok: true });
      }).catch((err) => sendResponse({ error: err.message }));
      return true;

    case MSG.GET_SETTINGS:
      YTQD_Storage.getSettings().then((settings) => sendResponse({ settings })).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.UPDATE_SETTINGS:
      YTQD_Storage.updateSettings(data).then(() => sendResponse({ ok: true })).catch((err) =>
        sendResponse({ error: err.message })
      );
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
  if (!videoId || !YTQD_CONSTANTS.VIDEO_ID_REGEX.test(videoId)) {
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

// ── Start / Bind / Cancel / Retry Download ──

async function bindChromeDownload(downloadId, trackingInfo, item) {
  if (cancelledClientIds.has(trackingInfo.clientId)) {
    await downloadsCancel(downloadId);
    return;
  }

  const existingRecord = await YTQD_Storage.findHistoryRecord({
    clientId: trackingInfo.clientId,
  });
  if (existingRecord?.status === STATUS.CANCELLED) {
    await downloadsCancel(downloadId);
    return;
  }

  const filename = extractBaseName(item?.filename || '') || trackingInfo.filename || '';
  const bytesReceived = Math.max(0, Number(item?.bytesReceived || 0));
  const totalBytes = Math.max(0, Number(item?.totalBytes || 0));
  const progress = totalBytes > 0 ? Math.min(100, (bytesReceived / totalBytes) * 100) : 0;

  await YTQD_Storage.addActiveDownload(downloadId, {
    ...trackingInfo,
    filename,
    state: item?.state || 'in_progress',
    bytesReceived,
    totalBytes,
    progress,
    speedBps: 0,
    etaSeconds: null,
  });

  const history = await YTQD_Storage.upsertHistoryRecord({
    clientId: trackingInfo.clientId,
    chromeDownloadId: downloadId,
    status: STATUS.DOWNLOADING,
    bytesReceived,
    totalBytes,
    progress,
    error: null,
  });
  broadcastHistoryUpdated(history);

  const liveProgress = buildDownloadProgress(downloadId, {
    ...trackingInfo,
    filename,
    downloadId,
    startTime: trackingInfo.createdAt || Date.now(),
    state: item?.state || 'in_progress',
  }, item);
  notifyProgressUpdate(trackingInfo, liveProgress);
}

async function handleStartDownload(data, tabId) {
  const { videoId, formatId, quality, ext, title, type } = data || {};

  if (!videoId || !YTQD_CONSTANTS.VIDEO_ID_REGEX.test(videoId)) {
    throw new Error('Invalid video ID');
  }

  const clientId = data.clientId || YTQD_CONSTANTS.generateClientId();
  const { base, apiKey } = await getApiConfig();

  const safeTitle = (title || 'video')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);

  const qualitySuffix = quality || type || 'download';
  const fileExt = type === 'audio' ? 'mp3' : (ext || 'mp4');
  const filename = `${safeTitle} - ${qualitySuffix}.${fileExt}`;

  const params = new URLSearchParams({
    formatId: formatId || '',
    type: type || 'video',
    quality: quality || '',
    title: title || '',
  });
  if (apiKey) {
    params.set('apiKey', apiKey);
  }
  const downloadUrl = `${base}/video/download/${videoId}?${params.toString()}`;

  const createdAt = Date.now();
  const trackingInfo = {
    clientId,
    videoId,
    formatId: formatId || '',
    title: safeTitle,
    quality: qualitySuffix,
    format: fileExt,
    ext: fileExt,
    type: type || 'video',
    tabId: tabId || null,
    createdAt,
  };

  // 1. Instant optimistic insert in client-owned history BEFORE chrome.downloads.download
  const initialHistory = await YTQD_Storage.upsertHistoryRecord({
    clientId,
    chromeDownloadId: null,
    videoId,
    formatId: formatId || '',
    type: type || 'video',
    quality: qualitySuffix,
    ext: fileExt,
    title: safeTitle,
    status: STATUS.PREPARING,
    bytesReceived: 0,
    totalBytes: 0,
    progress: 5,
    speed: 0,
    eta: null,
    error: null,
    createdAt,
  });
  broadcastHistoryUpdated(initialHistory);

  // 2. Persist pending mapping in chrome.storage.session before starting download
  const pendingId = `pending-${createdAt}-${Math.random().toString(36).slice(2, 6)}`;
  await setPendingDownload(downloadUrl, {
    ...trackingInfo,
    downloadId: pendingId,
    downloadUrl,
    fingerprint: extractDownloadFingerprint(downloadUrl),
    progress: 5,
  });

  if ((type || 'video') === 'video') {
    try {
      const downloadId = await startTrackedDownload(downloadUrl, filename, trackingInfo, 60000);
      await deletePendingDownload(downloadUrl);
      return { ok: true, clientId, downloadId, method: 'downloads' };
    } catch (err) {
      if (cancelledClientIds.has(clientId)) {
        await deletePendingDownload(downloadUrl);
        return { ok: true, clientId, cancelled: true };
      }
      await deletePendingDownload(downloadUrl);
      console.warn('[YTQD] Direct video download start failed, using helper tab fallback:', err.message);
      try {
        await startVideoDownloadViaTab(downloadUrl, trackingInfo);
        return { ok: true, clientId, method: 'tab-fallback' };
      } catch (tabErr) {
        const failedHistory = await YTQD_Storage.upsertHistoryRecord({
          clientId,
          status: STATUS.FAILED,
          speed: 0,
          eta: null,
          error: tabErr.message || 'Download failed',
        });
        broadcastHistoryUpdated(failedHistory);
        throw tabErr;
      }
    }
  }

  try {
    const downloadId = await startTrackedDownload(downloadUrl, filename, trackingInfo, 15000);
    await deletePendingDownload(downloadUrl);
    return { ok: true, clientId, downloadId, method: 'downloads' };
  } catch (err) {
    await deletePendingDownload(downloadUrl);
    if (!cancelledClientIds.has(clientId)) {
      const failedHistory = await YTQD_Storage.upsertHistoryRecord({
        clientId,
        status: STATUS.FAILED,
        speed: 0,
        eta: null,
        error: err.message || 'Download failed',
      });
      broadcastHistoryUpdated(failedHistory);
    }
    throw err;
  }
}

async function startTrackedDownload(downloadUrl, filename, trackingInfo, timeoutMs) {
  const downloadId = await startDownloadWithTimeout(downloadUrl, filename, timeoutMs);
  const [item] = await downloadsSearch({ id: downloadId }).catch(() => []);
  await bindChromeDownload(downloadId, { ...trackingInfo, filename }, item);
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
  await pruneStalePendingDownloads();
  await setPendingDownload(downloadUrl, {
    ...trackingInfo,
    downloadUrl,
    fingerprint: extractDownloadFingerprint(downloadUrl),
    createdAt: Date.now(),
    helperTabId: null,
  });

  await new Promise((resolve, reject) => {
    chrome.tabs.create({ url: downloadUrl, active: false }, async (tab) => {
      if (chrome.runtime.lastError) {
        await deletePendingDownload(downloadUrl);
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }

      if (tab && typeof tab.id === 'number') {
        await loadPendingMap();
        const current = pendingDownloadByUrl.get(downloadUrl);
        if (current) {
          current.helperTabId = tab.id;
          await setPendingDownload(downloadUrl, current);
        }

        setTimeout(async () => {
          await loadPendingMap();
          const pending = pendingDownloadByUrl.get(downloadUrl);
          if (pending && pending.helperTabId === tab.id) {
            await deletePendingDownload(downloadUrl);
            chrome.tabs.remove(tab.id, () => {
              void chrome.runtime.lastError;
            });
            const record = await YTQD_Storage.findHistoryRecord({ clientId: pending.clientId });
            if (record && record.status === STATUS.PREPARING) {
              const history = await YTQD_Storage.upsertHistoryRecord({
                clientId: pending.clientId,
                status: STATUS.FAILED,
                speed: 0,
                eta: null,
                error: 'Download timed out while preparing on server.',
              });
              broadcastHistoryUpdated(history);
            }
          }
        }, PENDING_DOWNLOAD_TTL);
      }
      resolve();
    });
  });
}

async function handleCancelDownload({ clientId, chromeDownloadId } = {}) {
  if (clientId) {
    cancelledClientIds.add(clientId);
  }

  const record = await YTQD_Storage.findHistoryRecord({ clientId, chromeDownloadId });
  const targetClientId = clientId || record?.clientId;
  const targetDownloadId = typeof chromeDownloadId === 'number'
    ? chromeDownloadId
    : record?.chromeDownloadId;

  const removedPending = await deletePendingByClientId(targetClientId);
  if (typeof removedPending?.helperTabId === 'number') {
    chrome.tabs.remove(removedPending.helperTabId, () => {
      void chrome.runtime.lastError;
    });
  }

  if (typeof targetDownloadId === 'number') {
    await downloadsCancel(targetDownloadId);
    await YTQD_Storage.removeActiveDownload(targetDownloadId);
    progressSamplesByDownloadId.delete(targetDownloadId);
  }

  if (targetClientId) {
    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: targetClientId,
      status: STATUS.CANCELLED,
      speed: 0,
      eta: null,
      error: null,
    });
    broadcastHistoryUpdated(history);
  }

  return { ok: true, clientId: targetClientId };
}

async function handleRetryDownload(data = {}, tabId) {
  const existing = data.clientId
    ? await YTQD_Storage.findHistoryRecord({ clientId: data.clientId })
    : null;

  const payload = {
    videoId: data.videoId || existing?.videoId,
    formatId: data.formatId ?? existing?.formatId ?? '',
    type: data.type || existing?.type || 'video',
    quality: data.quality || existing?.quality || '',
    ext: data.ext || existing?.ext || 'mp4',
    title: data.title || existing?.title || 'video',
  };

  return handleStartDownload(payload, tabId);
}

chrome.downloads.onCreated.addListener(async (item) => {
  await loadPendingMap();
  const matched = findPendingVideoMatch(item);
  if (!matched) return;

  const { key, info: match } = matched;
  await deletePendingDownload(key);

  if (typeof match.helperTabId === 'number') {
    chrome.tabs.remove(match.helperTabId, () => {
      void chrome.runtime.lastError;
    });
  }

  try {
    await bindChromeDownload(item.id, match, item);
  } catch (err) {
    console.warn('[YTQD] Failed to bind created download to tracker:', err.message);
  }
});

// ── Download Progress Tracking ──

chrome.downloads.onChanged.addListener(async (delta) => {
  const active = await YTQD_Storage.getActiveDownloads();
  const downloadId = Number(delta.id);
  let info = active[downloadId];

  if (!info) {
    const record = await YTQD_Storage.findHistoryRecord({ chromeDownloadId: downloadId });
    if (!record) return;
    info = {
      clientId: record.clientId,
      videoId: record.videoId,
      formatId: record.formatId,
      title: record.title,
      quality: record.quality,
      format: record.ext,
      type: record.type,
      startTime: record.createdAt,
    };
  }

  let item;
  try {
    const items = await downloadsSearch({ id: downloadId });
    item = items[0];
  } catch {
    item = undefined;
  }

  const progress = buildDownloadProgress(downloadId, info, item);
  const finalState = delta.state?.current || progress.state;

  if (finalState === 'complete') {
    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: info.clientId,
      chromeDownloadId: downloadId,
      status: STATUS.COMPLETED,
      bytesReceived: progress.totalBytes || progress.bytesReceived,
      totalBytes: progress.totalBytes || progress.bytesReceived,
      progress: 100,
      speed: 0,
      eta: 0,
      error: null,
    });
    await YTQD_Storage.removeActiveDownload(downloadId);
    progressSamplesByDownloadId.delete(downloadId);
    broadcastHistoryUpdated(history);
    sendMessageToTab(info.tabId, MSG.DOWNLOAD_COMPLETE, {
      filename: info.title,
      quality: info.quality,
    });
    return;
  }

  if (finalState === 'interrupted') {
    const errCode = delta.error?.current || item?.error || '';
    const isCancelled = errCode === 'USER_CANCELED' || cancelledClientIds.has(info.clientId);
    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: info.clientId,
      chromeDownloadId: downloadId,
      status: isCancelled ? STATUS.CANCELLED : STATUS.FAILED,
      speed: 0,
      eta: null,
      error: isCancelled ? null : (errCode || 'Download interrupted'),
    });
    await YTQD_Storage.removeActiveDownload(downloadId);
    progressSamplesByDownloadId.delete(downloadId);
    broadcastHistoryUpdated(history);
    if (!isCancelled) {
      sendMessageToTab(info.tabId, MSG.DOWNLOAD_ERROR, {
        error: `Download interrupted: ${errCode || 'unknown'}`,
      });
    }
    return;
  }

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
  await YTQD_Storage.set({ ytqd_active: active });

  const history = await YTQD_Storage.upsertHistoryRecord({
    clientId: info.clientId,
    chromeDownloadId: downloadId,
    status: STATUS.DOWNLOADING,
    bytesReceived: progress.bytesReceived,
    totalBytes: progress.totalBytes,
    progress: progress.progress,
    speed: progress.speedBps,
    eta: progress.etaSeconds,
    error: null,
  });
  broadcastHistoryUpdated(history);
  notifyProgressUpdate(info, progress);
});

// ── Keyboard Shortcut ──

chrome.commands.onCommand.addListener(async (command) => {
  if (command === 'download-video') {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (tab && YTQD_CONSTANTS.isSupportedYouTubeUrl(tab.url)) {
      chrome.tabs.sendMessage(tab.id, { action: MSG.OPEN_MODAL, data: {} }, () => {
        void chrome.runtime.lastError;
      });
    }
  }
});

// ── Extension Install ──

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('[YTQD] Extension installed');
    YTQD_Storage.set({
      ytqd_settings: {
        preferredQuality: '1080p',
        preferredFormat: 'mp4',
        backendUrl: YTQD_CONSTANTS.API_BASE_URL,
        apiKey: '',
        showToastNotifications: true,
        autoSelectBestQuality: false,
      },
      downloadHistory: [],
      ytqd_active: {},
    });
  }
});

// ── Fetch exact format filesize ──

async function handleFetchFilesize({ videoId, formatId }) {
  if (!videoId || !YTQD_CONSTANTS.VIDEO_ID_REGEX.test(videoId) || !formatId) {
    throw new Error('Invalid parameters');
  }
  return apiRequest(`/video/filesize/${videoId}/${encodeURIComponent(formatId)}`);
}

console.log('[YTQD] Service worker loaded');
