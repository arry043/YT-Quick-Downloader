/**
 * YT Quick Download — Format Resolver & Strategy Selector
 *
 * Resolves exact format metadata, validates upstream URLs, and selects the
 * optimal streaming strategy (direct-stream, mux-stream, audio-stream, or
 * temporary-file fallback) based on container, codec, and protocol compatibility.
 */

const ytdlpService = require('./ytdlp.service');
const { AUDIO_BITRATE_MAP } = require('../utils/constants');
const { validateUpstreamUrl } = require('./stream.service');

function isHttpProtocol(protocol) {
  if (!protocol) return false;
  const p = String(protocol).toLowerCase();
  return p === 'https' || p === 'http';
}

function isManifestProtocol(protocol) {
  if (!protocol) return false;
  const p = String(protocol).toLowerCase();
  return p.includes('m3u8') || p.includes('manifest') || p.includes('dash');
}

function parseRequestedHeight(quality) {
  if (!quality) return null;
  const match = String(quality).match(/(\d{3,4})p/i);
  return match ? parseInt(match[1], 10) : null;
}

function pickBestAudioFormat(formats, { preferMp4Compatible = false, maxAbr = Infinity } = {}) {
  const audioOnly = formats.filter(
    (f) => f.acodec && f.acodec !== 'none' && (!f.vcodec || f.vcodec === 'none') && !isManifestProtocol(f.protocol)
  );
  if (audioOnly.length === 0) return null;

  const withinCap = audioOnly.filter((f) => (f.abr || f.tbr || 0) <= maxAbr);
  const candidates = withinCap.length > 0 ? withinCap : audioOnly;

  const sorted = [...candidates].sort((a, b) => {
    if (preferMp4Compatible) {
      const aMp4 = String(a.acodec || '').startsWith('mp4a') || a.ext === 'm4a' ? 1 : 0;
      const bMp4 = String(b.acodec || '').startsWith('mp4a') || b.ext === 'm4a' ? 1 : 0;
      if (aMp4 !== bMp4) return bMp4 - aMp4;
    }
    return (b.abr || b.tbr || 0) - (a.abr || a.tbr || 0);
  });

  return sorted[0];
}

function pickVideoFormat(formats, { formatId, quality } = {}) {
  if (formatId) {
    // Handle explicit "videoId+audioId" formatId if passed
    const primaryId = String(formatId).split('+')[0];
    const exact = formats.find((f) => String(f.format_id) === primaryId);
    if (exact) return exact;
  }

  const targetHeight = parseRequestedHeight(quality) || 1080;
  const videoFormats = formats.filter(
    (f) => f.vcodec && f.vcodec !== 'none' && !isManifestProtocol(f.protocol) && (f.height || 0) <= targetHeight
  );

  if (videoFormats.length === 0) return null;

  videoFormats.sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    // Prefer combined format at same height if available, else higher tbr
    const aCombined = a.acodec && a.acodec !== 'none' ? 1 : 0;
    const bCombined = b.acodec && b.acodec !== 'none' ? 1 : 0;
    if (aCombined !== bCombined) return bCombined - aCombined;
    return (b.tbr || 0) - (a.tbr || 0);
  });

  return videoFormats[0];
}

/**
 * Resolve the download plan for a request.
 * @param {string} videoId
 * @param {{ formatId?: string|null, type?: string, quality?: string }} options
 * @param {{ signal?: AbortSignal, rawInfo?: Object }} context
 * @returns {Promise<Object>} Download plan
 */
