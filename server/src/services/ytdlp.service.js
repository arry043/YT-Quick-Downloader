/**
 * YT Quick Download — yt-dlp Service
 *
 * Wraps the yt-dlp binary (spawned as child process) to:
 * - Extract available formats and metadata
 * - Get direct download URLs
 * - Handle edge cases via error pattern matching
 *
 * yt-dlp is preferred over ytdl-core because it's actively maintained,
 * handles signature decryption reliably, and can self-update.
 */

const { spawn } = require('child_process');
const path = require('path');
const logger = require('../utils/logger');
const { ERROR_PATTERNS, FORMAT_CACHE_TTL } = require('../utils/constants');
const processManager = require('./process-manager.service');
const { normalizeVideoCodec, normalizeAudioCodec } = require('./media/codec-compatibility.service');

// In-memory cache for format data
const formatCache = new Map();

/**
 * Get the yt-dlp binary path.
 */
function getYtdlpPath() {
  return process.env.YTDLP_PATH || 'yt-dlp';
}

/**
 * Build anonymous-only yt-dlp arguments.
 * Always includes --ignore-config so external yt-dlp config files cannot
 * enable browser cookie extraction or Keychain access.
 */
function buildAnonymousYtdlpArgs(args = []) {
  const sanitized = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--cookies' || arg === '--cookies-from-browser') {
      i += 1; // skip value
      continue;
    }
    if (typeof arg === 'string' && (arg.startsWith('--cookies=') || arg.startsWith('--cookies-from-browser='))) {
      continue;
    }
    sanitized.push(arg);
  }
  if (!sanitized.includes('--ignore-config')) {
    sanitized.unshift('--ignore-config');
  }
  return sanitized;
}

function buildSanitizedYtdlpEnv() {
  const env = { ...process.env, PYTHONIOENCODING: 'utf-8' };
  delete env.YTDLP_COOKIES_FROM_BROWSER;
  delete env.YTDLP_COOKIES_FILE;
  return env;
}

/**
 * Run yt-dlp with given arguments and return stdout as string.
 * @param {string[]} args
 * @returns {Promise<string>}
 */
function runYtdlp(args, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Cancelled by client');
      err.isCancelled = true;
      err.statusCode = 499;
      reject(err);
      return;
    }

    const ytdlpPath = getYtdlpPath();
    const finalArgs = buildAnonymousYtdlpArgs(args);
    logger.debug(`Running: ${ytdlpPath} ${finalArgs.join(' ')}`);

    const proc = processManager.spawnManaged(ytdlpPath, finalArgs, {
      timeout: 60000,
      env: buildSanitizedYtdlpEnv(),
    });

    let stdout = '';
    const stderr = processManager.createBoundedStderr(4096);
    let settled = false;

    const onAbort = () => {
      processManager.terminateProcess(proc).catch(() => {});
      if (!settled) {
        settled = true;
        const err = new Error('Cancelled by client');
        err.isCancelled = true;
        err.statusCode = 499;
        reject(err);
      }
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    proc.stdout.on('data', (chunk) => { stdout += chunk.toString(); });
    proc.stderr.on('data', (chunk) => { stderr.append(chunk); });

    proc.on('close', (code) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve(stdout);
      } else {
        const errorMsg = stderr.get() || stdout || `yt-dlp exited with code ${code}`;
        // Check for known error patterns
        const knownError = detectKnownError(errorMsg);
        if (knownError) {
          const err = new Error(knownError.message);
          err.statusCode = knownError.statusCode;
          err.expose = true;
          reject(err);
        } else {
          reject(new Error(`yt-dlp error: ${errorMsg.slice(0, 300)}`));
        }
      }
    });

    proc.on('error', (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (settled) return;
      settled = true;
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp not found. Please install yt-dlp: pip install yt-dlp'));
      } else {
        reject(err);
      }
    });
  });
}

/**
 * Detect known YouTube error patterns from yt-dlp output.
 */
