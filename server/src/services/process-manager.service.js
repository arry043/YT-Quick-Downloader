/**
 * YT Quick Download — Process & Request Lifecycle Manager
 *
 * Manages active download requests, child processes (yt-dlp, ffmpeg),
 * process-group termination (SIGTERM -> bounded grace -> SIGKILL),
 * pre-ID / pre-registration cancellation tombstones, and concurrency slots.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const logger = require('../utils/logger');
const { MAX_CONCURRENT_DOWNLOADS, PROCESS_KILL_GRACE_MS } = require('../utils/constants');

const MAX_ACTIVE_REQUESTS = 200;
const MAX_TERMINAL_REQUESTS = 500;
const TOMBSTONE_TTL_MS = 2 * 60 * 1000;
const TERMINAL_TTL_MS = 5 * 60 * 1000;
const ORPHAN_TEMP_MAX_AGE_MS = 60 * 60 * 1000;

const activeRequests = new Map();
const cancelledTombstones = new Map();
const terminalRequests = new Map();
let activeDownloadCount = 0;
let activeTranscodeCount = 0;
let activeRemuxCount = 0;

function getMaxConcurrentTranscodes() {
  const parsed = parseInt(process.env.MAX_CONCURRENT_TRANSCODES, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function getMaxConcurrentRemuxes() {
  const parsed = parseInt(process.env.MAX_CONCURRENT_REMUXES, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 3;
}

function acquireProcessingSlot(kind = 'remux') {
  if (kind === 'transcode') {
    const maxT = getMaxConcurrentTranscodes();
    if (activeTranscodeCount >= maxT) {
      const err = new Error('Server transcode capacity reached. Please wait for the current conversion to finish.');
      err.statusCode = 429;
      err.expose = true;
      throw err;
    }
    activeTranscodeCount += 1;
    let released = false;
    return () => {
      if (!released) {
        released = true;
        activeTranscodeCount = Math.max(0, activeTranscodeCount - 1);
      }
    };
  }

  const maxR = getMaxConcurrentRemuxes();
  if (activeRemuxCount >= maxR) {
    const err = new Error('Server remux capacity reached. Please try again shortly.');
    err.statusCode = 429;
    err.expose = true;
    throw err;
  }
  activeRemuxCount += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeRemuxCount = Math.max(0, activeRemuxCount - 1);
    }
  };
}

function getMaxConcurrentDownloads() {
  const parsed = parseInt(process.env.MAX_CONCURRENT_DOWNLOADS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : MAX_CONCURRENT_DOWNLOADS;
}

function getKillGraceMs() {
  const parsed = parseInt(process.env.PROCESS_KILL_GRACE_MS, 10);
  return Number.isFinite(parsed) && parsed >= 100 ? parsed : PROCESS_KILL_GRACE_MS;
}

function getDownloadBaseDir() {
  const configured = (process.env.DOWNLOAD_DIR || '').trim();
  if (!configured) return os.tmpdir();
  return path.resolve(configured);
}

function hashOwnerToken(token) {
  if (!token) return 'public';
  return crypto.createHash('sha256').update(String(token)).digest('hex').slice(0, 16);
}

function pruneTombstones() {
  const now = Date.now();
  for (const [id, entry] of cancelledTombstones.entries()) {
    if (now - entry.createdAt > TOMBSTONE_TTL_MS) {
      cancelledTombstones.delete(id);
    }
  }
  for (const [id, entry] of terminalRequests.entries()) {
    if (now - entry.finishedAt > TERMINAL_TTL_MS) {
      terminalRequests.delete(id);
    }
  }
}

/**
 * Acquire a concurrency slot. Throws 429 if capacity is reached.
 * Returns an idempotent release function.
 */
function acquireSlot() {
  const maxConcurrent = getMaxConcurrentDownloads();
  if (activeDownloadCount >= maxConcurrent) {
    const err = new Error('Server download capacity reached. Please try again shortly.');
    err.statusCode = 429;
    err.expose = true;
    throw err;
  }
  activeDownloadCount += 1;
  let released = false;
  return () => {
    if (!released) {
      released = true;
      activeDownloadCount = Math.max(0, activeDownloadCount - 1);
    }
  };
}

function getActiveCount() {
  return activeDownloadCount;
}

/**
 * Spawn a child process in its own process group (on POSIX) with exit tracking.
 * @param {string} command
 * @param {string[]} args
 * @param {Object} options
 * @returns {import('child_process').ChildProcess}
 */
function spawnManaged(command, args, options = {}) {
  const isPosix = process.platform !== 'win32';
  const proc = spawn(command, args, {
    ...options,
    shell: false,
    detached: isPosix,
    env: options.env || { ...process.env, PYTHONIOENCODING: 'utf-8' },
  });

  proc._ytqdExited = false;
  proc._ytqdGroup = isPosix;

  const markExited = () => {
    proc._ytqdExited = true;
  };
  proc.once('exit', markExited);
  proc.once('close', markExited);

  return proc;
}

