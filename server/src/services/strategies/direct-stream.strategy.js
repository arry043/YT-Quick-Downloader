/**
 * YT Quick Download — Strategy A: Direct Media Streaming
 *
 * Streams combined audio+video formats directly from upstream to the HTTP
 * response without FFmpeg transcoding or temp files. Uses adaptive parallel
 * segment acquisition for eligible Range-capable sources when enabled, and
 * falls back seamlessly to single-stream proxying when Range is unsupported.
 */

const { Readable } = require('stream');
const streamService = require('../stream.service');
const parallelDownload = require('../parallel-download.service');
const logger = require('../../utils/logger');

async function executeDirectStream({
  plan,
  filename,
  req,
  res,
  entry,
  maxBytes,
  onFirstByte,
  performanceMode = 'auto',
  metrics = null,
}) {
  const rangeHeader = req?.get ? req.get('range') : null;

  // Try adaptive parallel acquisition when no client Range header is present
  if (!rangeHeader) {
    const parallel = await parallelDownload.createParallelMediaStream({
      url: plan.videoFormat.url,
      headers: plan.httpHeaders,
      signal: entry.controller.signal,
      performanceMode,
      isAudio: false,
      maxBytes,
      metrics,
    });

    if (parallel) {
      const readable = parallel.stream;
      entry.addStream(readable);

      let firstByteRecorded = false;
      readable.once('data', () => {
        if (!firstByteRecorded) {
          firstByteRecorded = true;
          if (metrics) metrics.markFirstOutputByte();
          if (onFirstByte) onFirstByte();
        }
      });

      streamService.commitStreamHeaders(res, {
        statusCode: 200,
        contentType: plan.contentType,
        filename,
        contentLength: parallel.totalLength,
        acceptRanges: true,
      });

      logger.info(`[direct-stream:parallel] Streaming ${filename} (exactSize=${parallel.totalLength}, mode=${performanceMode})`);

      const bytesDelivered = await streamService.pipeReadableToResponse(readable, res, {
        maxBytes,
        signal: entry.controller.signal,
        metrics,
      });

      return { strategy: 'direct-stream-parallel', bytesDelivered };
    }
  }

  // Standard single-stream path (used for 'standard' mode, Range requests, or non-Range upstreams)
  const upstreamRes = await streamService.fetchUpstreamSafe(plan.videoFormat.url, {
    headers: plan.httpHeaders,
    range: rangeHeader || null,
    signal: entry.controller.signal,
  });

  if (metrics) metrics.markUpstreamResponse();

  if (!upstreamRes.ok && upstreamRes.status !== 206) {
    if (upstreamRes.body) upstreamRes.body.cancel().catch(() => {});
    const err = new Error(`Upstream returned HTTP ${upstreamRes.status}`);
    err.canFallback = true;
    throw err;
  }

  if (!upstreamRes.body) {
    const err = new Error('Upstream response had no body stream');
    err.canFallback = true;
    throw err;
  }

  const rawCl = upstreamRes.headers.get('content-length');
  const exactContentLength = rawCl && /^\d+$/.test(rawCl.trim()) ? parseInt(rawCl.trim(), 10) : null;
  if (exactContentLength && exactContentLength > maxBytes) {
    upstreamRes.body.cancel().catch(() => {});
    const err = new Error(`File size (${exactContentLength} bytes) exceeds maximum allowed limit.`);
    err.statusCode = 413;
    err.expose = true;
    throw err;
  }

  const acceptRanges = upstreamRes.headers.get('accept-ranges') === 'bytes';
  const contentRange = upstreamRes.status === 206 ? upstreamRes.headers.get('content-range') : null;

  const rawReadable = Readable.fromWeb(upstreamRes.body, { highWaterMark: 256 * 1024 });
  entry.addStream(rawReadable);

  let firstByteRecorded = false;
  const meteredReadable = streamService.createMeteringTransform((n) => {
    if (!firstByteRecorded) {
      firstByteRecorded = true;
      if (metrics) {
        metrics.markFirstUpstreamByte();
        metrics.markFirstOutputByte();
      }
      if (onFirstByte) onFirstByte();
    }
    if (metrics) metrics.addNetworkBytes(n, { isAudio: false, isRetry: false });
  });
  entry.addStream(meteredReadable);
  rawReadable.on('error', (err) => meteredReadable.destroy(err));
  const readable = rawReadable.pipe(meteredReadable);

  streamService.commitStreamHeaders(res, {
    statusCode: upstreamRes.status === 206 ? 206 : 200,
    contentType: plan.contentType,
    filename,
    contentLength: exactContentLength,
    acceptRanges,
    contentRange,
  });

  logger.info(`[direct-stream] Streaming ${filename} (exactSize=${exactContentLength || 'unknown'})`);

  const bytesDelivered = await streamService.pipeReadableToResponse(readable, res, {
    maxBytes,
    signal: entry.controller.signal,
    metrics,
  });

  return { strategy: 'direct-stream', bytesDelivered };
}

module.exports = { executeDirectStream };