function detectKnownError(errorText) {
  for (const [key, pattern] of Object.entries(ERROR_PATTERNS)) {
    if (pattern.test(errorText)) {
      const messages = {
        BOT_CHECK:       {
          message: 'YouTube temporarily blocked anonymous access for this video (bot verification required). Publicly accessible videos work without sign-in; please try again later or try another video.',
          statusCode: 403,
        },
        AGE_RESTRICTED:  { message: 'This video is age-restricted and cannot be downloaded anonymously.', statusCode: 403 },
        LIVE_STREAM:     { message: 'Live streams cannot be downloaded.', statusCode: 400 },
        UNAVAILABLE:     { message: 'This video is unavailable.', statusCode: 404 },
        PRIVATE:         { message: 'This video is private.', statusCode: 403 },
        PREMIUM:         { message: 'This video requires a YouTube Premium subscription.', statusCode: 403 },
        REGION_BLOCKED:  { message: 'This video is not available in your region.', statusCode: 451 },
        REMOVED:         { message: 'This video has been removed.', statusCode: 410 },
      };
      return messages[key];
    }
  }
  return null;
}

/**
 * Get video metadata and available formats.
 * @param {string} videoId
 * @returns {Promise<Object>} Parsed format data
 */
async function getFormats(videoId) {
  // Check cache
  const cached = formatCache.get(videoId);
  if (cached && Date.now() - cached.time < FORMAT_CACHE_TTL) {
    logger.debug(`Cache hit for video: ${videoId}`);
    return cached.data;
  }

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const rawJson = await runYtdlp([
    '-J',                       // Output JSON
    '--no-playlist',            // Single video only
    '--no-warnings',
    url,
  ]);

  let info;
  try {
    info = JSON.parse(rawJson);
  } catch (parseErr) {
    throw new Error(`Failed to parse yt-dlp metadata JSON: ${parseErr.message}`);
  }
  const result = parseFormats(info);

  // Cache the parsed result and the raw info
  formatCache.set(videoId, { data: result, raw: info, time: Date.now() });

  // Clean cache if too large
  if (formatCache.size > 50) {
    const entries = [...formatCache.entries()].sort((a, b) => a[1].time - b[1].time);
    for (let i = 0; i < entries.length - 30; i++) {
      formatCache.delete(entries[i][0]);
    }
  }

  return result;
}

/**
 * Parse yt-dlp JSON output into a clean format list.
 */
