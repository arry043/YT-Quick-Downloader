/**
 * YT Quick Download — Download Service
 *
 * Downloads video/audio via yt-dlp to a temp file, then streams it to the
 * HTTP response. We CANNOT use `-o -` (pipe to stdout) because:
 *   - Video+audio merging requires ffmpeg to write to a file
 *   - Audio extraction (-x) also needs a file
 * So we download to a temp file, stream it, then clean up.
 */

const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const logger = require('../utils/logger');
const { sanitizeFilename } = require('../utils/sanitize');
const {
  QUALITY_MAP,
  AUDIO_QUALITY_MAP,
  MAX_CONCURRENT_DOWNLOADS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_DOWNLOAD_FILESIZE,
} = require('../utils/constants');

let activeDownloadCount = 0;

function getYtdlpPath() {
  return process.env.YTDLP_PATH || 'yt-dlp';
}

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || '';
}

function getDownloadBaseDir() {
  const configured = (process.env.DOWNLOAD_DIR || '').trim();
  if (!configured) return os.tmpdir();
  return path.resolve(configured);
}

function getMaxConcurrentDownloads() {
  const parsed = parseInt(process.env.MAX_CONCURRENT_DOWNLOADS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : MAX_CONCURRENT_DOWNLOADS;
}

function getDownloadTimeoutMs() {
  const parsed = parseInt(process.env.DOWNLOAD_TIMEOUT_MS, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : DOWNLOAD_TIMEOUT_MS;
}

/**
 * Create a unique temp directory for this download.
 */
function createTempDir() {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(getDownloadBaseDir(), `ytqd-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Clean up a temp directory and its contents.
 */
function cleanupTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    logger.debug(`Cleaned up temp dir: ${dir}`);
  } catch (err) {
    logger.warn(`Failed to cleanup temp dir ${dir}: ${err.message}`);
  }
}

/**
 * Stream a video/audio download to the HTTP response.
 */
async function streamDownload(videoId, options, res, videoInfo = {}) {
  const maxConcurrent = getMaxConcurrentDownloads();
  if (activeDownloadCount >= maxConcurrent) {
    const err = new Error('Server download capacity reached. Please try again shortly.');
    err.statusCode = 429;
    err.expose = true;
    throw err;
  }

  activeDownloadCount += 1;
  let slotReleased = false;
  const releaseSlot = () => {
    if (!slotReleased) {
      slotReleased = true;
      activeDownloadCount = Math.max(0, activeDownloadCount - 1);
    }
  };

  const { formatId, type, quality } = options;
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const title = sanitizeFilename(videoInfo.title || 'video');
  const tempDir = createTempDir();

  // The output template — yt-dlp will determine the final extension
  const outputTemplate = path.join(tempDir, 'output.%(ext)s');
  const maxFilesize = (process.env.MAX_DOWNLOAD_FILESIZE || MAX_DOWNLOAD_FILESIZE).trim();

  const args = [
    '--no-playlist',
    '--no-warnings',
    '--newline',
    '--max-filesize', maxFilesize,
    '-o', outputTemplate,
  ];

  const ffmpegPath = getFfmpegPath();
  if (ffmpegPath) {
    args.push('--ffmpeg-location', ffmpegPath);
  }

  let expectedExt;
  let contentType;

  if (type === 'audio') {
    const audioFormat = AUDIO_QUALITY_MAP[quality] || 'bestaudio';
    args.push(
      '-f', audioFormat,
      '-x',
      '--audio-format', 'mp3',
      '--audio-quality', quality === '320kbps' ? '0' : '5',
    );
    expectedExt = 'mp3';
    contentType = 'audio/mpeg';
  } else {
    if (formatId) {
      args.push('-f', `${formatId}+bestaudio/best/${formatId}`);
    } else if (quality && QUALITY_MAP[quality.replace('4K (2160p)', '2160p')]) {
      args.push('-f', QUALITY_MAP[quality.replace('4K (2160p)', '2160p')]);
    } else {
      args.push('-f', 'bestvideo[height<=1080]+bestaudio/best[height<=1080]');
    }
    args.push('--merge-output-format', 'mp4');
    expectedExt = 'mp4';
    contentType = 'video/mp4';
  }

  args.push(url);

  const ytdlpPath = getYtdlpPath();
  logger.info(`Downloading to temp: ${ytdlpPath} [video=${videoId}, type=${type}, quality=${quality}]`);

  try {
    // Step 1: Run yt-dlp to download to temp file
    const timeoutMs = getDownloadTimeoutMs();
    await new Promise((resolve, reject) => {
      const proc = spawn(ytdlpPath, args, {
        env: { ...process.env, PYTHONIOENCODING: 'utf-8' },
      });

      let stderrOutput = '';
      let settled = false;
      let killTimer = null;

      const terminateProc = (reason) => {
        if (!proc.killed) {
          proc.kill('SIGTERM');
          killTimer = setTimeout(() => {
            if (!proc.killed) proc.kill('SIGKILL');
          }, 5000);
        }
        if (!settled) {
          settled = true;
          reject(reason);
        }
      };

      const timeoutTimer = setTimeout(() => {
        terminateProc(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s`));
      }, timeoutMs);

      const onClientClose = () => {
        if (!res.writableEnded) {
          logger.debug(`Client disconnected during download for ${videoId}, terminating yt-dlp`);
          terminateProc(new Error('Client disconnected during download'));
        }
      };
      res.on('close', onClientClose);

      const cleanupListeners = () => {
        clearTimeout(timeoutTimer);
        if (killTimer) clearTimeout(killTimer);
        res.removeListener('close', onClientClose);
      };

      proc.stderr.on('data', (chunk) => {
        const line = chunk.toString().trim();
        stderrOutput += line + '\n';
        if (line) logger.debug(`[yt-dlp] ${line}`);
      });

      proc.stdout.on('data', (chunk) => {
        const line = chunk.toString().trim();
        if (line) logger.debug(`[yt-dlp stdout] ${line}`);
      });

      proc.on('error', (err) => {
        cleanupListeners();
        if (settled) return;
        settled = true;
        if (err.code === 'ENOENT') {
          reject(new Error('yt-dlp not found. Install with: pip install yt-dlp'));
        } else {
          reject(err);
        }
      });

      proc.on('close', (code) => {
        cleanupListeners();
        if (settled) return;
        settled = true;
        if (code === 0) {
          resolve();
        } else {
          reject(new Error(stderrOutput.slice(0, 500) || `yt-dlp exited with code ${code}`));
        }
      });
    });

    // Step 2: Find the downloaded file in temp dir
    const files = fs.readdirSync(tempDir);
    if (files.length === 0) {
      throw new Error('yt-dlp produced no output file');
    }

    // Prefer the expected extension, fall back to first file
    let outputFile = files.find(f => f.endsWith(`.${expectedExt}`));
    if (!outputFile) outputFile = files[0];

    const filePath = path.join(tempDir, outputFile);
    const stat = fs.statSync(filePath);
    const actualExt = path.extname(outputFile).slice(1) || expectedExt;

    // Update content type based on actual file
    if (actualExt === 'webm') contentType = type === 'audio' ? 'audio/webm' : 'video/webm';
    else if (actualExt === 'mkv') contentType = 'video/x-matroska';

    const filename = `${title} - ${quality || type || 'download'}.${actualExt}`;

    logger.info(`Streaming file: ${filePath} (${stat.size} bytes) as ${filename}`);

    // Step 3: Stream the file to the response
    res.setHeader('Content-Type', contentType);
    res.setHeader('Content-Length', stat.size);
    res.setHeader('Content-Disposition', buildContentDisposition(filename));

    const readStream = fs.createReadStream(filePath);

    readStream.pipe(res);

    readStream.on('end', () => {
      logger.info(`Download complete for video ${videoId}`);
      releaseSlot();
      cleanupTempDir(tempDir);
    });

    readStream.on('error', (err) => {
      logger.error(`File stream error: ${err.message}`);
      releaseSlot();
      cleanupTempDir(tempDir);
      if (!res.headersSent) {
        res.status(500).json({ error: 'Failed to stream file.' });
      } else {
        res.destroy();
      }
    });

    // Cleanup on client disconnect
    res.on('close', () => {
      readStream.destroy();
      releaseSlot();
      // Delay cleanup to avoid deleting while stream finalizes
      setTimeout(() => cleanupTempDir(tempDir), 2000);
    });

  } catch (err) {
    releaseSlot();
    cleanupTempDir(tempDir);
    throw err;
  }
}

/**
 * Build a safe Content-Disposition header value.
 * Uses RFC 5987 for Unicode filename support.
 */
function buildContentDisposition(name) {
  const asciiFallback = name
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[<>:"/\\|?*]/g, '_')
    .replace(/_{2,}/g, '_')
    .trim() || 'download';

  const utf8Encoded = encodeURIComponent(name)
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29');

  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

module.exports = { streamDownload };
