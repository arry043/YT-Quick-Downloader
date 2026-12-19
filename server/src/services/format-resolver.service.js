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
const codecSelection = require('./media/codec-selection.service');
const processingDecision = require('./media/processing-decision.service');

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

  const codecRank = (vcodec) => {
    const c = String(vcodec || '').toLowerCase();
    if (c.startsWith('avc1') || c.startsWith('avc3') || c.includes('h264')) return 4;
    if (c.startsWith('hvc1') || c.startsWith('hev1') || c.includes('hevc')) return 3;
    if (c.startsWith('vp09') || c.startsWith('vp9')) return 2;
    if (c.startsWith('av01') || c.includes('av1')) return 1;
    return 0;
  };

  videoFormats.sort((a, b) => {
    const hDiff = (b.height || 0) - (a.height || 0);
    if (hDiff !== 0) return hDiff;
    // Prefer combined format at same height if available
    const aCombined = a.acodec && a.acodec !== 'none' ? 1 : 0;
    const bCombined = b.acodec && b.acodec !== 'none' ? 1 : 0;
    if (aCombined !== bCombined) return bCombined - aCombined;
    // Prefer higher FPS tier if available, then lower decode-cost codec (H.264 > HEVC > VP9 > AV1)
    const fpsDiff = (b.fps || 0) - (a.fps || 0);
    if (Math.abs(fpsDiff) >= 15) return fpsDiff;
    const cDiff = codecRank(b.vcodec) - codecRank(a.vcodec);
    if (cDiff !== 0) return cDiff;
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
  const {
    formatId = null,
    type = 'video',
    quality = '',
    compatibilityMode = 'auto',
    conversionQuality = 'balanced',
    deliveryMode = 'auto',
    hardwareAcceleration = 'auto',
  } = options;
  const rawInfo = context.rawInfo || await ytdlpService.getRawInfo(videoId, { signal: context.signal });

  if (rawInfo.is_live) {
    const err = new Error('Live streams cannot be downloaded.');
    err.statusCode = 400;
    err.expose = true;
    throw err;
  }

  const formats = Array.isArray(rawInfo.formats) ? rawInfo.formats : [];
  const title = rawInfo.title || 'video';
  const durationSec = rawInfo.duration || null;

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

  // Video download — run Smart Codec Selection Engine
  let videoFmt = pickVideoFormat(formats, { formatId, quality });
  if (!videoFmt) {
    return {
      strategy: 'temporary-file',
      title,
      durationSec,
      ext: 'mp4',
      contentType: 'video/mp4',
      videoFormat: null,
      audioFormat: null,
    };
  }

  const explicitParts = formatId && String(formatId).includes('+') ? String(formatId).split('+') : [];
  let audioFmt = null;
  if (explicitParts[1]) {
    audioFmt = formats.find((f) => String(f.format_id) === explicitParts[1]) || null;
  }
  if (!audioFmt) {
    const preferMp4 = compatibilityMode !== 'original';
    audioFmt = pickBestAudioFormat(formats, { preferMp4Compatible: preferMp4 });
  }

  const processingPlan = await codecSelection.buildProcessingPlan({
    formats,
    videoFormat: videoFmt,
    audioFormat: audioFmt,
    explicitFormatId: Boolean(formatId),
    compatibilityMode,
    conversionQuality,
    deliveryPreference: deliveryMode,
    hardwarePreference: hardwareAcceleration,
  });

  videoFmt = processingPlan.chosenVideoFormat || videoFmt;
  audioFmt = processingPlan.chosenAudioFormat || audioFmt;

  const hasVideo = videoFmt.vcodec && videoFmt.vcodec !== 'none';
  const hasAudio = videoFmt.acodec && videoFmt.acodec !== 'none';

  // Strategy A: Combined audio+video progressive stream (when copy + live)
  if (
    processingPlan.deliveryMode === 'live'
    && processingPlan.videoAction === 'copy'
    && processingPlan.audioAction === 'copy'
    && hasVideo && hasAudio && videoFmt.url && isHttpProtocol(videoFmt.protocol)
  ) {
    await validateUpstreamUrl(videoFmt.url);
    const ext = videoFmt.ext || 'mp4';
    const contentType = ext === 'webm' ? 'video/webm' : ext === 'mkv' ? 'video/x-matroska' : 'video/mp4';
    return {
      strategy: 'direct-stream',
      title,
      durationSec,
      ext,
      contentType,
      videoFormat: videoFmt,
      httpHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
      processingPlan,
    };
  }

  // Validate both URLs for muxing or finalized MP4
  const canStreamVideo = hasVideo && videoFmt.url && isHttpProtocol(videoFmt.protocol);
  const canStreamAudio = hasAudio || (audioFmt && audioFmt.url && isHttpProtocol(audioFmt.protocol));

  if (canStreamVideo && canStreamAudio) {
    await validateUpstreamUrl(videoFmt.url);
    if (!hasAudio && audioFmt?.url) {
      await validateUpstreamUrl(audioFmt.url);
    }

    const sourceSizeBytes = (videoFmt.filesize || videoFmt.filesize_approx || 0)
      + (audioFmt?.filesize || audioFmt?.filesize_approx || 0);
    const routeDecision = processingDecision.selectTranscodeExecutionRoute({
      processingPlan,
      durationSec,
      sourceSizeBytes,
      deliveryPreference: deliveryMode,
    });

    if (routeDecision.route === 'buffered-transcode') {
      const ext = processingPlan.outputContainer || 'mp4';
      return {
        strategy: 'buffered-transcode',
        title,
        durationSec,
        ext,
        contentType: ext === 'webm' ? 'video/webm' : 'video/mp4',
        videoFormat: videoFmt,
        audioFormat: hasAudio ? null : audioFmt,
        videoHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
        audioHeaders: audioFmt?.http_headers || rawInfo.http_headers || {},
        processingPlan,
        estimatedCompletionSec: routeDecision.estimatedSec,
      };
    }

    if (processingPlan.deliveryMode === 'finalized') {
      const ext = processingPlan.outputContainer || 'mp4';
      return {
        strategy: 'finalized-mp4',
        title,
        durationSec,
        ext,
        contentType: ext === 'webm' ? 'video/webm' : 'video/mp4',
        videoFormat: videoFmt,
        audioFormat: hasAudio ? null : audioFmt,
        videoHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
        audioHeaders: audioFmt?.http_headers || rawInfo.http_headers || {},
        processingPlan,
      };
    }

    if (hasAudio || audioFmt) {
      const ext = processingPlan.outputContainer || 'mp4';
      return {
        strategy: 'mux-stream',
        title,
        durationSec,
        ext,
        contentType: ext === 'webm' ? 'video/webm' : 'video/mp4',
        videoFormat: videoFmt,
        audioFormat: hasAudio ? null : audioFmt,
        copyVideo: processingPlan.videoAction === 'copy',
        copyAudio: processingPlan.audioAction === 'copy',
        videoHeaders: videoFmt.http_headers || rawInfo.http_headers || {},
        audioHeaders: audioFmt?.http_headers || rawInfo.http_headers || {},
        processingPlan,
      };
    }
  }

  // Strategy D: Controlled compatibility fallback
  return {
    strategy: 'temporary-file',
    title,
    durationSec,
    ext: 'mp4',
    contentType: 'video/mp4',
    videoFormat: videoFmt,
    audioFormat: audioFmt,
    processingPlan,
  };
}

module.exports = {
  resolveDownloadPlan,
  pickBestAudioFormat,
  pickVideoFormat,
  parseRequestedHeight,
};
