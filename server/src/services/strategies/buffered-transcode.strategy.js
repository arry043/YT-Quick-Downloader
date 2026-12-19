/**
 * YT Quick Download — Independent Producer-Consumer Buffered Transcoding (Phase 6)
 *
 * Decouples high-speed parallel source acquisition (Producer) from FFmpeg
 * hardware/software transcoding (Consumer) using bounded disk-backed storage.
 * Prevents slow network segments from starving VideoToolbox and prevents
 * encoder backpressure from throttling parallel source acquisition.
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Transform, pipeline } = require('stream');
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
  const customBufDir = (process.env.TRANSCODE_BUFFER_DIR || '').trim();
  const baseDir = customBufDir ? path.resolve(customBufDir) : processManager.getDownloadBaseDir();
  fs.mkdirSync(baseDir, { recursive: true });
  checkFreeDiskSpace(baseDir);
  const id = crypto.randomBytes(8).toString('hex');
  const dir = path.join(baseDir, `ytqd-${id}`);
  fs.mkdirSync(dir, { recursive: true });
  entry.addTempDir(dir);
  return dir;
}

function parseProgressBlock(text, totalDurationSec) {
  const data = {};
  for (const line of text.split('\n')) {
    const idx = line.indexOf('=');
    if (idx === -1) continue;
    data[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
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

function downloadStreamToFile({ readable, destPath, maxBytes, signal, onBytes }) {
  return new Promise((resolve, reject) => {
    let written = 0;
    const writeStream = fs.createWriteStream(destPath, { highWaterMark: 512 * 1024 });
    const counter = new Transform({
      highWaterMark: 512 * 1024,
      transform(chunk, _enc, cb) {
        written += chunk.length;
        if (written > maxBytes) {
          cb(new Error(`Source stream exceeded max limit (${maxBytes} bytes)`));
          return;
        }
        if (onBytes) onBytes(chunk.length, written);
        cb(null, chunk);
      },
    });

    const onAbort = () => {
      if (!readable.destroyed) readable.destroy(new Error('Cancelled'));
      if (!counter.destroyed) counter.destroy(new Error('Cancelled'));
      if (!writeStream.destroyed) writeStream.destroy(new Error('Cancelled'));
    };

    if (signal) {
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    }

    pipeline(readable, counter, writeStream, (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      if (err) reject(err);
      else resolve(written);
    });
  });
}

async function runFfmpegEncode({
  videoPath,
  audioPath,
  outPath,
  videoArgs,
  audioArgs,
  useFaststart,
  hwDecArgs = [],
  totalDurationSec,
  entry,
  procPlan,
  metrics = null,
  onActivity = null,
}) {
  const movflagsArgs = useFaststart ? ['-movflags', '+faststart'] : [];
  const inputArgs = audioPath
    ? [...hwDecArgs, '-i', videoPath, '-i', audioPath, '-map', '0:v:0', '-map', '1:a:0']
    : [...hwDecArgs, '-i', videoPath, '-map', '0:v:0', '-map', '0:a:0?'];

  const ffmpegArgs = [
    '-hide_banner',
    '-nostdin',
    '-loglevel', 'error',
    '-progress', 'pipe:3',
    '-nostats',
    ...inputArgs,
    ...videoArgs,
    ...audioArgs,
    ...movflagsArgs,
    '-y',
    outPath,
  ];

  const ffmpegProc = processManager.spawnManaged(getFfmpegPath(), ffmpegArgs, {
    stdio: ['ignore', 'ignore', 'pipe', 'pipe'],
  });
  entry.addChild(ffmpegProc);

  const stderr = processManager.createBoundedStderr(4096);
  ffmpegProc.stderr.on('data', (chunk) => stderr.append(chunk));

  let lastReportedSize = 0;
  const progressPipe = ffmpegProc.stdio[3];
  if (progressPipe) {
    let lineBuf = '';
    let blockLines = [];
    progressPipe.on('data', (chunk) => {
      if (typeof onActivity === 'function') onActivity();
      lineBuf += chunk.toString();
      const lines = lineBuf.split(/\r?\n/);
      lineBuf = lines.pop() || '';
      for (const line of lines) {
        if (!line.trim()) continue;
        blockLines.push(line);
        if (line.startsWith('progress=')) {
          const blockText = blockLines.join('\n');
          blockLines = [];
          const sizeMatch = blockText.match(/total_size=(\d+)/);
          if (sizeMatch && metrics) {
            const totalSz = Number(sizeMatch[1]);
            if (totalSz > lastReportedSize) {
              metrics.addFfmpegOutputBytes(totalSz - lastReportedSize);
              lastReportedSize = totalSz;
            }
          }
          const parsed = parseProgressBlock(blockText, totalDurationSec);
          processManager.updateRequestProgress(entry.requestId, {
            stage: 'converting',
            deliveryMode: 'buffered-transcode',
            sourceCodec: procPlan.sourceVideoCodec || '',
            outputCodec: procPlan.outputVideoCodec || '',
            encoder: procPlan.encoder || 'copy',
            hardwareAccelerated: Boolean(procPlan.hardwareAccelerated),
            totalDurationSec,
            ...parsed,
          });
        }
      }
    });
  }

  return new Promise((resolve, reject) => {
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
      if (code === 0) resolve();
      else reject(new Error(stderr.get() || `FFmpeg exited with code ${code}`));
    });
  });
}

async function executeBufferedTranscode({
  plan,
  filename,
  res,
  entry,
  maxBytes,
  onFirstByte,
  performanceMode = 'auto',
  metrics = null,
  onActivity = null,
}) {
  const procPlan = plan.processingPlan || {};
  const isTranscode = procPlan.videoAction === 'transcode';
  const releaseProcSlot = processManager.acquireProcessingSlot(isTranscode ? 'transcode' : 'remux');

  const tempDir = createTempDir(entry);
  const srcVideoPath = path.join(tempDir, 'src_video.bin');
  const hasSeparateAudio = Boolean(plan.audioFormat && plan.audioFormat.url);
  const srcAudioPath = hasSeparateAudio ? path.join(tempDir, 'src_audio.bin') : null;
  const outExt = procPlan.outputContainer || 'mp4';
  const outPath = path.join(tempDir, `finalized.${outExt}`);
  const totalDurationSec = plan.durationSec || null;
  const expectedSourceBytes = (plan.videoFormat?.filesize || plan.videoFormat?.filesize_approx || 0)
    + (plan.audioFormat?.filesize || plan.audioFormat?.filesize_approx || 0);

  try {
    // ── STAGE 1: PRODUCER (High-speed parallel source acquisition to temp disk) ──
    let totalSourceReceived = 0;
    const tAcqStart = Date.now();
    processManager.updateRequestProgress(entry.requestId, {
      stage: 'downloading_source',
      deliveryMode: 'buffered-transcode',
      sourceCodec: procPlan.sourceVideoCodec || '',
      outputCodec: procPlan.outputVideoCodec || '',
      encoder: procPlan.encoder || 'copy',
      hardwareAccelerated: Boolean(procPlan.hardwareAccelerated),
      sourceBytesReceived: 0,
      sourceTotalBytes: expectedSourceBytes,
      sourceProgressPct: expectedSourceBytes > 0 ? 0 : null,
      progressPct: 0,
    });

    const [videoReadable, audioReadable] = await Promise.all([
      openUpstreamStream({
        url: plan.videoFormat.url,
        headers: plan.videoHeaders || plan.httpHeaders || {},
        signal: entry.controller.signal,
        performanceMode,
        isAudio: false,
        maxBytes,
        metrics,
      }),
      hasSeparateAudio
        ? openUpstreamStream({
            url: plan.audioFormat.url,
            headers: plan.audioHeaders || plan.httpHeaders || {},
            signal: entry.controller.signal,
            performanceMode,
            isAudio: true,
            maxBytes,
            metrics,
          })
        : Promise.resolve(null),
    ]);

    if (metrics) metrics.markUpstreamResponse();
    entry.addStream(videoReadable);
    if (audioReadable) entry.addStream(audioReadable);

    let lastProgressReportMs = 0;
    const onSourceBytes = (delta) => {
      totalSourceReceived += delta;
      if (typeof onActivity === 'function') onActivity();
      const now = Date.now();
      if (now - lastProgressReportMs >= 400) {
        lastProgressReportMs = now;
        const elapsedSec = Math.max(0.1, (now - tAcqStart) / 1000);
        const sourceSpeedBps = totalSourceReceived / elapsedSec;
        const sourceProgressPct = expectedSourceBytes > 0
          ? Math.min(100, (totalSourceReceived / expectedSourceBytes) * 100)
          : null;
        processManager.updateRequestProgress(entry.requestId, {
          stage: 'downloading_source',
          sourceBytesReceived: totalSourceReceived,
          sourceTotalBytes: expectedSourceBytes,
          sourceSpeedBps,
          sourceProgressPct,
        });
      }
    };

    await Promise.all([
      downloadStreamToFile({
        readable: videoReadable,
        destPath: srcVideoPath,
        maxBytes,
        signal: entry.controller.signal,
        onBytes: onSourceBytes,
      }),
      hasSeparateAudio && audioReadable
        ? downloadStreamToFile({
            readable: audioReadable,
            destPath: srcAudioPath,
            maxBytes,
            signal: entry.controller.signal,
            onBytes: onSourceBytes,
          })
        : Promise.resolve(0),
    ]);

    // ── STAGE 2: CONSUMER (FFmpeg reads seekable local files at full hardware speed) ──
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

    const caps = procPlan.hardwareAccelerated ? await hardwareAccel.detectCapabilities().catch(() => null) : null;
    const hwDecArgs = procPlan.hardwareAccelerated
      ? hardwareAccel.selectHwDecodeArgs(procPlan.sourceVideoCodec, caps)
      : [];

    logger.info(`[buffered-transcode] Encoding (${procPlan.encoder || 'copy'}) from local buffer (${totalSourceReceived} bytes) for ${filename}`);
    if (metrics && typeof metrics.setLocalStage === 'function') {
      metrics.setLocalStage('converting');
    }

    try {
      await runFfmpegEncode({
        videoPath: srcVideoPath,
        audioPath: srcAudioPath,
        outPath,
        videoArgs,
        audioArgs,
        useFaststart,
        hwDecArgs,
        totalDurationSec,
        entry,
        procPlan,
        metrics,
        onActivity,
      });
    } catch (encErr) {
      if (hwDecArgs.length > 0 && !entry.cancelled && !entry.controller.signal.aborted) {
        logger.warn(`[buffered-transcode] Hardware decode failed for ${procPlan.sourceVideoCodec}; retrying with software decode + ${procPlan.encoder || 'encoder'}`);
        try {
          await runFfmpegEncode({
            videoPath: srcVideoPath,
            audioPath: srcAudioPath,
            outPath,
            videoArgs,
            audioArgs,
            useFaststart,
            hwDecArgs: [],
            totalDurationSec,
            entry,
            procPlan,
            metrics,
            onActivity,
          });
        } catch (retryErr) {
          if (isTranscode && procPlan.hardwareAccelerated && !entry.cancelled) {
            hardwareAccel.invalidateCapabilitiesCache();
          }
          throw retryErr;
        }
      } else {
        if (isTranscode && procPlan.hardwareAccelerated && !entry.cancelled) {
          hardwareAccel.invalidateCapabilitiesCache();
        }
        throw encErr;
      }
    } finally {
      if (metrics && typeof metrics.setLocalStage === 'function') {
        metrics.setLocalStage(null);
      }
    }

    // Remove intermediate source files immediately to free disk space
    try { fs.rmSync(srcVideoPath, { force: true }); } catch { /* ignore */ }
    if (srcAudioPath) {
      try { fs.rmSync(srcAudioPath, { force: true }); } catch { /* ignore */ }
    }

    // ── STAGE 3: VALIDATE & DELIVER ──
    processManager.updateRequestProgress(entry.requestId, { stage: 'validating', progressPct: 99.5 });

    const stat = fs.statSync(outPath);
    if (stat.size > maxBytes) {
      const err = new Error(`Finalized file (${stat.size} bytes) exceeds maximum allowed limit.`);
      err.statusCode = 413;
      err.expose = true;
      throw err;
    }

    const probe = await mediaValidation.probeOutputFile(outPath);
    if (!probe.videoStream) {
      throw new Error('Buffered transcode output is missing a valid video stream');
    }

    processManager.updateRequestProgress(entry.requestId, { stage: 'downloading', progressPct: 100 });

    const readStream = fs.createReadStream(outPath, { highWaterMark: 512 * 1024 });
    entry.addStream(readStream);
    readStream.on('data', () => {
      if (typeof onActivity === 'function') onActivity();
    });
    readStream.once('data', () => {
      if (metrics) metrics.markFirstOutputByte();
      if (onFirstByte) onFirstByte();
    });

    streamService.commitStreamHeaders(res, {
      statusCode: 200,
      contentType: outExt === 'webm' ? 'video/webm' : 'video/mp4',
      filename,
      contentLength: stat.size,
      acceptRanges: false,
    });

    const bytesDelivered = await streamService.pipeReadableToResponse(readStream, res, {
      maxBytes,
      signal: entry.controller.signal,
      metrics,
    });

    return { strategy: 'buffered-transcode', bytesDelivered };
  } finally {
    releaseProcSlot();
  }
}

module.exports = { executeBufferedTranscode };
