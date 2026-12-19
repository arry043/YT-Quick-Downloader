/**
 * YT Quick Download — HTTP Range Capability Probe
 *
 * Probes an upstream media URL with `Range: bytes=0-0` and `Accept-Encoding: identity`
 * to verify true byte-range support, total resource length, and resource validators
 * (ETag / Last-Modified) without relying solely on HEAD or Accept-Ranges.
 */

const streamService = require('./stream.service');

/**
 * Probe whether an upstream URL supports safe parallel byte-range requests.
 * @param {string} url
 * @param {{ headers?: Object, signal?: AbortSignal }} options
 * @returns {Promise<Object>}
 */
async function probeRangeSupport(url, { headers = {}, signal } = {}) {
  const probeHeaders = {
    ...headers,
    'Accept-Encoding': 'identity',
  };

  let response;
  try {
    response = await streamService.fetchUpstreamSafe(url, {
      headers: probeHeaders,
      range: 'bytes=0-0',
      signal,
    });
  } catch (err) {
    return { supported: false, reason: err.message, status: 0 };
  }

  const status = response.status;
  const retryAfter = response.headers.get('retry-after') || null;
  const contentEncoding = (response.headers.get('content-encoding') || '').toLowerCase().trim();
  const contentRange = response.headers.get('content-range') || '';
  const etag = response.headers.get('etag') || null;
  const lastModified = response.headers.get('last-modified') || null;

  const cancelBody = () => {
    if (response.body) response.body.cancel().catch(() => {});
  };

  if (status !== 206) {
    cancelBody();
    return {
      supported: false,
      reason: `Expected HTTP 206, received ${status}`,
      status,
      retryAfter,
    };
  }

  if (contentEncoding && contentEncoding !== 'identity') {
    cancelBody();
    return {
      supported: false,
      reason: `Unsupported Content-Encoding for byte ranges: ${contentEncoding}`,
      status,
    };
  }

  const match = contentRange.match(/^bytes\s+0-0\/(\d+)$/i);
  if (!match) {
    cancelBody();
    return {
      supported: false,
      reason: `Invalid or unknown Content-Range: ${contentRange}`,
      status,
    };
  }

  const totalLength = parseInt(match[1], 10);
  if (!Number.isFinite(totalLength) || totalLength <= 0) {
    cancelBody();
    return {
      supported: false,
      reason: 'Invalid total resource length in Content-Range',
      status,
    };
  }

  // Read the single probed byte (bytes=0-0) so we don't waste it or leak the stream
  let firstByte = null;
  try {
    const buf = Buffer.from(await response.arrayBuffer());
    if (buf.length === 1) {
      firstByte = buf;
    } else if (buf.length > 1) {
      // Upstream returned more than 1 byte for bytes=0-0 -> unsafe range semantics
      return {
        supported: false,
        reason: `Upstream returned ${buf.length} bytes for bytes=0-0`,
        status,
      };
    }
  } catch (err) {
    return { supported: false, reason: `Probe read error: ${err.message}`, status };
  }

  return {
    supported: true,
    status: 206,
    totalLength,
    etag,
    lastModified,
    firstByte,
  };
}

module.exports = { probeRangeSupport };
