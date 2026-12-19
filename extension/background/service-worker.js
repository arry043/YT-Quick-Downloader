/**
 * YT Quick Download — Background Service Worker (Manifest V3)
 *
 * Implements:
 * - Instant optimistic Preparing history entry + unique attemptId
 * - Short-lived ticket authentication (zero API keys in URLs or history)
 * - Single chrome.downloads.download() initiation (no duplicate 60s fallback)
 * - Idempotent chromeDownloadId binding (handles onCreated before/after callback)
 * - Batched chrome.downloads.search() progress sampling with EMA speed smoothing
 * - Pre-ID and post-ID backend cancellation via /api/video/download/:requestId/cancel
 * - MV3 worker restart reconciliation via chrome.storage.session + chrome.downloads.search
 */

/* global chrome, importScripts, YTQD_CONSTANTS, YTQD_Storage */

importScripts('../utils/constants.js', '../utils/storage.js');

const MSG = YTQD_CONSTANTS.MSG;
const STATUS = YTQD_CONSTANTS.DOWNLOAD_STATUS;
const CACHE_TTL = YTQD_CONSTANTS.FORMAT_CACHE_TTL;
const SESSION_PENDING_KEY = 'ytqd_pending_requests';
const SESSION_ACTIVE_META_KEY = 'ytqd_active_request_meta';
const STALE_PREPARING_MS = 30 * 60 * 1000;
const STORAGE_CHECKPOINT_INTERVAL_MS = 5000;
const EMA_ALPHA = 0.35;

// Ephemeral in-memory state (mirrored to chrome.storage.session where needed)
const formatCache = new Map();
const pendingByRequestId = new Map();
const activeMetaByDownloadId = new Map();
const progressSamplesByDownloadId = new Map();
const lastStorageCheckpointByClientId = new Map();
const cancelledClientIds = new Set();
const cancelledAttemptIds = new Set();
const boundDownloadIds = new Set();
const completingDownloadIds = new Set();
let sessionMapsLoaded = false;

// ── Session-backed State Helpers ──

async function loadSessionMaps({ force = false } = {}) {
  if (sessionMapsLoaded && !force) return;
  sessionMapsLoaded = true;
  if (!chrome.storage?.session) return;
  try {
    const result = await chrome.storage.session.get([SESSION_PENDING_KEY, SESSION_ACTIVE_META_KEY]);
    const pending = result?.[SESSION_PENDING_KEY];
    if (pending && typeof pending === 'object') {
      pendingByRequestId.clear();
      for (const [k, v] of Object.entries(pending)) {
        pendingByRequestId.set(k, v);
      }
    }
    const meta = result?.[SESSION_ACTIVE_META_KEY];
    if (meta && typeof meta === 'object') {
      activeMetaByDownloadId.clear();
      for (const [k, v] of Object.entries(meta)) {
        activeMetaByDownloadId.set(Number(k), v);
      }
    }
  } catch (err) {
    console.warn('[YTQD] Failed to read chrome.storage.session:', err.message);
  }
}

async function savePendingMap() {
  if (!chrome.storage?.session) return;
  try {
    await chrome.storage.session.set({
      [SESSION_PENDING_KEY]: Object.fromEntries(pendingByRequestId.entries()),
    });
  } catch (err) {
    console.warn('[YTQD] Failed to write pending session map:', err.message);
  }
}

async function saveActiveMetaMap() {
  if (!chrome.storage?.session) return;
  try {
    const obj = {};
    for (const [k, v] of activeMetaByDownloadId.entries()) {
      obj[String(k)] = v;
    }
    await chrome.storage.session.set({ [SESSION_ACTIVE_META_KEY]: obj });
  } catch (err) {
    console.warn('[YTQD] Failed to write active meta session map:', err.message);
  }
}

async function setPendingRequest(requestId, info) {
  await loadSessionMaps();
  pendingByRequestId.set(requestId, info);
  await savePendingMap();
}

async function deletePendingRequest(requestId) {
  await loadSessionMaps();
  if (pendingByRequestId.delete(requestId)) {
    await savePendingMap();
  }
}

async function findPendingByClientId(clientId) {
  if (!clientId) return null;
  await loadSessionMaps();
  for (const [requestId, info] of pendingByRequestId.entries()) {
    if (info?.clientId === clientId) {
      return { requestId, info };
    }
  }
  return null;
}

// ── Broadcast Helpers ──

function sendMessageToTab(tabId, action, data) {
  if (!tabId) return;
  chrome.tabs.sendMessage(tabId, { action, data }, () => {
    void chrome.runtime.lastError;
  });
}

