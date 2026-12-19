/**
 * YT Quick Download — Strategy A: Direct Media Streaming
 *
 * Streams combined audio+video formats directly from upstream to the HTTP
 * response without FFmpeg transcoding, full-file memory buffering, or temp files.
 */

const { Readable } = require('stream');
const streamService = require('../stream.service');
const logger = require('../../utils/logger');

async function executeDirectStream({
  plan,
  filename,
  req,
  res,
  entry,
  maxBytes,
  onFirstByte,
}) {
  const rangeHeader = req?.get ? req.get('range') : null;

  const upstreamRes = await streamService.fetchUpstreamSafe(plan.videoFormat.url, {
    headers: plan.httpHeaders,
    range: rangeHeader || null,
    signal: entry.controller.signal,
  });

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

  const readable = Readable.fromWeb(upstreamRes.body);
  entry.addStream(readable);

  let firstByteRecorded = false;
  readable.once('data', () => {
    if (!firstByteRecorded) {
      firstByteRecorded = true;
      if (onFirstByte) onFirstByte();
    }
  });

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
  });

  return { strategy: 'direct-stream', bytesDelivered };
}

module.exports = { executeDirectStream };
