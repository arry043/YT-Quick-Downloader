const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const EXT_DIR = path.resolve(__dirname, '../../extension');

function createExtensionSandbox() {
  const localStore = {};
  const sessionStore = {};
  const downloadItems = new Map();
  let nextChromeDownloadId = 100;

  const messageListeners = [];
  const onCreatedListeners = [];
  const onChangedListeners = [];
  const onErasedListeners = [];
  const fetchCalls = [];
  const cancelledDownloads = [];
  const tabsSendCalls = [];

  const mockChrome = {
    runtime: {
      lastError: null,
      id: 'test-ext-id',
      onMessage: { addListener: (fn) => messageListeners.push(fn) },
      onInstalled: { addListener: () => {} },
      sendMessage: (_msg, cb) => { if (cb) cb(); },
    },
    storage: {
      local: {
        get: (keys, cb) => {
          const res = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in localStore) res[k] = JSON.parse(JSON.stringify(localStore[k]));
          }
          cb(res);
        },
        set: (items, cb) => {
          for (const [k, v] of Object.entries(items)) {
            localStore[k] = JSON.parse(JSON.stringify(v));
          }
          if (cb) cb();
        },
      },
      session: {
        get: async (keys) => {
          const res = {};
          const list = Array.isArray(keys) ? keys : [keys];
          for (const k of list) {
            if (k in sessionStore) res[k] = JSON.parse(JSON.stringify(sessionStore[k]));
          }
          return res;
        },
        set: async (items) => {
          for (const [k, v] of Object.entries(items)) {
            sessionStore[k] = JSON.parse(JSON.stringify(v));
          }
        },
      },
    },
    downloads: {
      _delayDownloadCallbackMs: 0,
      _fireOnCreatedBeforeCallback: false,
      download: (options, cb) => {
        const id = nextChromeDownloadId++;
        const item = {
          id,
          url: options.url,
          finalUrl: options.url,
          filename: `/Users/test/Downloads/${options.filename}`,
          state: 'in_progress',
          bytesReceived: 0,
          totalBytes: 10000,
          paused: false,
          canResume: true,
        };
        downloadItems.set(id, item);

        const fireCreated = () => {
          for (const fn of onCreatedListeners) fn(item);
        };
        const fireCb = () => {
          if (cb) cb(id);
        };

        if (mockChrome.downloads._fireOnCreatedBeforeCallback) {
          fireCreated();
          setTimeout(fireCb, mockChrome.downloads._delayDownloadCallbackMs || 20);
        } else if (mockChrome.downloads._delayDownloadCallbackMs > 0) {
          setTimeout(fireCb, mockChrome.downloads._delayDownloadCallbackMs);
        } else {
          fireCb();
        }
      },
      search: (query, cb) => {
        const items = [...downloadItems.values()];
        if (query && typeof query.id === 'number') {
          cb(items.filter((i) => i.id === query.id));
        } else {
          cb(items);
        }
      },
      cancel: (id, cb) => {
        cancelledDownloads.push(id);
        const item = downloadItems.get(id);
        if (item) {
          item.state = 'interrupted';
          item.error = 'USER_CANCELED';
        }
        if (cb) cb();
      },
      pause: (id, cb) => {
        const item = downloadItems.get(id);
        if (item) item.paused = true;
        if (cb) cb();
      },
      resume: (id, cb) => {
        const item = downloadItems.get(id);
        if (item) item.paused = false;
        if (cb) cb();
      },
      open: () => {},
      show: () => {},
      onCreated: { addListener: (fn) => onCreatedListeners.push(fn) },
      onChanged: { addListener: (fn) => onChangedListeners.push(fn) },
      onErased: { addListener: (fn) => onErasedListeners.push(fn) },
    },
    tabs: {
      query: (_q, cb) => { if (cb) cb([]); },
      sendMessage: (tabId, msg, cb) => {
        tabsSendCalls.push({ tabId, msg });
        if (cb) cb();
      },
    },
    commands: { onCommand: { addListener: () => {} } },
  };

  const mockFetch = async (url, opts = {}) => {
    fetchCalls.push({ url, opts });
    if (String(url).includes('/video/download-ticket')) {
      const body = JSON.parse(opts.body || '{}');
      return {
        ok: true,
        status: 200,
        json: async () => ({
          ticket: 'mock-ticket-xyz',
          cancelToken: 'mock-cancel-token',
          requestId: body.requestId || 'req_mock_1',
          expiresAt: Date.now() + 120000,
        }),
      };
    }
    if (String(url).includes('/cancel')) {
      return {
        ok: true,
        status: 200,
        json: async () => ({ ok: true, cancelled: true }),
      };
    }
    return { ok: true, status: 200, json: async () => ({}) };
  };

  const sandbox = {
    chrome: mockChrome,
    fetch: mockFetch,
    URL,
    URLSearchParams,
    console: { log: () => {}, warn: () => {}, debug: () => {}, error: () => {} },
    setTimeout,
    clearTimeout,
    Date,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    Promise,
    Error,
    importScripts: (...scripts) => {
      for (const rel of scripts) {
        const abs = path.resolve(EXT_DIR, 'background', rel);
        vm.runInContext(fs.readFileSync(abs, 'utf8'), ctx, { filename: abs });
      }
    },
  };
  sandbox.globalThis = sandbox;
  const ctx = vm.createContext(sandbox);

  const swPath = path.join(EXT_DIR, 'background/service-worker.js');
  vm.runInContext(fs.readFileSync(swPath, 'utf8'), ctx, { filename: swPath });

  function sendMessage(action, data = {}, tabId = 1) {
    return new Promise((resolve) => {
      messageListeners[0]({ action, data }, { tab: { id: tabId } }, resolve);
    });
  }

  return {
    ctx,
    localStore,
    sessionStore,
    downloadItems,
    fetchCalls,
    cancelledDownloads,
    onChangedListeners,
    sendMessage,
    mockChrome,
  };
}