function broadcastHistoryUpdated(history) {
  chrome.runtime.sendMessage({ action: MSG.HISTORY_UPDATED, data: { history } }, () => {
    void chrome.runtime.lastError;
  });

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
    performanceMode: settings.performanceMode || 'auto',
    compatibilityMode: settings.compatibilityMode || 'original',
    conversionQuality: settings.conversionQuality || 'balanced',
    hardwareAcceleration: settings.hardwareAcceleration || 'auto',
    deliveryMode: settings.deliveryMode || 'auto',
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

async function notifyBackendCancel(requestId, cancelToken) {
  if (!requestId) return;
  try {
    await apiRequest(`/video/download/${encodeURIComponent(requestId)}/cancel`, {
      method: 'POST',
      headers: cancelToken ? { 'X-Cancel-Token': cancelToken } : {},
      body: JSON.stringify(cancelToken ? { cancelToken } : {}),
    });
  } catch (err) {
    console.debug('[YTQD] Backend cancel notification:', err.message);
  }
}

// ── Chrome Downloads API Promisified Helpers ──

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

// ── Speed & Progress Calculation ──

function calculateSmoothedSpeed(downloadId, bytesReceived) {
  const now = Date.now();
  const previous = progressSamplesByDownloadId.get(downloadId);
  let smoothedSpeed = previous?.smoothedSpeed || 0;

  if (previous && now > previous.timeMs && bytesReceived >= previous.bytesReceived) {
    const bytesDelta = bytesReceived - previous.bytesReceived;
    const secondsDelta = (now - previous.timeMs) / 1000;
    if (secondsDelta > 0.05) {
      const instantSpeed = bytesDelta / secondsDelta;
      smoothedSpeed = previous.smoothedSpeed > 0
        ? (EMA_ALPHA * instantSpeed) + ((1 - EMA_ALPHA) * previous.smoothedSpeed)
        : instantSpeed;
    }
  }

  progressSamplesByDownloadId.set(downloadId, {
    bytesReceived,
    timeMs: now,
    smoothedSpeed,
  });

  return smoothedSpeed;
}

function buildDownloadProgress(downloadId, info, item) {
  const bytesReceived = Math.max(0, Number(item?.bytesReceived ?? info?.bytesReceived ?? 0));
  const rawTotalBytes = Number(item?.totalBytes ?? info?.totalBytes ?? 0);
  const totalBytes = rawTotalBytes > 0 ? rawTotalBytes : 0;

  // Never invent a percentage when totalBytes is unknown
  const progress = totalBytes > 0
    ? Math.min(100, Math.max(0, (bytesReceived / totalBytes) * 100))
    : null;

  const isPaused = Boolean(item?.paused);
  const speedBps = isPaused ? 0 : calculateSmoothedSpeed(downloadId, bytesReceived);
  const etaSeconds = !isPaused && speedBps > 0 && totalBytes > bytesReceived
    ? Math.ceil((totalBytes - bytesReceived) / speedBps)
    : null;

  const state = item?.state || info?.state || 'in_progress';
  const status = state === 'complete'
    ? STATUS.COMPLETED
    : state === 'interrupted'
      ? STATUS.FAILED
      : isPaused
        ? STATUS.PAUSED
        : STATUS.DOWNLOADING;

  const filename = extractBaseName(item?.filename) || info?.filename || '';

  return {
    clientId: info?.clientId || '',
    attemptId: info?.attemptId || '',
    downloadId,
    chromeDownloadId: downloadId,
    videoId: info?.videoId || '',
    formatId: info?.formatId || '',
    title: info?.title || filename || 'Video',
    thumbnail: info?.thumbnail || '',
    quality: info?.quality || '—',
    format: info?.format || info?.ext || '',
    ext: info?.ext || info?.format || 'mp4',
    type: info?.type || 'video',
    tabId: info?.tabId || null,
    filename,
    bytesReceived,
    totalBytes,
    progress,
    speedBps,
    etaSeconds,
    state,
    status,
    paused: isPaused,
    canResume: Boolean(item?.canResume),
    startTime: info?.startTime || info?.createdAt || Date.now(),
  };
}

function notifyProgressUpdate(info, progress) {
  if (!info || !progress) return;
  if (info.tabId) {
    sendMessageToTab(info.tabId, MSG.DOWNLOAD_PROGRESS, { downloads: [progress] });
  }
}

// ── Pending Download Matching ──

function extractRequestIdFromUrl(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    return parsed.searchParams.get('requestId') || '';
  } catch {
    return '';
  }
}

function extractDownloadFingerprint(url) {
  if (!url) return '';
  try {
    const parsed = new URL(url);
    const parts = parsed.pathname.split('/').filter(Boolean);
    const videoId = parts[parts.length - 1] || '';
    if (!videoId) return '';
    const params = parsed.searchParams;
    return `${videoId}|${params.get('formatId') || ''}|${params.get('type') || ''}|${params.get('quality') || ''}`;
  } catch {
    return '';
  }
}

