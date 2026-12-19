/**
 * YT Quick Download — Strategy B: Real-Time Video & Audio Muxing
 *
 * Concurrently fetches video (using adaptive parallel segments when eligible)
 * and audio streams, feeds them into FFmpeg via pipe:3 and pipe:4 with tuned
 * thread queues and zero artificial pacing, and streams fragmented MP4 output.
 */

const { Readable, PassThrough } = require('stream');
const streamService = require('../stream.service');
const parallelDownload = require('../parallel-download.service');
const processManager = require('../process-manager.service');
const logger = require('../../utils/logger');

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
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
  const [videoReadable, audioReadable] = await Promise.all([
    openUpstreamStream({
      url: plan.videoFormat.url,
      headers: plan.videoHeaders,
      signal: entry.controller.signal,
      performanceMode,
      isAudio: false,
      maxBytes,
      metrics,
    }),
    openUpstreamStream({
      url: plan.audioFormat.url,
      headers: plan.audioHeaders,
      signal: entry.controller.signal,
      performanceMode,
      isAudio: true,
      maxBytes,
      metrics,
    }),
  ]);

  if (metrics) metrics.markUpstreamResponse();
  entry.addStream(videoReadable);
  entry.addStream(audioReadable);

  const vCodecArgs = plan.copyVideo ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast'];
  const aCodecArgs = plan.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];
  const outContainer = plan.processingPlan?.outputContainer === 'webm' ? 'webm' : 'mp4';
  const containerArgs = outContainer === 'webm'
    ? ['-f', 'webm', 'pipe:1']
    : ['-movflags', '+frag_keyframe+empty_moov+default_base_moof', '-flush_packets', '1', '-f', 'mp4', 'pipe:1'];

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:3',
    '-i', 'pipe:4',
    '-map', '0:v:0',
    '-map', '1:a:0',
    ...vCodecArgs,
    ...aCodecArgs,
    ...containerArgs,
  ];

  const ffmpegProc = processManager.spawnManaged(getFfmpegPath(), ffmpegArgs, {
    stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'],
  });
  entry.addChild(ffmpegProc);

  const stderr = processManager.createBoundedStderr(4096);
  ffmpegProc.stderr.on('data', (chunk) => stderr.append(chunk));

  const videoPipeIn = ffmpegProc.stdio[3];
  const audioPipeIn = ffmpegProc.stdio[4];
  entry.addStream(videoPipeIn);
  entry.addStream(audioPipeIn);

  videoPipeIn.on('error', () => {});
  audioPipeIn.on('error', () => {});

  videoReadable.on('error', (err) => {
    logger.debug(`[mux-stream] Video upstream error: ${err.message}`);
    if (!videoPipeIn.destroyed) videoPipeIn.destroy();
  });
  audioReadable.on('error', (err) => {
    logger.debug(`[mux-stream] Audio upstream error: ${err.message}`);
    if (!audioPipeIn.destroyed) audioPipeIn.destroy();
  });

  if (metrics) {
    const vInputMeter = streamService.createMeteringTransform((n) => metrics.addFfmpegInputBytes(n, { isAudio: false }));
    const aInputMeter = streamService.createMeteringTransform((n) => metrics.addFfmpegInputBytes(n, { isAudio: true }));
    entry.addStream(vInputMeter);
    entry.addStream(aInputMeter);
    videoReadable.pipe(vInputMeter).pipe(videoPipeIn);
    audioReadable.pipe(aInputMeter).pipe(audioPipeIn);
  } else {
    videoReadable.pipe(videoPipeIn);
    audioReadable.pipe(audioPipeIn);
  }

  const outputBridge = new PassThrough({ highWaterMark: 256 * 1024 });
  entry.addStream(outputBridge);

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
      err.canFallback = true;
      reject(err);
    };

    const onCloseBeforeData = (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const err = new Error(stderr.get() || `FFmpeg muxer exited with code ${code} before output`);
      err.canFallback = true;
      reject(err);
    };

    entry.controller.signal.addEventListener('abort', onAbort, { once: true });
    ffmpegProc.stdout.once('data', onFirstData);
    ffmpegProc.stdout.once('error', onError);
    ffmpegProc.once('error', onError);
    ffmpegProc.once('close', onCloseBeforeData);
  });

  let ffmpegExitError = null;
  ffmpegProc.once('close', (code) => {
    if (code !== 0 && !entry.cancelled && !res.writableEnded) {
      ffmpegExitError = new Error(stderr.get() || `FFmpeg muxer exited mid-stream with code ${code}`);
      outputBridge.destroy(ffmpegExitError);
    }
  });

  streamService.commitStreamHeaders(res, {
    statusCode: 200,
    contentType: outContainer === 'webm' ? 'video/webm' : 'video/mp4',
    filename,
    contentLength: null,
  });

  logger.info(`[mux-stream] Streaming ${outContainer} (copyVideo=${plan.copyVideo}, copyAudio=${plan.copyAudio}, mode=${performanceMode}) for ${filename}`);

  const bytesDelivered = await streamService.pipeReadableToResponse(outputBridge, res, {
    maxBytes,
    signal: entry.controller.signal,
    metrics,
  });

  if (ffmpegExitError) throw ffmpegExitError;
  return { strategy: 'mux-stream', bytesDelivered };
}

module.exports = { executeMuxStream, openUpstreamStream };
