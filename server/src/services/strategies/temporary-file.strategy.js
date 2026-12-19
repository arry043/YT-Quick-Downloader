/**
 * YT Quick Download — Strategy D: Controlled Compatibility Fallback
 *
 * Used only when real-time streaming is not possible (e.g. manifest/HLS formats
 * or non-seekable input incompatibility before response commitment).
 * Downloads to a unique per-request temp directory, streams with exact
 * Content-Length, and guarantees cleanup on completion, cancellation, or error.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const streamService = require('../stream.service');
const processManager = require('../process-manager.service');
const { buildAnonymousYtdlpArgs, buildSanitizedYtdlpEnv } = require('../ytdlp.service');
const logger = require('../../utils/logger');
const {
  QUALITY_MAP,
  AUDIO_QUALITY_MAP,
  MAX_DOWNLOAD_FILESIZE,
} = require('../../utils/constants');

function getYtdlpPath() {
  return process.env.YTDLP_PATH || 'yt-dlp';
}

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || '';
}

function createTempDir(entry) {
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(processManager.getDownloadBaseDir(), `ytqd-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  entry.addTempDir(dir);
  return dir;
}

async function executeTemporaryFile({
  videoId,
  options,
  title,
  res,
  entry,
  maxBytes,
  timeoutMs,
  onFirstByte,
}) {
  const { formatId, type, quality } = options;
  const url = `https://www.youtube.com/watch?v=${videoId}`;
  const tempDir = createTempDir(entry);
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
      '--audio-quality', quality === '320kbps' ? '0' : quality === '128kbps' ? '5' : '2',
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
  const finalArgs = buildAnonymousYtdlpArgs(args);

  const ytdlpPath = getYtdlpPath();
  logger.info(`[temporary-file] Running fallback: video=${videoId}, type=${type}, quality=${quality}`);

  await new Promise((resolve, reject) => {
    if (entry.controller.signal.aborted) {
      const err = new Error('Cancelled by client');
      err.isCancelled = true;
      reject(err);
      return;
    }

    const proc = processManager.spawnManaged(ytdlpPath, finalArgs, {
      env: buildSanitizedYtdlpEnv(),
    });
    entry.addChild(proc);

    const stderr = processManager.createBoundedStderr(4096);
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      entry.controller.signal.removeEventListener('abort', onAbort);
    };

    const onAbort = () => {
      processManager.terminateProcess(proc).catch(() => {});
      if (!settled) {
        settled = true;
        cleanup();
        const err = new Error('Cancelled by client');
        err.isCancelled = true;
        reject(err);
      }
    };

    const timer = setTimeout(() => {
      processManager.terminateProcess(proc).catch(() => {});
      if (!settled) {
        settled = true;
        cleanup();
        reject(new Error(`Download timed out after ${Math.round(timeoutMs / 1000)}s`));
      }
    }, timeoutMs);

    entry.controller.signal.addEventListener('abort', onAbort, { once: true });

    proc.stderr.on('data', (chunk) => stderr.append(chunk));
    proc.stdout.on('data', () => {});

    proc.on('error', (err) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (err.code === 'ENOENT') {
        reject(new Error('yt-dlp not found. Install with: pip install yt-dlp'));
      } else {
        reject(err);
      }
    });

    proc.on('close', (code) => {
      cleanup();
      if (settled) return;
      settled = true;
      if (code === 0) {
        resolve();
      } else {
        reject(new Error(stderr.get() || `yt-dlp exited with code ${code}`));
      }
    });
  });

  const files = fs.readdirSync(tempDir);
  if (files.length === 0) {
    throw new Error('yt-dlp produced no output file');
  }

  let outputFile = files.find((f) => f.endsWith(`.${expectedExt}`));
  if (!outputFile) outputFile = files[0];

  const filePath = path.join(tempDir, outputFile);
  const stat = fs.statSync(filePath);
  const actualExt = path.extname(outputFile).slice(1) || expectedExt;

  if (actualExt === 'webm') contentType = type === 'audio' ? 'audio/webm' : 'video/webm';
  else if (actualExt === 'mkv') contentType = 'video/x-matroska';

  const filename = `${title} - ${quality || type || 'download'}.${actualExt}`;

  const readStream = fs.createReadStream(filePath);
  entry.addStream(readStream);

  readStream.once('data', () => {
    if (onFirstByte) onFirstByte();
  });

  streamService.commitStreamHeaders(res, {
    statusCode: 200,
    contentType,
    filename,
    contentLength: stat.size,
  });

  logger.info(`[temporary-file] Streaming ${filename} (${stat.size} bytes)`);

  const bytesDelivered = await streamService.pipeReadableToResponse(readStream, res, {
    maxBytes,
    signal: entry.controller.signal,
  });

  return { strategy: 'temporary-file', bytesDelivered };
}

module.exports = { executeTemporaryFile };