/**
 * Send a signal to a process and its POSIX process group if detached.
 */
function sendSignalToProcess(proc, signal) {
  if (!proc || proc._ytqdExited || typeof proc.pid !== 'number') return;
  if (proc._ytqdGroup && process.platform !== 'win32') {
    try {
      process.kill(-proc.pid, signal);
      return;
    } catch (err) {
      if (err.code === 'ESRCH') {
        proc._ytqdExited = true;
        return;
      }
      // Fall back to direct pid kill if group kill fails
    }
  }
  try {
    proc.kill(signal);
  } catch (err) {
    if (err.code === 'ESRCH') {
      proc._ytqdExited = true;
    }
  }
}

/**
 * Gracefully terminate a child process and all its descendants:
 * SIGTERM -> bounded wait -> SIGKILL if still alive.
 * Tracks actual exit/close events rather than proc.killed.
 */
function terminateProcess(proc, graceMs = getKillGraceMs()) {
  if (!proc || proc._ytqdExited || typeof proc.pid !== 'number') {
    return Promise.resolve();
  }

  return new Promise((resolve) => {
    let settled = false;
    let killTimer = null;
    let hardTimer = null;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (killTimer) clearTimeout(killTimer);
      if (hardTimer) clearTimeout(hardTimer);
      proc.removeListener('exit', onExit);
      proc.removeListener('close', onExit);
      resolve();
    };

    const onExit = () => {
      proc._ytqdExited = true;
      finish();
    };

    proc.once('exit', onExit);
    proc.once('close', onExit);

    sendSignalToProcess(proc, 'SIGTERM');

    killTimer = setTimeout(() => {
      if (!proc._ytqdExited) {
        logger.debug(`Escalating to SIGKILL for pid=${proc.pid}`);
        sendSignalToProcess(proc, 'SIGKILL');
      }
      hardTimer = setTimeout(finish, 500);
    }, graceMs);
  });
}

/**
 * Create a bounded stderr collector (keeps last maxBytes of stderr).
 */
function createBoundedStderr(maxBytes = 4096) {
  let buffer = '';
  return {
    append(chunk) {
      const str = chunk.toString();
      buffer += str;
      if (buffer.length > maxBytes) {
        buffer = buffer.slice(buffer.length - maxBytes);
      }
    },
    get() {
      return buffer.trim();
    },
  };
}

/**
 * Register an active download request.
 * Throws if the requestId is already active (duplicate prevention)
 * or was already cancelled before registration.
 */
function registerRequest(requestId, { videoId, ownerToken, cancelToken } = {}) {
  pruneTombstones();

  if (requestId && cancelledTombstones.has(requestId)) {
    const tombstone = cancelledTombstones.get(requestId);
    const ownerMatches = !tombstone.ownerHash || tombstone.ownerHash === hashOwnerToken(ownerToken);
    const cancelMatches = Boolean(tombstone.cancelTokenHash && cancelToken && tombstone.cancelTokenHash === hashCancelToken(cancelToken));
    if (ownerMatches || cancelMatches) {
      cancelledTombstones.delete(requestId);
      const err = new Error('Download was cancelled before startup.');
      err.statusCode = 499;
      err.isCancelled = true;
      err.expose = true;
      throw err;
    }
  }

  if (requestId && activeRequests.has(requestId)) {
    const err = new Error('Duplicate download request is already in progress.');
    err.statusCode = 409;
    err.expose = true;
    throw err;
  }

  if (activeRequests.size >= MAX_ACTIVE_REQUESTS) {
    const oldestKey = activeRequests.keys().next().value;
    if (oldestKey) {
      const oldest = activeRequests.get(oldestKey);
      if (oldest && Date.now() - oldest.createdAt > 30 * 60 * 1000) {
        cleanupRequest(oldest, { terminalOutcome: 'already_failed' }).catch(() => {});
        activeRequests.delete(oldestKey);
      }
    }
  }

  const controller = new AbortController();
  const entry = {
    requestId: requestId || crypto.randomBytes(12).toString('hex'),
    videoId: videoId || '',
    ownerHash: hashOwnerToken(ownerToken),
    cancelTokenHash: cancelToken ? hashOwnerToken(cancelToken) : null,
    controller,
    children: new Set(),
    streams: new Set(),
    tempDirs: new Set(),
    cancelled: false,
    progress: null,
    createdAt: Date.now(),
    addChild(proc) {
      if (!proc) return;
      this.children.add(proc);
      const remove = () => this.children.delete(proc);
      proc.once('exit', remove);
      proc.once('close', remove);
      if (this.cancelled) {
        terminateProcess(proc);
      }
    },
    addStream(stream) {
      if (!stream) return;
      this.streams.add(stream);
      const remove = () => this.streams.delete(stream);
      stream.once('close', remove);
      stream.once('end', remove);
      stream.once('error', remove);
      if (this.cancelled) {
        try { stream.destroy(); } catch { /* ignore */ }
      }
    },
    addTempDir(dir) {
      if (dir) this.tempDirs.add(dir);
    },
  };

  activeRequests.set(entry.requestId, entry);
  return entry;
}