function findPendingMatchForItem(item) {
  if (!item) return null;

  const reqIds = [
    extractRequestIdFromUrl(item.url),
    extractRequestIdFromUrl(item.finalUrl),
  ].filter(Boolean);

  for (const rid of reqIds) {
    if (pendingByRequestId.has(rid)) {
      return { requestId: rid, info: pendingByRequestId.get(rid) };
    }
  }

  const fps = [
    extractDownloadFingerprint(item.url),
    extractDownloadFingerprint(item.finalUrl),
  ].filter(Boolean);

  if (fps.length > 0) {
    for (const [rid, info] of pendingByRequestId.entries()) {
      if (fps.includes(info.fingerprint)) {
        return { requestId: rid, info };
      }
    }
  }

  return null;
}

// ── Batched Active Downloads Sampling ──

async function handleGetActiveDownloads() {
  await loadSessionMaps();

  const active = await YTQD_Storage.getActiveDownloads();
  const activeIds = Object.keys(active).map(Number).filter(Number.isFinite);

  // Single batched chrome.downloads.search() call
  let allChromeItems = [];
  if (activeIds.length > 0) {
    allChromeItems = await downloadsSearch({}).catch(() => []);
  }
  const itemById = new Map();
  for (const item of allChromeItems) {
    itemById.set(Number(item.id), item);
  }

  const liveDownloads = [];
  const now = Date.now();

  for (const id of activeIds) {
    const info = active[id];
    const item = itemById.get(id);

    if (item && item.state === 'complete') {
      await handleDownloadCompleted(id, info, item);
      continue;
    }
    if (item && item.state === 'interrupted') {
      await handleDownloadInterrupted(id, info, item, item.error);
      continue;
    }

    const progress = buildDownloadProgress(id, info, item);

    // Poll simultaneous backend conversion progress when requestId is active
    const meta = activeMetaByDownloadId.get(id);
    if (meta?.requestId && meta?.cancelToken && !meta.conversionDone) {
      const serverProg = await apiRequest(`/video/download/${encodeURIComponent(meta.requestId)}/progress`, {
        headers: { 'X-Cancel-Token': meta.cancelToken },
      }).catch(() => null);
      if (serverProg) {
        progress.stage = serverProg.stage || '';
        progress.deliveryMode = serverProg.deliveryMode || '';
        progress.encoder = serverProg.encoder || '';
        progress.hardwareAccelerated = Boolean(serverProg.hardwareAccelerated);
        progress.sourceBytesReceived = serverProg.sourceBytesReceived ?? 0;
        progress.sourceTotalBytes = serverProg.sourceTotalBytes ?? 0;
        progress.sourceSpeedBps = serverProg.sourceSpeedBps ?? 0;
        progress.sourceProgressPct = serverProg.sourceProgressPct ?? null;
        progress.encodingProgress = serverProg.progressPct ?? null;
        progress.encodingSpeed = serverProg.speedMultiplier ?? null;
        progress.encodingFps = serverProg.fps ?? null;
        progress.processedDuration = serverProg.processedTimeSec ?? null;
        progress.totalDuration = serverProg.totalDurationSec ?? null;
        progress.conversionEtaSeconds = serverProg.etaSeconds ?? null;
        if (serverProg.stage === 'completed' || serverProg.stage === 'downloading') {
          meta.conversionDone = true;
          saveActiveMetaMap().catch(() => {});
        }
      }
    }

    liveDownloads.push(progress);

    // Throttled storage checkpoint (every 5s) to avoid excessive chrome.storage writes
    const lastCheckpoint = lastStorageCheckpointByClientId.get(info.clientId) || 0;
    if (now - lastCheckpoint >= STORAGE_CHECKPOINT_INTERVAL_MS) {
      lastStorageCheckpointByClientId.set(info.clientId, now);
      YTQD_Storage.upsertHistoryRecord({
        clientId: info.clientId,
        attemptId: info.attemptId,
        chromeDownloadId: id,
        filename: progress.filename,
        status: progress.status,
        bytesReceived: progress.bytesReceived,
        totalBytes: progress.totalBytes,
        progress: progress.progress,
        speed: progress.speedBps,
        eta: progress.etaSeconds,
      }).then(broadcastHistoryUpdated).catch(() => {});
    }
  }

  // Include pending (Preparing) requests
  const pending = [];
  for (const [rid, info] of pendingByRequestId.entries()) {
    if (now - (info.createdAt || now) > STALE_PREPARING_MS) {
      await deletePendingRequest(rid);
      await YTQD_Storage.upsertHistoryRecord({
        clientId: info.clientId,
        attemptId: info.attemptId,
        status: STATUS.FAILED,
        error: 'Download timed out while preparing.',
      }).then(broadcastHistoryUpdated).catch(() => {});
      continue;
    }

    let serverProg = null;
    if (info.cancelToken) {
      serverProg = await apiRequest(`/video/download/${encodeURIComponent(rid)}/progress`, {
        headers: { 'X-Cancel-Token': info.cancelToken },
      }).catch(() => null);
    }

    pending.push({
      clientId: info.clientId || '',
      attemptId: info.attemptId || '',
      downloadId: info.clientId || `pending-${rid}`,
      chromeDownloadId: null,
      videoId: info.videoId || '',
      formatId: info.formatId || '',
      title: info.title || 'Preparing download...',
      thumbnail: info.thumbnail || '',
      quality: info.quality || 'video',
      format: info.format || '',
      ext: info.ext || 'mp4',
      type: info.type || 'video',
      tabId: info.tabId || null,
      filename: '',
      bytesReceived: 0,
      totalBytes: 0,
      progress: serverProg?.progressPct ?? null,
      speedBps: 0,
      etaSeconds: serverProg?.etaSeconds ?? null,
      stage: serverProg?.stage || 'preparing',
      deliveryMode: serverProg?.deliveryMode || '',
      encoder: serverProg?.encoder || '',
      hardwareAccelerated: Boolean(serverProg?.hardwareAccelerated),
      sourceBytesReceived: serverProg?.sourceBytesReceived ?? 0,
      sourceTotalBytes: serverProg?.sourceTotalBytes ?? 0,
      sourceSpeedBps: serverProg?.sourceSpeedBps ?? 0,
      sourceProgressPct: serverProg?.sourceProgressPct ?? null,
      speedMultiplier: serverProg?.speedMultiplier ?? null,
      state: 'in_progress',
      status: STATUS.PREPARING,
      paused: false,
      canResume: false,
      startTime: info.createdAt || now,
    });
  }

  return { downloads: [...liveDownloads, ...pending] };
}

