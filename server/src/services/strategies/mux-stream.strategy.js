/**
 * YT Quick Download — Strategy B: Real-Time Video & Audio Muxing + Live Transcoding
 *
 * Concurrently fetches video (using adaptive parallel segments when eligible)
 * and audio streams, applies the authoritative Smart Codec Selection processing
 * plan (stream copy, audio-only AAC conversion, or hardware-accelerated
 * VideoToolbox / software live transcoding into fragmented MP4), reports live
 * FFmpeg progress via `-progress pipe:<fd>`, and prevents false success on
 * non-zero FFmpeg exits.
 */

const { Readable, PassThrough } = require('stream');
const streamService = require('../stream.service');
const parallelDownload = require('../parallel-download.service');
const processManager = require('../process-manager.service');
const { buildVideoEncodeArgs } = require('../media/encoding-profile.service');
const hardwareAccel = require('../media/hardware-acceleration.service');
const logger = require('../../utils/logger');

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

function parseProgressBlock(text, totalDurationSec) {
  const lines = text.split('\n');
  const data = {};
  for (const line of lines) {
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

async function openUpstreamStream({ url, headers, signal, performanceMode, isAudio, maxBytes, metrics }) {
  const parallel = await parallelDownload.createParallelMediaStream({
    url,
    headers,
    signal,
    performanceMode,
    isAudio,
    maxBytes,
    metrics,
  });
  if (parallel) {
    return parallel.stream;
  }

  const res = await streamService.fetchUpstreamSafe(url, { headers, signal });
  if (!res.ok && res.status !== 206) {
    if (res.body) res.body.cancel().catch(() => {});
    const err = new Error(`Upstream returned HTTP ${res.status}`);
    err.canFallback = true;
    throw err;
  }
  if (!res.body) {
    const err = new Error('Missing upstream body stream');
    err.canFallback = true;
    throw err;
  }
  const rawReadable = Readable.fromWeb(res.body, { highWaterMark: 256 * 1024 });
  if (!metrics) return rawReadable;
  const netMeter = streamService.createMeteringTransform((n) => {
    metrics.addNetworkBytes(n, { isAudio, isRetry: false });
  });
  rawReadable.on('error', (err) => netMeter.destroy(err));
  return rawReadable.pipe(netMeter);
}

async function executeMuxStream({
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
  const isTranscode = procPlan.videoAction === 'transcode' || (!plan.copyVideo && !procPlan.videoAction);
  const releaseProcSlot = isTranscode ? processManager.acquireProcessingSlot('transcode') : null;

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

    // Authoritative codec arguments from Smart Codec Selection processingPlan
    let vCodecArgs;
    if (procPlan.videoAction === 'transcode' && procPlan.encoder) {
      const built = buildVideoEncodeArgs({
        encoder: procPlan.encoder,
        targetCodec: procPlan.outputVideoCodec,
        conversionQuality: procPlan.conversionQuality || 'balanced',
        compatibilityMode: procPlan.compatibilityMode || 'auto',
        is10BitOrHdr: Boolean(procPlan.isHdr),
        preserveHdr: procPlan.preserveHdr !== false,
      });
      vCodecArgs = built.args;
    } else if (plan.copyVideo !== false && procPlan.videoAction !== 'transcode') {
      vCodecArgs = ['-c:v', 'copy'];
    } else {
      const err = new Error('Live video transcoding requested without a validated encoder');
      err.canFallback = true;
      throw err;
    }

    const audioNeedsTranscode = procPlan.audioAction === 'transcode' || plan.copyAudio === false;
    const aCodecArgs = audioNeedsTranscode ? ['-c:a', 'aac', '-b:a', '192k'] : ['-c:a', 'copy'];

    const outContainer = procPlan.outputContainer === 'webm' ? 'webm' : 'mp4';
    const progressFd = hasSeparateAudio ? 5 : 4;
    const stdio = hasSeparateAudio
      ? ['ignore', 'pipe', 'pipe', 'pipe', 'pipe', 'pipe']
      : ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'];

    const containerArgs = outContainer === 'webm'
      ? ['-f', 'webm', '-progress', `pipe:${progressFd}`, '-nostats', 'pipe:1']
      : ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4', '-progress', `pipe:${progressFd}`, '-nostats', 'pipe:1'];

    const inputArgs = hasSeparateAudio
      ? ['-i', 'pipe:3', '-i', 'pipe:4', '-map', '0:v:0', '-map', '1:a:0']
      : ['-i', 'pipe:3', '-map', '0:v:0', '-map', '0:a:0?'];

    const ffmpegArgs = [
      '-hide_banner',
      '-nostdin',
      '-loglevel', 'error',
      ...inputArgs,
      ...vCodecArgs,
      ...aCodecArgs,
      ...containerArgs,
    ];

    processManager.updateRequestProgress(entry.requestId, {
      stage: isTranscode ? 'converting' : 'muxing',
      deliveryMode: 'live',
      sourceCodec: procPlan.sourceVideoCodec || '',
      outputCodec: procPlan.outputVideoCodec || '',
      encoder: procPlan.encoder || 'copy',
      hardwareAccelerated: Boolean(procPlan.hardwareAccelerated),
      totalDurationSec: plan.durationSec || null,
      progressPct: 0,
    });

    const ffmpegProc = processManager.spawnManaged(getFfmpegPath(), ffmpegArgs, { stdio });
    entry.addChild(ffmpegProc);

    const stderr = processManager.createBoundedStderr(4096);
    ffmpegProc.stderr.on('data', (chunk) => stderr.append(chunk));

    const videoPipeIn = ffmpegProc.stdio[3];
    entry.addStream(videoPipeIn);
    videoPipeIn.on('error', () => {});
    videoReadable.on('error', (err) => {
      logger.debug(`[mux-stream] Video upstream error: ${err.message}`);
      if (!videoPipeIn.destroyed) videoPipeIn.destroy();
    });

    if (metrics) {
      const vInputMeter = streamService.createMeteringTransform((n) => metrics.addFfmpegInputBytes(n, { isAudio: false }));
      entry.addStream(vInputMeter);
      videoReadable.pipe(vInputMeter).pipe(videoPipeIn);
    } else {
      videoReadable.pipe(videoPipeIn);
    }

    if (hasSeparateAudio && audioReadable) {
      const audioPipeIn = ffmpegProc.stdio[4];
      entry.addStream(audioPipeIn);
      audioPipeIn.on('error', () => {});
      audioReadable.on('error', (err) => {
        logger.debug(`[mux-stream] Audio upstream error: ${err.message}`);
        if (!audioPipeIn.destroyed) audioPipeIn.destroy();
      });
      if (metrics) {
        const aInputMeter = streamService.createMeteringTransform((n) => metrics.addFfmpegInputBytes(n, { isAudio: true }));
        entry.addStream(aInputMeter);
        audioReadable.pipe(aInputMeter).pipe(audioPipeIn);
      } else {
        audioReadable.pipe(audioPipeIn);
      }
    }

    const progressPipe = ffmpegProc.stdio[progressFd];
    if (progressPipe) {
      let progBuf = '';
      progressPipe.on('data', (chunk) => {
        progBuf += chunk.toString();
        if (progBuf.includes('progress=')) {
          const parsed = parseProgressBlock(progBuf, plan.durationSec || null);
          progBuf = '';
          processManager.updateRequestProgress(entry.requestId, {
            stage: isTranscode ? 'converting' : 'muxing',
            deliveryMode: 'live',
            ...parsed,
          });
        }
      });
    }

    const outputBridge = new PassThrough({ highWaterMark: 256 * 1024 });
    entry.addStream(outputBridge);

    // Track FFmpeg exit promise so we NEVER report success if FFmpeg exits non-zero
    const ffmpegExitPromise = new Promise((resolveExit) => {
      ffmpegProc.once('close', (code) => {
        resolveExit(code);
      });
      ffmpegProc.once('error', () => {
        resolveExit(-1);
      });
    });

    await new Promise((resolve, reject) => {
      let settled = false;

      const cleanup = () => {
        ffmpegProc.stdout.removeListener('data', onFirstData);
        ffmpegProc.stdout.removeListener('error', onError);
        ffmpegProc.removeListener('error', onError);
        ffmpegProc.removeListener('close', onCloseBeforeData);
        entry.controller.signal.removeEventListener('abort', onAbort);
      };

      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        const err = new Error('Cancelled by client');
        err.isCancelled = true;
        reject(err);
      };

      const onFirstData = (chunk) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (metrics) {
          metrics.markFirstOutputByte();
          metrics.addFfmpegOutputBytes(chunk.length);
        }
        if (onFirstByte) onFirstByte();
        outputBridge.write(chunk);
        if (metrics) {
          const ffOutMeter = streamService.createMeteringTransform((n) => metrics.addFfmpegOutputBytes(n));
          entry.addStream(ffOutMeter);
          ffmpegProc.stdout.pipe(ffOutMeter).pipe(outputBridge);
        } else {
          ffmpegProc.stdout.pipe(outputBridge);
        }
        resolve();
      };

      const onError = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (isTranscode && procPlan.hardwareAccelerated) {
          hardwareAccel.invalidateCapabilitiesCache();
        }
        err.canFallback = true;
        reject(err);
      };

      const onCloseBeforeData = (code) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (isTranscode && procPlan.hardwareAccelerated) {
          hardwareAccel.invalidateCapabilitiesCache();
        }
        const err = new Error(stderr.get() || `FFmpeg exited with code ${code} before output`);
        err.canFallback = true;
        reject(err);
      };

      entry.controller.signal.addEventListener('abort', onAbort, { once: true });
      ffmpegProc.stdout.once('data', onFirstData);
      ffmpegProc.stdout.once('error', onError);
      ffmpegProc.once('error', onError);
      ffmpegProc.once('close', onCloseBeforeData);
    });

    // Mid-stream failure guard: destroy outputBridge if FFmpeg exits non-zero
    ffmpegExitPromise.then((code) => {
      if (code !== 0 && !entry.cancelled && !res.writableEnded) {
        const err = new Error(stderr.get() || `FFmpeg exited mid-stream with code ${code}`);
        outputBridge.destroy(err);
      }
    });

    streamService.commitStreamHeaders(res, {
      statusCode: 200,
      contentType: outContainer === 'webm' ? 'video/webm' : 'video/mp4',
      filename,
      contentLength: null,
    });

    logger.info(
      `[mux-stream] Streaming ${outContainer} (${isTranscode ? procPlan.encoder : 'copy'}, `
      + `audio=${audioNeedsTranscode ? 'aac' : 'copy'}, mode=${performanceMode}) for ${filename}`
    );

    const bytesDelivered = await streamService.pipeReadableToResponse(outputBridge, res, {
      maxBytes,
      signal: entry.controller.signal,
      metrics,
    });

    const exitCode = await ffmpegExitPromise;
    if (exitCode !== 0 && !entry.cancelled) {
      throw new Error(stderr.get() || `FFmpeg exited with non-zero code ${exitCode}`);
    }

    return { strategy: isTranscode ? 'live-transcode' : 'mux-stream', bytesDelivered };
  } finally {
    if (releaseProcSlot) releaseProcSlot();
  }
}

module.exports = { executeMuxStream, openUpstreamStream };