/**
 * Clean up all resources associated with a request entry (idempotent).
 */
async function cleanupRequest(entry, { terminalOutcome = null } = {}) {
  if (!entry) return { cleanupComplete: true, durationMs: 0 };
  if (entry._cleanupPromise) {
    return entry._cleanupPromise;
  }

  entry._cleanupPromise = (async () => {
    const t0 = Date.now();
    // Keep ownership and duplicate checks live until terminal state is published.

    const activeStreams = entry.streams.size;
    const activeProcs = entry.children.size;

    if (String(process.env.ENABLE_DOWNLOAD_METRICS || '').toLowerCase() === 'true') {
      logger.info(`[CLEANUP_START] requestId=${entry.requestId} activeStreams=${activeStreams} activeProcesses=${activeProcs}`);
    }

    for (const stream of [...entry.streams]) {
      try {
        if (!stream.destroyed) stream.destroy();
      } catch { /* ignore */ }
    }
    for (const stream of entry.streams) {
      if (stream.destroyed) entry.streams.delete(stream);
    }

    const terminations = [...entry.children].map((proc) => terminateProcess(proc));
    await Promise.all(terminations);
    // addChild removes children only on exit/close, even if termination times out.

    for (const dir of [...entry.tempDirs]) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        entry.tempDirs.delete(dir);
      } catch (err) {
        logger.warn(`Failed to cleanup temp dir ${dir}: ${err.message}`);
      }
    }


    const outcome = terminalOutcome || (entry.cancelled ? 'already_cancelled' : 'already_completed');
    if (terminalRequests.size >= MAX_TERMINAL_REQUESTS) {
      const oldest = terminalRequests.keys().next().value;
      if (oldest) terminalRequests.delete(oldest);
    }
    const durationMs = Date.now() - t0;
    const cleanupComplete = entry.streams.size === 0 && entry.children.size === 0 && entry.tempDirs.size === 0;
    activeRequests.delete(entry.requestId);
    terminalRequests.set(entry.requestId, {
      cleanupComplete,
      outcome,
      ownerHash: entry.ownerHash,
      cancelTokenHash: entry.cancelTokenHash,
      finishedAt: Date.now(),
    });

    if (String(process.env.ENABLE_DOWNLOAD_METRICS || '').toLowerCase() === 'true') {
      logger.info(`[CLEANUP_COMPLETE] requestId=${entry.requestId} activeProcesses=${entry.children.size} activeStreams=${entry.streams.size} tempDirs=${entry.tempDirs.size} cleanupComplete=${cleanupComplete} durationMs=${durationMs}`);
    }

    return { cleanupComplete, durationMs };
  })();

  return entry._cleanupPromise;
}

/**
 * Cancel an active, terminal, or pending-registration request by requestId.
 * Returns explicit idempotent outcomes and verifies ownership.
 */
async function cancelRequest(requestId, { ownerToken, cancelToken } = {}) {
  pruneTombstones();
  if (!requestId) {
    return { found: false, cancelled: false, outcome: 'not_found', cleanupComplete: true };
  }

  const callerOwnerHash = hashOwnerToken(ownerToken);
  const callerCancelHash = cancelToken ? hashOwnerToken(cancelToken) : null;

  const entry = activeRequests.get(requestId);
  if (!entry) {
    // Check recent terminal requests first (e.g., Chrome closed HTTP socket just before /cancel arrived)
    const terminal = terminalRequests.get(requestId);
    if (terminal) {
      const ownerMatches = terminal.ownerHash === callerOwnerHash;
      const cancelTokenMatches = Boolean(terminal.cancelTokenHash && callerCancelHash && terminal.cancelTokenHash === callerCancelHash);
      if (!ownerMatches && !cancelTokenMatches) {
        const err = new Error('Forbidden: cannot cancel another user\'s download.');
        err.statusCode = 403;
        err.expose = true;
        throw err;
      }
      return {
        found: true,
        cancelled: terminal.outcome === 'already_cancelled',
        outcome: terminal.outcome,
        cleanupComplete: terminal.cleanupComplete,
      };
    }

    // Store tombstone in case the download request arrives slightly after cancel
    cancelledTombstones.set(requestId, {
      ownerHash: callerOwnerHash,
      cancelTokenHash: callerCancelHash,
      createdAt: Date.now(),
    });
    return {
      found: false,
      cancelled: true,
      tombstone: true,
      outcome: 'cancellation_pending',
      cleanupComplete: false,
    };
  }

  const ownerMatches = entry.ownerHash === callerOwnerHash;
  const cancelTokenMatches = Boolean(entry.cancelTokenHash && callerCancelHash && entry.cancelTokenHash === callerCancelHash);

  if (!ownerMatches && !cancelTokenMatches) {
    const err = new Error('Forbidden: cannot cancel another user\'s download.');
    err.statusCode = 403;
    err.expose = true;
    throw err;
  }

  if (entry._cleanupPromise) {
    return {
      found: true,
      cancelled: entry.cancelled,
      outcome: entry.cancelled ? 'cancellation_pending' : 'cleanup_pending',
      cleanupComplete: false,
    };
  }

  const wasAlreadyCancelled = entry.cancelled;
  entry.cancelled = true;
  if (!entry.controller.signal.aborted) {
    entry.controller.abort(new Error('Cancelled by client'));
  }

  const cleanupResult = await cleanupRequest(entry, { terminalOutcome: 'already_cancelled' });
  return {
    found: true,
    cancelled: true,
    outcome: wasAlreadyCancelled ? 'already_cancelled' : 'cancelled',
    cleanupComplete: cleanupResult.cleanupComplete,
  };
}