// ── Lifecycle State Transitions ──

async function handleDownloadCompleted(downloadId, info, item) {
  if (completingDownloadIds.has(downloadId)) return;
  completingDownloadIds.add(downloadId);
  try {
    const progress = buildDownloadProgress(downloadId, info, item);
    const finalSize = progress.totalBytes || progress.bytesReceived;

    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: info.clientId,
      attemptId: info.attemptId,
      chromeDownloadId: downloadId,
      filename: progress.filename || info.filename || '',
      status: STATUS.COMPLETED,
      bytesReceived: finalSize,
      totalBytes: finalSize,
      progress: 100,
      speed: 0,
      eta: 0,
      completedAt: Date.now(),
      error: null,
    });

    await YTQD_Storage.removeActiveDownload(downloadId);
    activeMetaByDownloadId.delete(downloadId);
    await saveActiveMetaMap();
    progressSamplesByDownloadId.delete(downloadId);
    lastStorageCheckpointByClientId.delete(info.clientId);
    boundDownloadIds.delete(downloadId);

    broadcastHistoryUpdated(history);
    sendMessageToTab(info.tabId, MSG.DOWNLOAD_COMPLETE, {
      filename: progress.filename || info.title,
      quality: info.quality,
    });
  } finally {
    completingDownloadIds.delete(downloadId);
  }
}

async function handleDownloadInterrupted(downloadId, info, item, errCodeRaw) {
  if (completingDownloadIds.has(downloadId)) return;
  completingDownloadIds.add(downloadId);
  try {
    const errCode = errCodeRaw || item?.error || '';
    const isCancelled = errCode === 'USER_CANCELED'
      || cancelledClientIds.has(info.clientId)
      || (info.attemptId && cancelledAttemptIds.has(info.attemptId));

    // If cancelled natively from chrome://downloads, also terminate backend work
    if (isCancelled) {
      const meta = activeMetaByDownloadId.get(downloadId);
      if (meta?.requestId) {
        notifyBackendCancel(meta.requestId, meta.cancelToken);
      }
    }

    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: info.clientId,
      attemptId: info.attemptId,
      chromeDownloadId: downloadId,
      status: isCancelled ? STATUS.CANCELLED : STATUS.FAILED,
      speed: 0,
      eta: null,
      error: isCancelled ? null : (errCode || 'Download interrupted'),
  });

  await YTQD_Storage.removeActiveDownload(downloadId);
  activeMetaByDownloadId.delete(downloadId);
  await saveActiveMetaMap();
  progressSamplesByDownloadId.delete(downloadId);
  lastStorageCheckpointByClientId.delete(info.clientId);
  boundDownloadIds.delete(downloadId);

  broadcastHistoryUpdated(history);
    if (!isCancelled) {
      sendMessageToTab(info.tabId, MSG.DOWNLOAD_ERROR, {
        error: `Download interrupted: ${errCode || 'unknown'}`,
      });
    }
  } finally {
    completingDownloadIds.delete(downloadId);
  }
}