function parseFormats(info) {
  const formats = (info.formats || []);
  const videoFormats = [];
  const audioFormats = [];
  const seenQualities = new Set();

  // Sort formats by quality (higher first)
  const sorted = [...formats].sort((a, b) => (b.height || 0) - (a.height || 0));

  for (const fmt of sorted) {
    const hasVideo = fmt.vcodec && fmt.vcodec !== 'none';
    const hasAudio = fmt.acodec && fmt.acodec !== 'none';

    // Skip HLS/m3u8 streaming protocols which lack filesizes and are bad for downloading
    if (fmt.protocol && (fmt.protocol.includes('m3u8') || fmt.protocol.includes('manifest'))) {
      continue;
    }

    if (hasVideo) {
      const height = fmt.height;
      if (!height) continue;

      const qualityLabel = height >= 2160 ? '4K (2160p)'
        : height >= 1440 ? '1440p'
        : height >= 1080 ? '1080p'
        : height >= 720 ? '720p'
        : height >= 480 ? '480p'
        : height >= 360 ? '360p'
        : `${height}p`;

      const key = `video-${height}`;
      if (seenQualities.has(key)) continue;
      seenQualities.add(key);

      const normVCodec = normalizeVideoCodec(fmt.vcodec);
      const normACodec = hasAudio ? normalizeAudioCodec(fmt.acodec) : 'aac';
      const isCompatibleMp4 = normVCodec === 'h264' || normVCodec === 'hevc';

      videoFormats.push({
        formatId: fmt.format_id,
        type: 'video',
        quality: qualityLabel,
        height: height,
        ext: fmt.ext || 'mp4',
        filesize: fmt.filesize || null,
        filesizeApprox: fmt.filesize_approx || null,
        vcodec: fmt.vcodec,
        acodec: hasAudio ? fmt.acodec : 'merged',
        videoCodec: normVCodec,
        audioCodec: normACodec,
        dynamicRange: fmt.dynamic_range || 'SDR',
        compatibility: isCompatibleMp4 ? 'compatible' : 'conversion_recommended',
        fps: fmt.fps,
        tbr: fmt.tbr,
      });
    } else if (hasAudio && !hasVideo) {
      const abr = fmt.abr || fmt.tbr || 0;
      const roundedAbr = Math.round(abr);
      const qualityLabel = abr >= 256 ? '320kbps'
        : abr >= 160 ? '192kbps'
        : abr >= 96 ? '128kbps'
        : roundedAbr > 0 ? `${roundedAbr}kbps`
        : '128kbps';
      const key = `audio-${qualityLabel}`;
      if (seenQualities.has(key)) continue;
      seenQualities.add(key);

      audioFormats.push({
        formatId: fmt.format_id,
        type: 'audio',
        quality: qualityLabel,
        ext: 'mp3',
        filesize: fmt.filesize || null,
        filesizeApprox: fmt.filesize_approx || null,
        acodec: fmt.acodec,
        abr: abr,
      });
    }
  }

  // Sort: video by height desc, audio by bitrate desc
  videoFormats.sort((a, b) => (b.height || 0) - (a.height || 0));
  audioFormats.sort((a, b) => (b.abr || 0) - (a.abr || 0));

  return {
    title: info.title || 'Unknown',
    duration: info.duration_string || formatDuration(info.duration),
    thumbnail: info.thumbnail || null,
    uploader: info.uploader || null,
    viewCount: info.view_count || null,
    formats: [...videoFormats, ...audioFormats],
    videoTitle: info.title || 'video',
    isLive: info.is_live || false,
  };
}

/**
 * Format seconds to HH:MM:SS string.
 */
