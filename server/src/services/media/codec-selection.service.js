/**
 * YT Quick Download — Smart Codec Selection Engine
 *
 * Evaluates source representations, user compatibility mode, conversion quality,
 * delivery preference, and verified backend hardware capabilities to produce a
 * deterministic processing plan that avoids unnecessary transcoding.
 */

const {
  normalizeVideoCodec,
  normalizeAudioCodec,
  isVideoCodecCompatibleWithMode,
  isAudioCodecCompatibleWithMp4,
  selectTargetVideoCodec,
  validateMode,
  validateConversionQuality,
  validateDeliveryPreference,
  validateHardwarePreference,
} = require('./codec-compatibility.service');
const hardwareAccel = require('./hardware-acceleration.service');
const { getKeyframeIntervalSeconds } = require('./encoding-profile.service');

function isSmartCodecEnabled() {
  return String(process.env.SMART_CODEC_SELECTION || 'true').toLowerCase() !== 'false';
}

function isFinalizedEnabled() {
  return String(process.env.ENABLE_FINALIZED_MP4 || 'true').toLowerCase() !== 'false';
}

function isLiveTranscodingEnabled() {
  return String(process.env.ENABLE_LIVE_TRANSCODING || 'true').toLowerCase() !== 'false';
}

function isPreferLiveStreaming() {
  return String(process.env.PREFER_LIVE_STREAMING || 'true').toLowerCase() !== 'false';
}

function isPreserveHdr() {
  return String(process.env.PRESERVE_HDR || 'true').toLowerCase() !== 'false';
}

function is10BitOrHdrFormat(fmt) {
  if (!fmt) return false;
  const dr = String(fmt.dynamic_range || '').toUpperCase();
  if (dr && dr !== 'SDR') return true;
  const vcodec = String(fmt.vcodec || '').toLowerCase();
  if (vcodec.includes('vp09.02') || vcodec.includes('hev1.2') || vcodec.includes('hvc1.2')) return true;
  return false;
}

/**
 * Find an equivalent compatible video format at the exact same height & fps
 * so we can stream-copy instead of transcoding when the user didn't lock a
 * specific incompatible codec.
 */
function findEquivalentCompatibleVideo(formats, targetFmt, mode) {
  if (!targetFmt || !Array.isArray(formats)) return null;
  const targetHeight = targetFmt.height || 0;
  const targetFps = targetFmt.fps || 0;

  const candidates = formats.filter((f) => {
    if (!f.vcodec || f.vcodec === 'none') return false;
    if ((f.height || 0) !== targetHeight) return false;
    if (targetFps && f.fps && Math.abs(f.fps - targetFps) > 2) return false;
    const protocol = String(f.protocol || '').toLowerCase();
    if (protocol.includes('m3u8') || protocol.includes('manifest')) return false;
    const norm = normalizeVideoCodec(f.vcodec);
    return isVideoCodecCompatibleWithMode(norm, mode);
  });

  if (candidates.length === 0) return null;

  candidates.sort((a, b) => {
    const aComb = a.acodec && a.acodec !== 'none' ? 1 : 0;
    const bComb = b.acodec && b.acodec !== 'none' ? 1 : 0;
    if (aComb !== bComb) return bComb - aComb;
    return (b.tbr || 0) - (a.tbr || 0);
  });

  return candidates[0];
}

/**
 * Build a deterministic Smart Codec Processing Plan.
 */
