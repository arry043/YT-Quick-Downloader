/**
 * YT Quick Download — Strategy C: Real-Time MP3 Audio Streaming
 *
 * Fetches the source audio stream concurrently and pipes it through FFmpeg
 * (`libmp3lame`) to stdout, streaming valid MP3 bytes to Chrome immediately.
 */

const { Readable, PassThrough } = require('stream');
const streamService = require('../stream.service');
const processManager = require('../process-manager.service');
const logger = require('../../utils/logger');

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

async function executeAudioStream({
  plan,
  filename,
  res,
  entry,
  maxBytes,
  onFirstByte,
  metrics = null,
}) {
  const upstreamRes = await streamService.fetchUpstreamSafe(plan.audioFormat.url, {
    headers: plan.httpHeaders,
    signal: entry.controller.signal,
  });

  if (!upstreamRes.ok && upstreamRes.status !== 206) {
    if (upstreamRes.body) upstreamRes.body.cancel().catch(() => {});
    const err = new Error(`Audio upstream returned HTTP ${upstreamRes.status}`);
    err.canFallback = true;
    throw err;
  }

  if (!upstreamRes.body) {
    const err = new Error('Audio upstream response had no body');
    err.canFallback = true;
    throw err;
  }

  const rawAudio = Readable.fromWeb(upstreamRes.body, { highWaterMark: 256 * 1024 });
  entry.addStream(rawAudio);
  const audioReadable = metrics
    ? rawAudio.pipe(streamService.createMeteringTransform((n) => {
        metrics.addNetworkBytes(n, { isAudio: true, isRetry: false });
        metrics.addFfmpegInputBytes(n, { isAudio: true });
      }))
    : rawAudio;
  if (audioReadable !== rawAudio) entry.addStream(audioReadable);

  const ffmpegArgs = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', 'pipe:0',
    '-vn',
    '-c:a', 'libmp3lame',
    '-b:a', plan.bitrate || '192k',
    '-flush_packets', '1',
    '-f', 'mp3',
    'pipe:1',
  ];

  const ffmpegProc = processManager.spawnManaged(getFfmpegPath(), ffmpegArgs, {
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  entry.addChild(ffmpegProc);

  const stderr = processManager.createBoundedStderr(4096);
  ffmpegProc.stderr.on('data', (chunk) => stderr.append(chunk));

  // Suppress EPIPE on ffmpeg stdin if ffmpeg exits early
  ffmpegProc.stdin.on('error', () => {});
  audioReadable.on('error', (err) => {
    logger.debug(`[audio-stream] Upstream read error: ${err.message}`);
    if (!ffmpegProc.stdin.destroyed) ffmpegProc.stdin.destroy();
  });
  audioReadable.pipe(ffmpegProc.stdin);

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
      const err = new Error(stderr.get() || `FFmpeg exited with code ${code} before producing MP3 output`);
      err.canFallback = true;
      reject(err);
    };

    entry.controller.signal.addEventListener('abort', onAbort, { once: true });
    ffmpegProc.stdout.once('data', onFirstData);
    ffmpegProc.stdout.once('error', onError);
    ffmpegProc.once('error', onError);
    ffmpegProc.once('close', onCloseBeforeData);
  });

  // Track mid-stream FFmpeg errors after headers are committed
  let ffmpegExitError = null;
  ffmpegProc.once('close', (code) => {
    if (code !== 0 && !entry.cancelled && !res.writableEnded) {
      ffmpegExitError = new Error(stderr.get() || `FFmpeg exited mid-stream with code ${code}`);
      outputBridge.destroy(ffmpegExitError);
    }
  });

  streamService.commitStreamHeaders(res, {
    statusCode: 200,
    contentType: 'audio/mpeg',
    filename,
    contentLength: null, // Unknown ahead of time for live MP3 transcoding
  });

  logger.info(`[audio-stream] Streaming MP3 (${plan.bitrate}) for ${filename}`);

  const bytesDelivered = await streamService.pipeReadableToResponse(outputBridge, res, {
    maxBytes,
    signal: entry.controller.signal,
  });

  if (ffmpegExitError) throw ffmpegExitError;
  return { strategy: 'audio-stream', bytesDelivered };
}

module.exports = { executeAudioStream };
