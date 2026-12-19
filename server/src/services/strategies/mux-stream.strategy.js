/**
 * YT Quick Download — Strategy B: Real-Time Video & Audio Muxing
 *
 * Concurrently fetches video and audio streams, feeds them into FFmpeg via
 * independent pipes (pipe:3 and pipe:4), and streams fragmented MP4 output
 * progressively to the HTTP response as soon as the first valid bytes arrive.
 */

const { Readable, PassThrough } = require('stream');
const streamService = require('../stream.service');
const processManager = require('../process-manager.service');
const logger = require('../../utils/logger');

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

async function executeMuxStream({
  plan,
  filename,
  res,
  entry,
  maxBytes,
  onFirstByte,
}) {
  const [videoRes, audioRes] = await Promise.all([
    streamService.fetchUpstreamSafe(plan.videoFormat.url, {
      headers: plan.videoHeaders,
      signal: entry.controller.signal,
    }),
    streamService.fetchUpstreamSafe(plan.audioFormat.url, {
      headers: plan.audioHeaders,
      signal: entry.controller.signal,
    }),
  ]);

  const cancelUnused = () => {
    if (videoRes?.body) videoRes.body.cancel().catch(() => {});
    if (audioRes?.body) audioRes.body.cancel().catch(() => {});
  };

  if ((!videoRes.ok && videoRes.status !== 206) || (!audioRes.ok && audioRes.status !== 206)) {
    cancelUnused();
    const err = new Error(`Upstream returned HTTP video=${videoRes.status}, audio=${audioRes.status}`);
    err.canFallback = true;
    throw err;
  }

  if (!videoRes.body || !audioRes.body) {
    cancelUnused();
    const err = new Error('Missing upstream body stream for muxing');
    err.canFallback = true;
    throw err;
  }

  const videoReadable = Readable.fromWeb(videoRes.body);
  const audioReadable = Readable.fromWeb(audioRes.body);
  entry.addStream(videoReadable);
  entry.addStream(audioReadable);

  const vCodecArgs = plan.copyVideo ? ['-c:v', 'copy'] : ['-c:v', 'libx264', '-preset', 'veryfast'];
  const aCodecArgs = plan.copyAudio ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k'];

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:3',
    '-i', 'pipe:4',
    '-map', '0:v:0',
    '-map', '1:a:0',
    ...vCodecArgs,
    ...aCodecArgs,
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    'pipe:1',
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

  videoReadable.pipe(videoPipeIn);
  audioReadable.pipe(audioPipeIn);

  const outputBridge = new PassThrough();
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
      if (onFirstByte) onFirstByte();
      outputBridge.write(chunk);
      ffmpegProc.stdout.pipe(outputBridge);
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
    contentType: 'video/mp4',
    filename,
    contentLength: null, // Fragmented MP4 output size is unknown ahead of time
  });

  logger.info(`[mux-stream] Streaming fragmented MP4 (copyVideo=${plan.copyVideo}, copyAudio=${plan.copyAudio}) for ${filename}`);

  const bytesDelivered = await streamService.pipeReadableToResponse(outputBridge, res, {
    maxBytes,
    signal: entry.controller.signal,
  });

  if (ffmpegExitError) throw ffmpegExitError;
  return { strategy: 'mux-stream', bytesDelivered };
}

module.exports = { executeMuxStream };