async function buildProcessingPlan({
  formats = [],
  videoFormat = null,
  audioFormat = null,
  explicitFormatId = false,
  compatibilityMode = 'auto',
  conversionQuality = 'balanced',
  deliveryPreference = 'auto',
  hardwarePreference = 'auto',
} = {}) {
  const mode = validateMode(compatibilityMode, process.env.DEFAULT_COMPATIBILITY_MODE || 'auto');
  const quality = validateConversionQuality(conversionQuality, process.env.DEFAULT_CONVERSION_QUALITY || 'balanced');
  const deliveryPref = validateDeliveryPreference(deliveryPreference, process.env.DEFAULT_DELIVERY_MODE || 'auto');
  const hwPref = validateHardwarePreference(hardwarePreference, process.env.HARDWARE_ACCELERATION || 'auto');

  let chosenVideo = videoFormat;
  const chosenAudio = audioFormat;

  const initialVideoCodec = normalizeVideoCodec(chosenVideo?.vcodec);
  const initialAudioCodec = normalizeAudioCodec(
    chosenVideo?.acodec && chosenVideo.acodec !== 'none' ? chosenVideo.acodec : chosenAudio?.acodec
  );

  // If Smart Codec Selection is active and the current video codec is incompatible
  // with the target mode, check if an equivalent compatible source exists at the
  // exact same resolution & FPS (when user didn't explicitly lock an incompatible formatId)
  let switchedSource = false;
  if (
    isSmartCodecEnabled()
    && !explicitFormatId
    && chosenVideo
    && !isVideoCodecCompatibleWithMode(initialVideoCodec, mode)
  ) {
    const equiv = findEquivalentCompatibleVideo(formats, chosenVideo, mode);
    if (equiv) {
      chosenVideo = equiv;
      switchedSource = true;
    }
  }

  const srcVideoCodec = normalizeVideoCodec(chosenVideo?.vcodec);
  const srcAudioCodec = normalizeAudioCodec(
    chosenVideo?.acodec && chosenVideo.acodec !== 'none' ? chosenVideo.acodec : chosenAudio?.acodec
  );
  const isHdr = is10BitOrHdrFormat(chosenVideo);
  const keyframeIntervalSeconds = getKeyframeIntervalSeconds(mode);

  const videoCompatible = isVideoCodecCompatibleWithMode(srcVideoCodec, mode);
  const audioCompatible = srcAudioCodec === 'none' || isAudioCodecCompatibleWithMp4(srcAudioCodec);

  let videoAction = 'copy';
  let audioAction = 'copy';
  let outputVideoCodec = srcVideoCodec;
  let outputAudioCodec = srcAudioCodec;
  let outputContainer = 'mp4';
  let encoder = null;
  let hardwareAccelerated = false;
  let deliveryMode = deliveryPref === 'finalized' && isFinalizedEnabled() ? 'finalized' : 'live';
  let warning = null;
  let reason = '';

  if (mode === 'original') {
    videoAction = 'copy';
    audioAction = 'copy';
    if ((srcVideoCodec === 'vp9' || srcVideoCodec === 'vp8' || srcVideoCodec === 'av1') && (srcAudioCodec === 'opus' || srcAudioCodec === 'vorbis')) {
      outputContainer = 'webm';
      reason = 'Original Quality mode preserves source codecs in WebM container';
    } else {
      outputContainer = 'mp4';
      reason = 'Original Quality mode preserves source codecs with stream copy';
    }
    if (srcVideoCodec === 'vp9' || srcVideoCodec === 'av1') {
      warning = `Original ${srcVideoCodec.toUpperCase()} video. VLC is recommended for playback; QuickTime compatibility is not guaranteed.`;
    }
  } else if (videoCompatible && audioCompatible) {
    videoAction = 'copy';
    audioAction = 'copy';
    outputContainer = 'mp4';
    if (deliveryPref === 'finalized' && isFinalizedEnabled()) {
      deliveryMode = 'finalized';
      reason = `${switchedSource ? 'Selected compatible source; ' : ''}lossless finalized MP4 (+faststart) per delivery preference`;
    } else if (mode === 'editing' && deliveryPref === 'auto' && isFinalizedEnabled()) {
      deliveryMode = 'finalized';
      reason = `${switchedSource ? 'Selected compatible source; ' : ''}finalized MP4 (+faststart) for editor timeline seeking`;
    } else {
      deliveryMode = 'live';
      reason = switchedSource
        ? `Selected compatible ${srcVideoCodec.toUpperCase()} representation at same resolution/FPS`
        : `Source ${srcVideoCodec.toUpperCase()} + ${srcAudioCodec.toUpperCase()} is natively compatible`;
    }
  } else if (videoCompatible && !audioCompatible) {
    videoAction = 'copy';
    audioAction = 'transcode';
    outputAudioCodec = 'aac';
    outputContainer = 'mp4';
    deliveryMode = deliveryPref === 'finalized' && isFinalizedEnabled() ? 'finalized' : 'live';
    reason = `Video ${srcVideoCodec.toUpperCase()} copied; audio ${srcAudioCodec.toUpperCase()} converted to AAC-LC (${deliveryMode})`;
  } else {
    // Video transcoding required for target compatibility mode (e.g. VP9 -> HEVC/H.264)
    const hwCaps = await hardwareAccel.detectCapabilities();
    const targetCodec = selectTargetVideoCodec(mode, srcVideoCodec, hwCaps, {
      height: chosenVideo?.height || 0,
      isHdr,
    });
    const selectedEnc = hardwareAccel.selectEncoder({
      targetCodec,
      hwPreference: hwPref,
      capabilities: hwCaps,
    });

    if (selectedEnc) {
      videoAction = 'transcode';
      outputVideoCodec = targetCodec;
      encoder = selectedEnc.encoder;
      hardwareAccelerated = selectedEnc.hardwareAccelerated;
      audioAction = audioCompatible ? 'copy' : 'transcode';
      outputAudioCodec = audioCompatible ? srcAudioCodec : 'aac';
      outputContainer = 'mp4';

      const canLiveTranscode = isLiveTranscodingEnabled() && isPreferLiveStreaming();
      if (deliveryPref === 'finalized' && isFinalizedEnabled()) {
        deliveryMode = 'finalized';
      } else if (deliveryPref === 'live') {
        deliveryMode = 'live';
      } else if (mode === 'editing' && isFinalizedEnabled()) {
        deliveryMode = 'finalized';
      } else if (canLiveTranscode) {
        deliveryMode = 'live';
      } else {
        deliveryMode = isFinalizedEnabled() ? 'finalized' : 'live';
      }

      reason = `${srcVideoCodec.toUpperCase()} source -> ${targetCodec.toUpperCase()} (${encoder}) for ${mode} compatibility (${deliveryMode})`;
    } else {
      // No compatible video encoder available; preserve original and warn
      videoAction = 'copy';
      audioAction = audioCompatible ? 'copy' : 'transcode';
      outputAudioCodec = audioCompatible ? srcAudioCodec : 'aac';
      outputContainer = (srcVideoCodec === 'vp9' || srcVideoCodec === 'av1') && srcAudioCodec === 'opus' ? 'webm' : 'mp4';
      warning = `No ${targetCodec.toUpperCase()} encoder available; preserving ${srcVideoCodec.toUpperCase()}.`;
      reason = 'Fallback to stream copy because no compatible video encoder is available';
    }
  }

  return {
    requestedQuality: chosenVideo?.height ? `${chosenVideo.height}p` : '',
    requestedFps: chosenVideo?.fps || null,
    compatibilityMode: mode,
    conversionQuality: quality,
    deliveryPreference: deliveryPref,
    sourceVideoCodec: srcVideoCodec,
    sourceAudioCodec: srcAudioCodec,
    outputVideoCodec,
    outputAudioCodec,
    outputContainer,
    videoAction,
    audioAction,
    encoder,
    hardwareAccelerated,
    deliveryMode,
    keyframeIntervalSeconds,
    preservesResolution: true,
    preservesFrameRate: true,
    isHdr,
    preserveHdr: isPreserveHdr(),
    requiresTemporaryFile: deliveryMode === 'finalized',
    switchedSource,
    chosenVideoFormat: chosenVideo,
    chosenAudioFormat: chosenAudio,
    warning,
    reason,
  };
}

module.exports = {
  buildProcessingPlan,
  findEquivalentCompatibleVideo,
  is10BitOrHdrFormat,
};
