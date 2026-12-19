/**
 * YT Quick Download — Finalized MP4 Strategy (Delivery B)
 *
 * Acquires source streams concurrently (using adaptive parallel acquisition),
 * pipes them into FFmpeg (for lossless +faststart remux, audio-only AAC
 * conversion, or hardware-accelerated VideoToolbox / software transcoding),
 * tracks live FFmpeg progress via `-progress pipe:<fd>`, validates the
 * finalized output with ffprobe, and streams it with exact Content-Length.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const streamService = require('../stream.service');
const processManager = require('../process-manager.service');
const { openUpstreamStream } = require('./mux-stream.strategy');
const { buildVideoEncodeArgs } = require('../media/encoding-profile.service');
const mediaValidation = require('../media/media-validation.service');
const hardwareAccel = require('../media/hardware-acceleration.service');
const logger = require('../../utils/logger');

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function getMinFreeDiskMb() {
  const val = parseInt(process.env.MIN_FREE_DISK_SPACE_MB, 10);
  return Number.isFinite(val) && val >= 50 ? val : 2048;
}

function checkFreeDiskSpace(dirPath) {
  if (typeof fs.statfsSync !== 'function') return;
  try {
    const stat = fs.statfsSync(dirPath);
    const freeMb = (Number(stat.bavail) * Number(stat.bsize)) / (1024 * 1024);
    const requiredMb = getMinFreeDiskMb();
    if (freeMb < requiredMb) {
      const err = new Error(`Insufficient disk space (${Math.round(freeMb)} MB free, ${requiredMb} MB required)`);
      err.statusCode = 507;
      err.expose = true;
      throw err;
    }
  } catch (err) {
    if (err.statusCode === 507) throw err;
  }
}

function createTempDir(entry) {
  const baseDir = processManager.getDownloadBaseDir();
  fs.mkdirSync(baseDir, { recursive: true });
  checkFreeDiskSpace(baseDir);
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(baseDir, `ytqd-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  entry.addTempDir(dir);
  return dir;
}

function parseFfmpegProgressBlock(text, totalDurationSec) {
  const lines = text.split('\n');
  const data = {};
  for (const line of lines) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    const k = line.slice(0, idx).trim();
    const v = line.slice(idx + 1).trim();
    data[k] = v;
  }

  const outTimeUs = parseInt(data.out_time_us || data.out_time_ms || '0', 10);
  const processedTimeSec = Number.isFinite(outTimeUs) && outTimeUs > 0 ? outTimeUs / 1e6 : 0;
  const fps = data.fps ? parseFloat(data.fps) : null;
  const speedRaw = data.speed ? parseFloat(String(data.speed).replace('x', '')) : null;
  const speedMultiplier = Number.isFinite(speedRaw) ? speedRaw : null;

  let progressPct = null;
  let etaSeconds = null;
  if (totalDurationSec && totalDurationSec > 0 && processedTimeSec > 0) {
    progressPct = Math.min(99.5, (processedTimeSec / totalDurationSec) * 100);
    if (speedMultiplier && speedMultiplier > 0) {
      etaSeconds = Math.max(0, Math.ceil((totalDurationSec - processedTimeSec) / speedMultiplier));
    }
  }

  return { processedTimeSec, fps, speedMultiplier, progressPct, etaSeconds };
}

async function executeFinalizedMp4({
  plan,
  filename,
  res,
  entry,
  maxBytes,
  onFirstByte,
  performanceMode = 'auto',
  metrics = null,
}) {
  const procPlan = plan.processingPlan || {};
  const isTranscode = procPlan.videoAction === 'transcode';
  const releaseProcSlot = processManager.acquireProcessingSlot(isTranscode ? 'transcode' : 'remux');

  const tempDir = createTempDir(entry);
  const outExt = procPlan.outputContainer || 'mp4';
  const outPath = path.join(tempDir, `finalized.${outExt}`);
  const totalDurationSec = plan.durationSec || null;

  processManager.updateRequestProgress(entry.requestId, {
    stage: isTranscode ? 'converting' : 'muxing',
    sourceCodec: procPlan.sourceVideoCodec || '',
    outputCodec: procPlan.outputVideoCodec || '',
    encoder: procPlan.encoder || 'copy',
    hardwareAccelerated: Boolean(procPlan.hardwareAccelerated),
    totalDurationSec,
    progressPct: 0,
  });

  try {
    const hasSeparateAudio = Boolean(plan.audioFormat && plan.audioFormat.url);

    const streamPromises = [
      openUpstreamStream({
        url: plan.videoFormat.url,
        headers: plan.videoHeaders || plan.httpHeaders || {},
        signal: entry.controller.signal,
        performanceMode,
        isAudio: false,
        maxBytes,
        metrics,
      }),
    ];
    if (hasSeparateAudio) {
      streamPromises.push(
        openUpstreamStream({
          url: plan.audioFormat.url,
          headers: plan.audioHeaders || plan.httpHeaders || {},
          signal: entry.controller.signal,
          performanceMode,
          isAudio: true,
          maxBytes,
          metrics,
        })
      );
    }

    const [videoReadable, audioReadable] = await Promise.all(streamPromises);
    if (metrics) metrics.markUpstreamResponse();
    entry.addStream(videoReadable);
    if (audioReadable) entry.addStream(audioReadable);

    let videoArgs;
    if (isTranscode && procPlan.encoder) {
      const built = buildVideoEncodeArgs({
        encoder: procPlan.encoder,
        targetCodec: procPlan.outputVideoCodec,
        conversionQuality: procPlan.conversionQuality || 'balanced',
        compatibilityMode: procPlan.compatibilityMode || 'auto',
        is10BitOrHdr: Boolean(procPlan.isHdr),
        preserveHdr: procPlan.preserveHdr !== false,
      });
      videoArgs = built.args;
    } else {
      videoArgs = ['-c:v', 'copy'];
    }

    const audioArgs = procPlan.audioAction === 'transcode'
      ? ['-c:a', 'aac', '-b:a', '192k']
      : ['-c:a', 'copy'];

    const useFaststart = outExt === 'mp4' && String(process.env.ENABLE_FASTSTART || 'true').toLowerCase() !== 'false';
    const movflagsArgs = useFaststart ? ['-movflags', '+faststart'] : [];

    // fd 3 = video input, fd 4 = audio input (if separate), fd 5 (or 4) = progress pipe
    const progressFd = hasSeparateAudio ? 5 : 4;
    const stdio = hasSeparateAudio
      ? ['ignore', 'ignore', 'pipe', 'pipe', 'pipe', 'pipe']
      : ['ignore', 'ignore', 'pipe', 'pipe', 'pipe'];

    const ffmpegArgs = [
      '-hide_banner',
      '-loglevel', 'error',
      '-progress', `pipe:${progressFd}`,
      '-nostats',
      '-i', 'pipe:3',
      ...(hasSeparateAudio ? ['-i', 'pipe:4', '-map', '0:v:0', '-map', '1:a:0'] : ['-map', '0:v:0', '-map', '0:a:0?']),
      ...videoArgs,
      ...audioArgs,
      ...movflagsArgs,
      '-y',
      outPath,
    ];

    logger.info(
      `[finalized-${outExt}] Starting FFmpeg (${isTranscode ? procPlan.encoder : 'remux-copy'}, mode=${procPlan.compatibilityMode}) for ${filename}`
    );

    const ffmpegProc = processManager.spawnManaged(getFfmpegPath(), ffmpegArgs, { stdio });
    entry.addChild(ffmpegProc);

    const stderr = processManager.createBoundedStderr(4096);
    ffmpegProc.stderr.on('data', (chunk) => stderr.append(chunk));

    const videoPipeIn = ffmpegProc.stdio[3];
    entry.addStream(videoPipeIn);
    videoPipeIn.on('error', () => {});
    videoReadable.on('error', () => {
      if (!videoPipeIn.destroyed) videoPipeIn.destroy();
    });
    videoReadable.pipe(videoPipeIn);

    if (hasSeparateAudio && audioReadable) {
      const audioPipeIn = ffmpegProc.stdio[4];
      entry.addStream(audioPipeIn);
      audioPipeIn.on('error', () => {});
      audioReadable.on('error', () => {
        if (!audioPipeIn.destroyed) audioPipeIn.destroy();
      });
      audioReadable.pipe(audioPipeIn);
    }

    const progressPipe = ffmpegProc.stdio[progressFd];
    if (progressPipe) {
      let progressBuf = '';
      progressPipe.on('data', (chunk) => {
        progressBuf += chunk.toString();
        if (progressBuf.includes('progress=')) {
          const parsed = parseFfmpegProgressBlock(progressBuf, totalDurationSec);
          progressBuf = '';
          processManager.updateRequestProgress(entry.requestId, {
            stage: isTranscode ? 'converting' : 'muxing',
            ...parsed,
          });
        }
      });
    }

    await new Promise((resolve, reject) => {
      let settled = false;

      const onAbort = () => {
        processManager.terminateProcess(ffmpegProc).catch(() => {});
        if (!settled) {
          settled = true;
          const err = new Error('Cancelled by client');
          err.isCancelled = true;
          reject(err);
        }
      };

      if (entry.controller.signal.aborted) {
        onAbort();
        return;
      }
      entry.controller.signal.addEventListener('abort', onAbort, { once: true });

      ffmpegProc.once('error', (err) => {
        entry.controller.signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        reject(err);
      });

      ffmpegProc.once('close', (code) => {
        entry.controller.signal.removeEventListener('abort', onAbort);
        if (settled) return;
        settled = true;
        if (code === 0) {
          resolve();
        } else {
          if (isTranscode && procPlan.hardwareAccelerated) {
            hardwareAccel.invalidateCapabilitiesCache();
          }
          reject(new Error(stderr.get() || `FFmpeg exited with code ${code}`));
        }
      });
    });

    processManager.updateRequestProgress(entry.requestId, { stage: 'finalizing', progressPct: 99.5 });

    // Validate finalized output
    const stat = fs.statSync(outPath);
    if (stat.size > maxBytes) {
      const err = new Error(`Finalized file (${stat.size} bytes) exceeds maximum allowed limit.`);
      err.statusCode = 413;
      err.expose = true;
      throw err;
    }

    const probe = await mediaValidation.probeOutputFile(outPath);
    if (!probe.videoStream) {
      throw new Error('Finalized output is missing a valid video stream');
    }
    if (String(process.env.ENABLE_OUTPUT_VALIDATION || '').toLowerCase() === 'true') {
      await mediaValidation.validateFullDecode(outPath);
    }

    processManager.updateRequestProgress(entry.requestId, { stage: 'downloading', progressPct: 100 });

    const readStream = fs.createReadStream(outPath, { highWaterMark: 256 * 1024 });
    entry.addStream(readStream);
    readStream.once('data', () => {
      if (metrics) metrics.markFirstOutputByte();
      if (onFirstByte) onFirstByte();
    });

    const contentType = outExt === 'webm' ? 'video/webm' : 'video/mp4';
    streamService.commitStreamHeaders(res, {
      statusCode: 200,
      contentType,
      filename,
      contentLength: stat.size,
      acceptRanges: false,
    });

    logger.info(`[finalized-${outExt}] Delivering ${filename} (${stat.size} bytes)`);

    const bytesDelivered = await streamService.pipeReadableToResponse(readStream, res, {
      maxBytes,
      signal: entry.controller.signal,
      metrics,
    });

    return { strategy: `finalized-${outExt}`, bytesDelivered };
  } finally {
    releaseProcSlot();
  }
}

module.exports = { executeFinalizedMp4, parseFfmpegProgressBlock };
