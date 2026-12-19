/**
 * YT Quick Download — HTTP Stream & Header Service
 *
 * Provides safe RFC-compliant download headers, SSRF-safe upstream URL
 * validation, and backpressure-aware streaming with runtime byte-limit enforcement.
 */

const { Transform, pipeline } = require('stream');
const net = require('net');
const dns = require('dns').promises;
const logger = require('../utils/logger');

/**
 * Build a safe Content-Disposition header value.
 * Uses RFC 5987 for Unicode and emoji filename support, stripping control chars
 * to prevent header injection.
 */
function buildContentDisposition(name) {
  const cleanName = String(name || 'download')
    .replace(/[\r\n\x00-\x1f\x7f]/g, '')
    .trim() || 'download';

  const asciiFallback = cleanName
    .replace(/[^\x20-\x7E]/g, '_')
    .replace(/[<>:"/\\|?*"]/g, '_')
    .replace(/_{2,}/g, '_')
    .trim() || 'download';

  const utf8Encoded = encodeURIComponent(cleanName)
    .replace(/'/g, '%27')
    .replace(/\(/g, '%28')
    .replace(/\)/g, '%29')
    .replace(/\*/g, '%2A');

  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${utf8Encoded}`;
}

/**
 * Commit HTTP response headers for a media stream and flush immediately.
 * Only sets Content-Length when an exact verified byte count is known.
 */
function commitStreamHeaders(res, {
  statusCode = 200,
  contentType = 'application/octet-stream',
  filename = 'download',
  contentLength = null,
  acceptRanges = false,
  contentRange = null,
} = {}) {
  if (res.headersSent) return;

  res.statusCode = statusCode;
  res.setHeader('Content-Type', contentType);
  res.setHeader('Content-Disposition', buildContentDisposition(filename));
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('X-Accel-Buffering', 'no');
  res.setHeader('X-Content-Type-Options', 'nosniff');

  if (acceptRanges) {
    res.setHeader('Accept-Ranges', 'bytes');
  }
  if (contentRange) {
    res.setHeader('Content-Range', contentRange);
  }
  if (Number.isFinite(contentLength) && contentLength > 0) {
    res.setHeader('Content-Length', String(Math.floor(contentLength)));
  }

  if (typeof res.flushHeaders === 'function') {
    res.flushHeaders();
  }
}

/**
 * Check if an IP address is private, loopback, or link-local (SSRF protection).
 */
function isPrivateIp(ip) {
  if (!ip) return true;
  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map(Number);
    if (parts[0] === 10) return true;
    if (parts[0] === 127) return true;
    if (parts[0] === 0) return true;
    if (parts[0] === 169 && parts[1] === 254) return true;
    if (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) return true;
    if (parts[0] === 192 && parts[1] === 168) return true;
    if (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127) return true;
    return false;
  }
  if (net.isIPv6(ip)) {
    const lower = ip.toLowerCase();
    if (lower === '::1' || lower === '::') return true;
    if (lower.startsWith('fe80:') || lower.startsWith('fc') || lower.startsWith('fd')) return true;
    if (lower.startsWith('::ffff:')) {
      return isPrivateIp(lower.slice(7));
    }
    return false;
  }
  return true;
}

/**
 * Validate an upstream media URL to prevent SSRF against private/local networks.
 * Allows local loopback ONLY when explicitly opted in via ALLOW_LOCAL_UPSTREAM_TEST=1
 * for controlled automated integration tests.
 */
async function validateUpstreamUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== 'string') {
    throw new Error('Missing upstream URL');
  }
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error('Invalid upstream URL');
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new Error(`Unsupported upstream protocol: ${parsed.protocol}`);
  }

  if (process.env.ALLOW_LOCAL_UPSTREAM_TEST === '1') {
    return parsed;
  }

  const host = parsed.hostname.toLowerCase();
  if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
    throw new Error('Blocked private upstream hostname');
  }

  if (net.isIP(host)) {
    if (isPrivateIp(host)) {
      throw new Error('Blocked private upstream IP');
    }
    return parsed;
  }

  try {
    const records = await dns.lookup(host, { all: true });
    for (const rec of records) {
      if (isPrivateIp(rec.address)) {
        throw new Error('Blocked private upstream DNS resolution');
      }
    }
  } catch (err) {
    if (err.message.startsWith('Blocked private')) throw err;
    // Allow DNS resolution failures to surface naturally during fetch if transient
  }

  return parsed;
}

/**
 * Pipe a readable stream to an Express HTTP response with:
 * - Backpressure handling (stream.pipeline)
 * - Runtime byte-limit enforcement even when total size is unknown
 * - AbortSignal cancellation
 * - Clean stream destruction on mid-stream error (never appending JSON/HTML)
 */
function createMeteringTransform(onBytes) {
  return new Transform({
    highWaterMark: 256 * 1024,
    transform(chunk, _encoding, callback) {
      if (onBytes) onBytes(chunk.length);
      callback(null, chunk);
    },
  });
}

function pipeReadableToResponse(readable, res, { maxBytes = Infinity, signal, onBytes, metrics = null } = {}) {
  return new Promise((resolve, reject) => {
    let totalBytes = 0;
    let settled = false;

    const limiter = new Transform({
      highWaterMark: 256 * 1024,
      transform(chunk, _encoding, callback) {
        totalBytes += chunk.length;
        if (totalBytes > maxBytes) {
          callback(new Error(`Stream exceeded maximum allowed size (${maxBytes} bytes)`));
          return;
        }
        if (onBytes) onBytes(totalBytes);
        if (metrics) metrics.addResponseBytes(chunk.length);

        const canContinue = this.push(chunk);
        if (!canContinue && metrics) {
          metrics.beginBackpressure();
        }
        callback();
      },
    });

    const onDrain = () => {
      if (metrics) metrics.endBackpressure();
    };
    res.on('drain', onDrain);

    const onAbort = () => {
      if (!readable.destroyed) readable.destroy(new Error('Aborted'));
      if (!limiter.destroyed) limiter.destroy(new Error('Aborted'));
      if (!res.destroyed && !res.writableEnded) res.destroy();
    };

    const onResClose = () => {
      if (!res.writableEnded) {
        onAbort();
      }
    };

    if (signal) {
      if (signal.aborted) {
        onAbort();
      } else {
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    res.on('close', onResClose);

    pipeline(readable, limiter, res, (err) => {
      if (signal) signal.removeEventListener('abort', onAbort);
      res.removeListener('close', onResClose);
      res.removeListener('drain', onDrain);
      if (metrics) metrics.endBackpressure();

      if (settled) return;
      settled = true;

      if (err) {
        logger.debug(`Stream pipeline ended with error: ${err.message}`);
        reject(err);
      } else {
        resolve(totalBytes);
      }
    });
  });
}

/**
 * Fetch an upstream media URL safely:
 * - Validates initial URL and every redirect target against private/local IPs (SSRF)
 * - Passes AbortSignal for immediate cancellation
 * - Never logs sensitive upstream media URLs
 */
async function fetchUpstreamSafe(initialUrl, { headers = {}, range = null, signal } = {}) {
  let currentUrl = initialUrl;
  const maxRedirects = 5;

  for (let i = 0; i <= maxRedirects; i++) {
    await validateUpstreamUrl(currentUrl);

    const reqHeaders = {
      'User-Agent': headers['User-Agent'] || 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      ...headers,
    };
    if (range) {
      reqHeaders.Range = range;
    }

    const response = await fetch(currentUrl, {
      method: 'GET',
      headers: reqHeaders,
      redirect: 'manual',
      signal,
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      if (!location) {
        throw new Error(`Upstream redirect (${response.status}) missing Location header`);
      }
      // Drain/cancel redirect body before following
      if (response.body) {
        response.body.cancel().catch(() => {});
      }
      currentUrl = new URL(location, currentUrl).toString();
      continue;
    }

    return response;
  }

  throw new Error('Upstream exceeded maximum redirect hops');
}

module.exports = {
  buildContentDisposition,
  commitStreamHeaders,
  validateUpstreamUrl,
  fetchUpstreamSafe,
  createMeteringTransform,
  pipeReadableToResponse,
  isPrivateIp,
};