function formatDuration(seconds) {
  if (!seconds) return null;
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = Math.floor(seconds % 60);
  if (h > 0) return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}`;
  return `${m}:${String(s).padStart(2, '0')}`;
}

/**
 * Get video info (title, thumbnail, etc.) without full format list.
 */
async function getInfo(videoId) {
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const rawJson = await runYtdlp([
    '-J',
    '--no-playlist',
    '--skip-download',
    url,
  ]);
  let info;
  try {
    info = JSON.parse(rawJson);
  } catch (parseErr) {
    throw new Error(`Failed to parse yt-dlp info JSON: ${parseErr.message}`);
  }
  return {
    title: info.title,
    thumbnail: info.thumbnail,
    duration: info.duration_string || formatDuration(info.duration),
    uploader: info.uploader,
    viewCount: info.view_count,
    isLive: info.is_live || false,
  };
}

/**
  * Helper to fetch the size of a direct URL using HEAD or Range GET request.
  */
async function fetchUrlSize(url) {
  if (!url) return null;
  
  // Try HEAD request first
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    
    const response = await fetch(url, {
      method: 'HEAD',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      },
      signal: controller.signal,
    });
    
    clearTimeout(timeoutId);

    if (response.ok) {
      const cl = response.headers.get('content-length');
      if (cl) {
        const size = parseInt(cl, 10);
        if (size > 0) return size;
      }
    }
  } catch (err) {
    logger.debug(`HEAD request failed for format size: ${err.message}. Trying GET with Range.`);
  }

  // Fallback: GET request with Range: bytes=0-0
  try {
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), 5000);
    
    const response = await fetch(url, {
      method: 'GET',
      headers: {
        'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
        'Range': 'bytes=0-0',
      },
      signal: controller.signal,
    });
    
    clearTimeout(timeoutId);

    if (response.ok || response.status === 206) {
      const cr = response.headers.get('content-range');
      if (cr) {
        const match = cr.match(/bytes \d+-\d+\/(\d+)/);
        if (match) {
          return parseInt(match[1], 10);
        }
      }
      const cl = response.headers.get('content-length');
      if (cl && response.status !== 206) {
        return parseInt(cl, 10);
      }
    }
  } catch (err) {
    logger.error(`Failed to fetch size for URL via GET/Range: ${err.message}`);
  }
  
  return null;
}

/**
 * Resolves the exact filesize of a specific format.
 * If it is a video-only format, it also adds the size of the best audio format.
 */
async function getFormatFilesize(videoId, formatId) {
  let cached = formatCache.get(videoId);
  let raw = cached?.raw;
  
  if (!raw) {
    await getFormats(videoId);
    cached = formatCache.get(videoId);
    raw = cached?.raw;
  }
  
  if (!raw || !raw.formats) {
    throw new Error('Formats list unavailable');
  }

  const target = raw.formats.find(f => String(f.format_id) === String(formatId));
  if (!target) {
    throw new Error(`Format ID ${formatId} not found in metadata`);
  }

  let totalSize = 0;

  // 1. Get size of target format
  if (target.filesize) {
    totalSize += target.filesize;
  } else if (target.filesize_approx) {
    totalSize += target.filesize_approx;
  } else if (target.url) {
    const size = await fetchUrlSize(target.url);
    if (size) totalSize += size;
  }

  // 2. If it is video-only, add best audio size since they will be merged during download
  const isVideoOnly = target.vcodec && target.vcodec !== 'none' && (!target.acodec || target.acodec === 'none');
  if (isVideoOnly) {
    const audioFormats = raw.formats.filter(f => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none'));
    const sortedAudio = [...audioFormats].sort((a, b) => (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0));
    const bestAudio = sortedAudio[0];
    
    if (bestAudio) {
      if (bestAudio.filesize) {
        totalSize += bestAudio.filesize;
      } else if (bestAudio.filesize_approx) {
        totalSize += bestAudio.filesize_approx;
      } else if (bestAudio.url) {
        const audioSize = await fetchUrlSize(bestAudio.url);
        if (audioSize) totalSize += audioSize;
      }
    }
  }

  return totalSize > 0 ? totalSize : null;
}

/**
 * Get raw yt-dlp info JSON (cached for FORMAT_CACHE_TTL).
 * @param {string} videoId
 * @param {{ signal?: AbortSignal }} options
 * @returns {Promise<Object>}
 */
async function getRawInfo(videoId, { signal } = {}) {
  const cached = formatCache.get(videoId);
  if (cached && cached.raw && Date.now() - cached.time < FORMAT_CACHE_TTL) {
    logger.debug(`Raw info cache hit for video: ${videoId}`);
    return cached.raw;
  }

  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const rawJson = await runYtdlp([
    '-J',
    '--no-playlist',
    '--no-warnings',
    url,
  ], { signal });

  let info;
  try {
    info = JSON.parse(rawJson);
  } catch (parseErr) {
    throw new Error(`Failed to parse yt-dlp metadata JSON: ${parseErr.message}`);
  }

  const result = parseFormats(info);
  formatCache.set(videoId, { data: result, raw: info, time: Date.now() });

  if (formatCache.size > 50) {
    const entries = [...formatCache.entries()].sort((a, b) => a[1].time - b[1].time);
    for (let i = 0; i < entries.length - 30; i++) {
      formatCache.delete(entries[i][0]);
    }
  }

  return info;
}

module.exports = { getFormats, getRawInfo, getInfo, getYtdlpPath, buildAnonymousYtdlpArgs, buildSanitizedYtdlpEnv, getFormatFilesize, parseFormats, detectKnownError };