async function resolveDownloadPlan(videoId, options = {}, context = {}) {
  const { formatId = null, type = 'video', quality = '' } = options;
  const rawInfo = context.rawInfo || await ytdlpService.getRawInfo(videoId, { signal: context.signal });

  if (rawInfo.is_live) {
    const err = new Error('Live streams cannot be downloaded.');
    err.statusCode = 400;
    err.expose = true;
    throw err;
  }

  const formats = Array.isArray(rawInfo.formats) ? rawInfo.formats : [];
  const title = rawInfo.title || 'video';

  if (type === 'audio') {
    const requestedBitrate = AUDIO_BITRATE_MAP[quality] || '192k';
    const maxAbr = quality === '128kbps' ? 140 : quality === '192kbps' ? 200 : Infinity;

    let audioFmt = null;
    if (formatId) {
      audioFmt = formats.find((f) => String(f.format_id) === String(formatId)) || null;
    }
    if (!audioFmt) {
      audioFmt = pickBestAudioFormat(formats, { preferMp4Compatible: false, maxAbr });
    }

    if (audioFmt && audioFmt.url && isHttpProtocol(audioFmt.protocol)) {
      await validateUpstreamUrl(audioFmt.url);
      return {
        strategy: 'audio-stream',
        title,
        ext: 'mp3',
        contentType: 'audio/mpeg',
        bitrate: requestedBitrate,
        audioFormat: audioFmt,
        httpHeaders: audioFmt.http_headers || rawInfo.http_headers || {},
      };
    }

    return {
      strategy: 'temporary-file',
      title,
      ext: 'mp3',
      contentType: 'audio/mpeg',
      bitrate: requestedBitrate,
      audioFormat: audioFmt,
    };
  }

  // Video download
  const videoFmt = pickVideoFormat(formats, { formatId, quality });
  if (!videoFmt) {
    return {
      strategy: 'temporary-file',
      title,
      ext: 'mp4',
      contentType: 'video/mp4',
      videoFormat: null,
      audioFormat: null,
    };
  }

  const hasVideo = videoFmt.vcodec && videoFmt.vcodec !== 'none';
  const hasAudio = videoFmt.acodec && videoFmt.acodec !== 'none';

  // Strategy A: Combined audio+video progressive stream
  if (hasVideo && hasAudio && videoFmt.url && isHttpProtocol(videoFmt.protocol)) {
    await validateUpstreamUrl(videoFmt.url);
    const ext = videoFmt.ext || 'mp4';
    const contentType = ext === 'webm' ? 'video/webm' : ext === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    return {
      strategy: 'direct-stream',
      title,
      ext,
      contentType,
      videoFormat: videoFmt,
      httpHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
    };
  }

  // Strategy B: Separate video + audio real-time muxing into fragmented MP4
  const explicitParts = formatId && String(formatId).includes('+') ? String(formatId).split('+') : [];
  let audioFmt = null;
  if (explicitParts[1]) {
    audioFmt = formats.find((f) => String(f.format_id) === explicitParts[1]) || null;
  }
  if (!audioFmt) {
    audioFmt = pickBestAudioFormat(formats, { preferMp4Compatible: true });
  }

  if (
    hasVideo
    && videoFmt.url && isHttpProtocol(videoFmt.protocol)
    && audioFmt && audioFmt.url && isHttpProtocol(audioFmt.protocol)
  ) {
    await Promise.all([
      validateUpstreamUrl(videoFmt.url),
      validateUpstreamUrl(audioFmt.url),
    ]);

    const vcodec = String(videoFmt.vcodec || '').toLowerCase();
    const acodec = String(audioFmt.acodec || '').toLowerCase();
    const isMp4Video = vcodec.startsWith('avc1') || vcodec.startsWith('h264') || vcodec.startsWith('hev1') || vcodec.startsWith('hvc1') || vcodec.startsWith('vp09') || vcodec.startsWith('vp9') || vcodec.startsWith('av01');
    const isMp4Audio = acodec.startsWith('mp4a') || acodec.startsWith('aac');

    return {
      strategy: 'mux-stream',
      title,
      ext: 'mp4',
      contentType: 'video/mp4',
      videoFormat: videoFmt,
      audioFormat: audioFmt,
      copyVideo: isMp4Video,
      copyAudio: isMp4Audio,
      videoHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
      audioHeaders: audioFmt.http_headers || rawInfo.http_headers || {},
    };
  }

  // Strategy D: Controlled compatibility fallback
  return {
    strategy: 'temporary-file',
    title,
    ext: 'mp4',
    contentType: 'video/mp4',
    videoFormat: videoFmt,
    audioFormat: audioFmt,
  };
}

module.exports = {
  resolveDownloadPlan,
  pickBestAudioFormat,
  pickVideoFormat,
  parseRequestedHeight,
};