// ── Worker Startup Reconciliation ──

async function reconcileDownloads() {
  try {
    await loadSessionMaps();
    const [active, history, chromeItems] = await Promise.all([
      YTQD_Storage.getActiveDownloads(),
      YTQD_Storage.getHistory(),
      downloadsSearch({}).catch(() => []),
    ]);

    const itemById = new Map();
    for (const item of chromeItems) {
      itemById.set(Number(item.id), item);
    }

    for (const [idStr, info] of Object.entries(active)) {
      const id = Number(idStr);
      const item = itemById.get(id);
      if (!item) {
        // Chrome download entry was erased or browser restarted cleanly
        await YTQD_Storage.removeActiveDownload(id);
        continue;
      }
      if (item.state === 'complete') {
        await handleDownloadCompleted(id, info, item);
      } else if (item.state === 'interrupted') {
        await handleDownloadInterrupted(id, info, item, item.error);
      }
    }

    // Reconcile any preparing/downloading records in history that are missing from active & pending
    for (const rec of history) {
      if (rec.status === STATUS.DOWNLOADING && typeof rec.chromeDownloadId === 'number') {
        const item = itemById.get(rec.chromeDownloadId);
        if (item?.state === 'complete') {
          await handleDownloadCompleted(rec.chromeDownloadId, rec, item);
        } else if (item?.state === 'interrupted') {
          await handleDownloadInterrupted(rec.chromeDownloadId, rec, item, item.error);
        }
      }
    }
  } catch (err) {
    console.warn('[YTQD] Reconciliation error:', err.message);
  }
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

    case MSG.PAUSE_DOWNLOAD:
      handlePauseDownload(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.RESUME_DOWNLOAD:
      handleResumeDownload(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.OPEN_FILE:
      handleOpenFile(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.SHOW_IN_FOLDER:
      handleShowInFolder(data).then(sendResponse).catch((err) =>
        sendResponse({ error: err.message })
      );
      return true;

    case MSG.REMOVE_HISTORY_ITEM:
      YTQD_Storage.removeHistoryRecord(data?.clientId).then((history) => {
        broadcastHistoryUpdated(history);
        sendResponse({ ok: true, history });
      }).catch((err) => sendResponse({ error: err.message }));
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
      YTQD_Storage.clearHistory().then((history) => {
        broadcastHistoryUpdated(history);
        sendResponse({ ok: true, history });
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

// ── Idempotent Chrome Download Binding ──

async function bindChromeDownload(downloadId, trackingInfo, item) {
  // Synchronous idempotent guard BEFORE any await so onCreated and download() callback cannot race
  if (boundDownloadIds.has(downloadId)) {
    return;
  }
  boundDownloadIds.add(downloadId);

  if (
    cancelledClientIds.has(trackingInfo.clientId)
    || (trackingInfo.attemptId && cancelledAttemptIds.has(trackingInfo.attemptId))
  ) {
    await downloadsCancel(downloadId);
    if (trackingInfo.requestId) {
      notifyBackendCancel(trackingInfo.requestId, trackingInfo.cancelToken);
    }
    return;
  }

  const existingRecord = await YTQD_Storage.findHistoryRecord({
    clientId: trackingInfo.clientId,
  });
  if (
    existingRecord?.status === STATUS.CANCELLED
    && (!trackingInfo.attemptId || existingRecord.attemptId === trackingInfo.attemptId)
  ) {
    await downloadsCancel(downloadId);
    if (trackingInfo.requestId) {
      notifyBackendCancel(trackingInfo.requestId, trackingInfo.cancelToken);
    }
    return;
  }

  if (trackingInfo.requestId) {
    activeMetaByDownloadId.set(downloadId, {
      requestId: trackingInfo.requestId,
      cancelToken: trackingInfo.cancelToken || null,
      clientId: trackingInfo.clientId,
    });
    await saveActiveMetaMap();
    await deletePendingRequest(trackingInfo.requestId);
  }

  const filename = extractBaseName(item?.filename || '') || trackingInfo.filename || '';
  const bytesReceived = Math.max(0, Number(item?.bytesReceived || 0));
  const rawTotalBytes = Number(item?.totalBytes || 0);
  const totalBytes = rawTotalBytes > 0 ? rawTotalBytes : 0;
  const progress = totalBytes > 0 ? Math.min(100, (bytesReceived / totalBytes) * 100) : null;
  const now = Date.now();

  await YTQD_Storage.addActiveDownload(downloadId, {
    ...trackingInfo,
    filename,
    state: item?.state || 'in_progress',
    bytesReceived,
    totalBytes,
    progress,
    speedBps: 0,
    etaSeconds: null,
    startTime: trackingInfo.createdAt || now,
  });

  const history = await YTQD_Storage.upsertHistoryRecord({
    clientId: trackingInfo.clientId,
    attemptId: trackingInfo.attemptId,
    chromeDownloadId: downloadId,
    filename,
    status: STATUS.DOWNLOADING,
    bytesReceived,
    totalBytes,
    progress,
    startedAt: now,
    error: null,
  });
  broadcastHistoryUpdated(history);

  const liveProgress = buildDownloadProgress(downloadId, {
    ...trackingInfo,
    filename,
    downloadId,
    startTime: trackingInfo.createdAt || now,
    state: item?.state || 'in_progress',
  }, item);
  notifyProgressUpdate(trackingInfo, liveProgress);
}

// ── Start / Cancel / Pause / Resume / Retry ──

async function handleStartDownload(data, tabId) {
  const { videoId, formatId, quality, ext, title, type, thumbnail } = data || {};

  if (!videoId || !YTQD_CONSTANTS.VIDEO_ID_REGEX.test(videoId)) {
    throw new Error('Invalid video ID');
  }

  const clientId = data.clientId || YTQD_CONSTANTS.generateClientId();
  const attemptId = data.attemptId || YTQD_CONSTANTS.generateAttemptId();

  // Clear cancellation flags for this clientId if this is a fresh retry attempt
  cancelledClientIds.delete(clientId);

  const {
    base,
    performanceMode,
    compatibilityMode,
    conversionQuality,
    hardwareAcceleration,
    deliveryMode,
  } = await getApiConfig();

  const safeTitle = (title || 'video')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 150);

  const qualitySuffix = quality || type || 'download';
  const fileExt = type === 'audio' ? 'mp3' : (ext || 'mp4');
  const filename = `${safeTitle} - ${qualitySuffix}.${fileExt}`;
  const createdAt = Date.now();
  const thumbUrl = thumbnail || `https://img.youtube.com/vi/${videoId}/mqdefault.jpg`;

  // 1. Instant optimistic insert in client-owned history BEFORE network calls
  const initialHistory = await YTQD_Storage.upsertHistoryRecord({
    clientId,
    attemptId,
    chromeDownloadId: null,
    videoId,
    formatId: formatId || '',
    type: type || 'video',
    quality: qualitySuffix,
    ext: fileExt,
    title: safeTitle,
    thumbnail: thumbUrl,
    filename,
    status: STATUS.PREPARING,
    bytesReceived: 0,
    totalBytes: 0,
    progress: null,
    speed: 0,
    eta: null,
    error: null,
    createdAt,
  });
  broadcastHistoryUpdated(initialHistory);

  // 2. Request short-lived, single-purpose download ticket (keeps API key out of URLs!)
  const requestId = `req_${createdAt}_${Math.random().toString(36).slice(2, 10)}`;
  let ticketInfo = null;
  try {
    ticketInfo = await apiRequest('/video/download-ticket', {
      method: 'POST',
      body: JSON.stringify({
        videoId,
        formatId: formatId || '',
        type: type || 'video',
        quality: quality || '',
        requestId,
      }),
    });
  } catch (ticketErr) {
    if (!cancelledAttemptIds.has(attemptId)) {
      const failedHistory = await YTQD_Storage.upsertHistoryRecord({
        clientId,
        attemptId,
        status: STATUS.FAILED,
        speed: 0,
        eta: null,
        error: ticketErr.message || 'Failed to initialize download',
      });
      broadcastHistoryUpdated(failedHistory);
    }
    throw ticketErr;
  }

  // Check if user already cancelled during ticket issuance
  if (cancelledAttemptIds.has(attemptId) || cancelledClientIds.has(clientId)) {
    notifyBackendCancel(ticketInfo.requestId, ticketInfo.cancelToken);
    return { ok: true, clientId, attemptId, cancelled: true };
  }

  const effectiveRequestId = ticketInfo.requestId || requestId;
  const params = new URLSearchParams({
    formatId: formatId || '',
    type: type || 'video',
    quality: quality || '',
    title: title || '',
    mode: performanceMode || 'auto',
    compatibilityMode: compatibilityMode || 'auto',
    conversionQuality: conversionQuality || 'balanced',
    hardwareAcceleration: hardwareAcceleration || 'auto',
    deliveryMode: deliveryMode || 'auto',
    requestId: effectiveRequestId,
  });
  const downloadUrl = `${base}/video/download/${videoId}?${params.toString()}`;

  const trackingInfo = {
    clientId,
    attemptId,
    requestId: effectiveRequestId,
    cancelToken: ticketInfo.cancelToken || null,
    videoId,
    formatId: formatId || '',
    title: safeTitle,
    thumbnail: thumbUrl,
    quality: qualitySuffix,
    format: fileExt,
    ext: fileExt,
    type: type || 'video',
    filename,
    tabId: tabId || null,
    createdAt,
  };

  await setPendingRequest(effectiveRequestId, {
    ...trackingInfo,
    fingerprint: extractDownloadFingerprint(downloadUrl),
  });

  // 3. Initiate native Chrome download immediately (single call, no duplicate fallback)
  try {
    const downloadId = await initiateChromeDownload(downloadUrl, filename, ticketInfo.ticket, effectiveRequestId);
    const [item] = await downloadsSearch({ id: downloadId }).catch(() => []);
    await bindChromeDownload(downloadId, trackingInfo, item);
    return { ok: true, clientId, attemptId, downloadId, method: 'downloads' };
  } catch (err) {
    await deletePendingRequest(effectiveRequestId);
    if (cancelledAttemptIds.has(attemptId) || cancelledClientIds.has(clientId)) {
      notifyBackendCancel(effectiveRequestId, ticketInfo.cancelToken);
      return { ok: true, clientId, attemptId, cancelled: true };
    }
    notifyBackendCancel(effectiveRequestId, ticketInfo.cancelToken);
    const failedHistory = await YTQD_Storage.upsertHistoryRecord({
      clientId,
      attemptId,
      status: STATUS.FAILED,
      speed: 0,
      eta: null,
      error: err.message || 'Download failed',
    });
    broadcastHistoryUpdated(failedHistory);
    throw err;
  }
}

function initiateChromeDownload(url, filename, ticket, requestId) {
  return new Promise((resolve, reject) => {
    const headers = [];
    if (ticket) headers.push({ name: 'X-Download-Ticket', value: ticket });
    if (requestId) headers.push({ name: 'X-Request-Id', value: requestId });

    const options = {
      url,
      filename,
      saveAs: false,
      conflictAction: 'uniquify',
    };
    if (headers.length > 0) {
      options.headers = headers;
    }

    chrome.downloads.download(options, (id) => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      if (typeof id !== 'number') {
        reject(new Error('Failed to start Chrome download.'));
        return;
      }
      resolve(id);
    });
  });
}

async function handleCancelDownload({ clientId, chromeDownloadId } = {}) {
  if (clientId) cancelledClientIds.add(clientId);

  const record = await YTQD_Storage.findHistoryRecord({ clientId, chromeDownloadId });
  const targetClientId = clientId || record?.clientId;
  const targetAttemptId = record?.attemptId;
  if (targetAttemptId) cancelledAttemptIds.add(targetAttemptId);

  const targetDownloadId = typeof chromeDownloadId === 'number'
    ? chromeDownloadId
    : record?.chromeDownloadId;

  // Cancel pending backend work (even before chromeDownloadId exists)
  const pendingMatch = await findPendingByClientId(targetClientId);
  if (pendingMatch) {
    await deletePendingRequest(pendingMatch.requestId);
    await notifyBackendCancel(pendingMatch.requestId, pendingMatch.info?.cancelToken);
  }

  if (typeof targetDownloadId === 'number') {
    await loadSessionMaps();
    const meta = activeMetaByDownloadId.get(targetDownloadId);
    if (meta?.requestId) {
      await notifyBackendCancel(meta.requestId, meta.cancelToken);
      activeMetaByDownloadId.delete(targetDownloadId);
      await saveActiveMetaMap();
    }
    await downloadsCancel(targetDownloadId);
    await YTQD_Storage.removeActiveDownload(targetDownloadId);
    progressSamplesByDownloadId.delete(targetDownloadId);
    boundDownloadIds.delete(targetDownloadId);
  }

  if (targetClientId) {
    const history = await YTQD_Storage.upsertHistoryRecord({
      clientId: targetClientId,
      attemptId: targetAttemptId,
      status: STATUS.CANCELLED,
      speed: 0,
      eta: null,
      error: null,
    });
    broadcastHistoryUpdated(history);
  }

  return { ok: true, clientId: targetClientId };
}

async function handlePauseDownload({ chromeDownloadId } = {}) {
  if (typeof chromeDownloadId !== 'number') throw new Error('Missing download ID');
  return new Promise((resolve, reject) => {
    chrome.downloads.pause(chromeDownloadId, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve({ ok: true });
    });
  });
}

async function handleResumeDownload({ chromeDownloadId } = {}) {
  if (typeof chromeDownloadId !== 'number') throw new Error('Missing download ID');
  return new Promise((resolve, reject) => {
    chrome.downloads.resume(chromeDownloadId, () => {
      if (chrome.runtime.lastError) {
        reject(new Error(chrome.runtime.lastError.message));
        return;
      }
      resolve({ ok: true });
    });
  });
}

async function handleOpenFile({ chromeDownloadId } = {}) {
  if (typeof chromeDownloadId !== 'number') throw new Error('Missing download ID');
  chrome.downloads.open(chromeDownloadId);
  return { ok: true };
}

async function handleShowInFolder({ chromeDownloadId } = {}) {
  if (typeof chromeDownloadId !== 'number') throw new Error('Missing download ID');
  chrome.downloads.show(chromeDownloadId);
  return { ok: true };
}

async function handleRetryDownload(data = {}, tabId) {
  const existing = data.clientId
    ? await YTQD_Storage.findHistoryRecord({ clientId: data.clientId })
    : null;

  const payload = {
    clientId: data.clientId || existing?.clientId,
    attemptId: YTQD_CONSTANTS.generateAttemptId(),
    videoId: data.videoId || existing?.videoId,
    formatId: data.formatId ?? existing?.formatId ?? '',
    type: data.type || existing?.type || 'video',
    quality: data.quality || existing?.quality || '',
    ext: data.ext || existing?.ext || 'mp4',
    title: data.title || existing?.title || 'video',
    thumbnail: data.thumbnail || existing?.thumbnail || '',
  };

  return handleStartDownload(payload, tabId);
}

// ── Chrome Downloads Event Listeners ──

chrome.downloads.onCreated.addListener(async (item) => {
  await loadSessionMaps();
  const matched = findPendingMatchForItem(item);
  if (!matched) return;

  try {
    await bindChromeDownload(item.id, matched.info, item);
  } catch (err) {
    console.warn('[YTQD] Failed to bind created download:', err.message);
  }
});

chrome.downloads.onChanged.addListener(async (delta) => {
  const downloadId = Number(delta.id);
  const active = await YTQD_Storage.getActiveDownloads();
  let info = active[downloadId];

  if (!info) {
    const record = await YTQD_Storage.findHistoryRecord({ chromeDownloadId: downloadId });
    if (!record) return;
    info = {
      clientId: record.clientId,
      attemptId: record.attemptId,
      videoId: record.videoId,
      formatId: record.formatId,
      title: record.title,
      thumbnail: record.thumbnail,
      quality: record.quality,
      format: record.ext,
      ext: record.ext,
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

  const finalState = delta.state?.current || item?.state;

  if (finalState === 'complete') {
    await handleDownloadCompleted(downloadId, info, item);
    return;
  }

  if (finalState === 'interrupted') {
    await handleDownloadInterrupted(downloadId, info, item, delta.error?.current);
    return;
  }

  const progress = buildDownloadProgress(downloadId, info, item);

  await YTQD_Storage.updateActiveDownload(downloadId, {
    filename: progress.filename || info.filename || '',
    bytesReceived: progress.bytesReceived,
    totalBytes: progress.totalBytes,
    progress: progress.progress,
    speedBps: progress.speedBps,
    etaSeconds: progress.etaSeconds,
    state: progress.state,
    paused: progress.paused,
  });

  const history = await YTQD_Storage.upsertHistoryRecord({
    clientId: info.clientId,
    attemptId: info.attemptId,
    chromeDownloadId: downloadId,
    filename: progress.filename,
    status: progress.status,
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

chrome.downloads.onErased.addListener(async (downloadId) => {
  const id = Number(downloadId);
  await YTQD_Storage.removeActiveDownload(id);
  activeMetaByDownloadId.delete(id);
  await saveActiveMetaMap();
  progressSamplesByDownloadId.delete(id);
  boundDownloadIds.delete(id);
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

// ── Extension Install & Startup ──

chrome.runtime.onInstalled.addListener((details) => {
  if (details.reason === 'install') {
    console.log('[YTQD] Extension installed');
    YTQD_Storage.updateSettings({
      preferredQuality: '1080p',
      preferredFormat: 'mp4',
      performanceMode: 'auto',
      compatibilityMode: 'original',
      conversionQuality: 'balanced',
      hardwareAcceleration: 'auto',
      deliveryMode: 'auto',
      backendUrl: YTQD_CONSTANTS.API_BASE_URL,
      apiKey: '',
      showToastNotifications: true,
      autoSelectBestQuality: false,
    });
  }
});

reconcileDownloads();

// ── Fetch exact format filesize ──

async function handleFetchFilesize({ videoId, formatId }) {
  if (!videoId || !YTQD_CONSTANTS.VIDEO_ID_REGEX.test(videoId) || !formatId) {
    throw new Error('Invalid parameters');
  }
  return apiRequest(`/video/filesize/${videoId}/${encodeURIComponent(formatId)}`);
}

console.log('[YTQD] Service worker loaded');