/**
 * Terminate all active requests and child processes (for server shutdown).
 */
async function terminateAll() {
  const entries = [...activeRequests.values()];
  await Promise.all(entries.map((entry) => {
    entry.cancelled = true;
    if (!entry.controller.signal.aborted) {
      entry.controller.abort(new Error('Server shutting down'));
    }
    return cleanupRequest(entry);
  }));
}

/**
 * Remove stale orphaned ytqd-* temp directories older than maxAgeMs.
 */
function cleanupOrphanTempDirs(maxAgeMs = ORPHAN_TEMP_MAX_AGE_MS) {
  const baseDir = getDownloadBaseDir();
  try {
    const entries = fs.readdirSync(baseDir, { withFileTypes: true });
    const now = Date.now();
    let removed = 0;
    for (const dirent of entries) {
      if (!dirent.isDirectory() || !dirent.name.startsWith('ytqd-')) continue;
      const fullPath = path.join(baseDir, dirent.name);
      try {
        const stat = fs.statSync(fullPath);
        if (now - stat.mtimeMs > maxAgeMs) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          removed += 1;
        }
      } catch { /* ignore individual stat/rm errors */ }
    }
    if (removed > 0) {
      logger.info(`Cleaned up ${removed} orphaned temp download director${removed === 1 ? 'y' : 'ies'}.`);
    }
  } catch (err) {
    logger.debug(`Orphan temp dir scan skipped: ${err.message}`);
  }
}

function updateRequestProgress(requestId, progressPatch) {
  const entry = activeRequests.get(requestId);
  if (!entry) return;
  entry.progress = {
    ...(entry.progress || {}),
    ...progressPatch,
    updatedAt: Date.now(),
  };
}

function getRequestProgress(requestId, { ownerToken, cancelToken } = {}) {
  if (!requestId) return null;
  const callerOwnerHash = hashOwnerToken(ownerToken);
  const callerCancelHash = cancelToken ? hashOwnerToken(cancelToken) : null;

  const entry = activeRequests.get(requestId);
  if (entry) {
    const ownerMatches = entry.ownerHash === callerOwnerHash;
    const cancelMatches = Boolean(entry.cancelTokenHash && callerCancelHash && entry.cancelTokenHash === callerCancelHash);
    if (!ownerMatches && !cancelMatches) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      err.expose = true;
      throw err;
    }
    return entry.progress || { stage: 'preparing' };
  }

  const terminal = terminalRequests.get(requestId);
  if (terminal) {
    const ownerMatches = terminal.ownerHash === callerOwnerHash;
    const cancelMatches = Boolean(terminal.cancelTokenHash && callerCancelHash && terminal.cancelTokenHash === callerCancelHash);
    if (!ownerMatches && !cancelMatches) {
      const err = new Error('Forbidden');
      err.statusCode = 403;
      err.expose = true;
      throw err;
    }
    return { stage: terminal.outcome === 'already_completed' ? 'completed' : terminal.outcome === 'already_failed' ? 'failed' : 'cancelled' };
  }
  return null;
}

module.exports = {
  acquireSlot,
  acquireProcessingSlot,
  getActiveCount,
  spawnManaged,
  terminateProcess,
  createBoundedStderr,
  registerRequest,
  cleanupRequest,
  cancelRequest,
  updateRequestProgress,
  getRequestProgress,
  terminateAll,
  cleanupOrphanTempDirs,
  getDownloadBaseDir,
};