describe('Extension Service Worker & Storage Lifecycle', () => {
  let env;

  beforeEach(() => {
    env = createExtensionSandbox();
  });

  it('creates immediate Preparing record, uses ticket auth (no apiKey in URL/history), and binds single chromeDownloadId', async () => {
    await env.sendMessage('UPDATE_SETTINGS', { apiKey: 'my-secret-api-key', backendUrl: 'http://localhost:3000/api' });

    const res = await env.sendMessage('START_DOWNLOAD', {
      videoId: 'dQw4w9WgXcQ',
      formatId: '137',
      quality: '1080p',
      ext: 'mp4',
      title: 'Test Video',
      type: 'video',
    });

    assert.equal(res.ok, true);
    assert.equal(typeof res.downloadId, 'number');

    // No apiKey in download URL or downloadHistory
    const item = env.downloadItems.get(res.downloadId);
    assert.ok(item);
    assert.equal(item.url.includes('my-secret-api-key'), false);

    const { history } = await env.sendMessage('GET_HISTORY');
    assert.equal(history.length, 1);
    assert.equal(history[0].chromeDownloadId, res.downloadId);
    assert.equal(history[0].status, 'downloading');
    assert.equal(JSON.stringify(history[0]).includes('my-secret-api-key'), false);
    assert.equal(JSON.stringify(history[0]).includes('mock-ticket-xyz'), false);
  });

  it('handles onCreated firing before chrome.downloads.download callback without duplicate history rows', async () => {
    env.mockChrome.downloads._fireOnCreatedBeforeCallback = true;
    env.mockChrome.downloads._delayDownloadCallbackMs = 30;

    const res = await env.sendMessage('START_DOWNLOAD', {
      videoId: 'dQw4w9WgXcQ',
      formatId: '22',
      quality: '720p',
      ext: 'mp4',
      title: 'Race Test',
      type: 'video',
    });

    assert.equal(res.ok, true);
    const { history } = await env.sendMessage('GET_HISTORY');
    assert.equal(history.length, 1);
    assert.equal(history[0].chromeDownloadId, res.downloadId);
  });

  it('cancel during Preparing notifies backend /cancel and prevents late callback from reverting to downloading', async () => {
    env.mockChrome.downloads._delayDownloadCallbackMs = 80;

    const startPromise = env.sendMessage('START_DOWNLOAD', {
      clientId: 'client_cancel_early',
      videoId: 'dQw4w9WgXcQ',
      formatId: '137',
      quality: '1080p',
      ext: 'mp4',
      title: 'Early Cancel',
      type: 'video',
    });

    // Wait a tick for ticket request to finish and pending request to be stored
    await new Promise((r) => setTimeout(r, 20));
    await env.sendMessage('CANCEL_DOWNLOAD', { clientId: 'client_cancel_early' });

    await startPromise;

    const cancelCall = env.fetchCalls.find((c) => String(c.url).includes('/cancel'));
    assert.ok(cancelCall, 'Expected backend cancel endpoint to be called');
    assert.ok(env.cancelledDownloads.length >= 1, 'Expected late chromeDownloadId to be cancelled');

    const { history } = await env.sendMessage('GET_HISTORY');
    assert.equal(history[0].status, 'cancelled');
  });

  it('samples progress via batched search, preserves unknown totalBytes without faking %, and calculates speed', async () => {
    const res = await env.sendMessage('START_DOWNLOAD', {
      videoId: 'dQw4w9WgXcQ',
      formatId: '137',
      quality: '1080p',
      ext: 'mp4',
      title: 'Unknown Size Stream',
      type: 'video',
    });

    const item = env.downloadItems.get(res.downloadId);
    item.totalBytes = 0; // Unknown size (e.g. live mux-stream)
    item.bytesReceived = 1024 * 1024;

    const active1 = await env.sendMessage('GET_ACTIVE_DOWNLOADS');
    assert.equal(active1.downloads.length, 1);
    assert.equal(active1.downloads[0].progress, null);
    assert.equal(active1.downloads[0].totalBytes, 0);
    assert.equal(active1.downloads[0].bytesReceived, 1024 * 1024);

    await new Promise((r) => setTimeout(r, 80));
    item.bytesReceived = 2 * 1024 * 1024;
    const active2 = await env.sendMessage('GET_ACTIVE_DOWNLOADS');
    assert.ok(active2.downloads[0].speedBps > 0, 'Expected positive smoothed speed');
    assert.equal(active2.downloads[0].progress, null);
  });

  it('native Chrome cancellation (USER_CANCELED) updates history to cancelled and notifies backend', async () => {
    const res = await env.sendMessage('START_DOWNLOAD', {
      videoId: 'dQw4w9WgXcQ',
      formatId: '137',
      quality: '1080p',
      ext: 'mp4',
      title: 'Native Cancel',
      type: 'video',
    });

    const item = env.downloadItems.get(res.downloadId);
    item.state = 'interrupted';
    item.error = 'USER_CANCELED';

    await env.onChangedListeners[0]({
      id: res.downloadId,
      state: { current: 'interrupted' },
      error: { current: 'USER_CANCELED' },
    });

    const { history } = await env.sendMessage('GET_HISTORY');
    assert.equal(history[0].status, 'cancelled');
    assert.ok(env.fetchCalls.some((c) => String(c.url).includes('/cancel')));
  });

  it('migrates legacy ytqd_history and preserves active downloads when enforcing MAX_HISTORY', async () => {
    env.localStore.ytqd_history = [
      { id: 'legacy_1', videoId: 'dQw4w9WgXcQ', title: 'Legacy', status: 'complete', size: 5000, timestamp: 1700000000000 },
    ];
    const { history } = await env.sendMessage('GET_HISTORY');
    assert.equal(history.length, 1);
    assert.equal(history[0].status, 'completed');
    assert.equal(history[0].totalBytes, 5000);

    // Insert 1 active download + 105 completed downloads -> active must survive!
    await env.ctx.YTQD_Storage.upsertHistoryRecord({ clientId: 'active_keep', status: 'downloading', title: 'Active' });
    const bulk = [];
    for (let i = 0; i < 105; i++) {
      bulk.push(env.ctx.YTQD_Storage.upsertHistoryRecord({ clientId: `done_${i}`, status: 'completed', title: `Done ${i}` }));
    }
    await Promise.all(bulk);
    const finalHist = await env.ctx.YTQD_Storage.getHistory();
    assert.equal(finalHist.length, 100);
    assert.ok(finalHist.some((h) => h.clientId === 'active_keep'));
  });
});
