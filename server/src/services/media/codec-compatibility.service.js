/**
 * YT Quick Download — Codec Normalization & Compatibility Evaluation
 */

const COMPATIBILITY_MODES = new Set(['auto', 'original', 'universal', 'apple', 'editing']);
const CONVERSION_QUALITIES = new Set(['efficient', 'balanced', 'high', 'maximum']);
const DELIVERY_PREFERENCES = new Set(['auto', 'live', 'finalized']);
const HARDWARE_PREFERENCES = new Set(['auto', 'enabled', 'disabled']);

function normalizeVideoCodec(rawCodec) {
  if (!rawCodec || rawCodec === 'none') return 'none';
  const c = String(rawCodec).toLowerCase().trim();
  if (c.startsWith('avc1') || c.startsWith('avc3') || c.includes('h264') || c === 'avc') return 'h264';
  if (c.startsWith('hvc1') || c.startsWith('hev1') || c.includes('hevc') || c.includes('h265')) return 'hevc';
  if (c.startsWith('vp09') || c.startsWith('vp9')) return 'vp9';
  if (c.startsWith('vp08') || c.startsWith('vp8')) return 'vp8';
  if (c.startsWith('av01') || c.startsWith('av1')) return 'av1';
  return c;
}

function normalizeAudioCodec(rawCodec) {
  if (!rawCodec || rawCodec === 'none') return 'none';
  const c = String(rawCodec).toLowerCase().trim();
  if (c.startsWith('mp4a') || c === 'aac') return 'aac';
  if (c.includes('opus')) return 'opus';
  if (c.includes('vorbis')) return 'vorbis';
  if (c.includes('mp3') || c === 'mp4a.40.34') return 'mp3';
  if (c.includes('flac')) return 'flac';
  if (c.includes('ac-3') || c === 'ac3') return 'ac3';
  return c;
}

function isVideoCodecCompatibleWithMode(normVideoCodec, mode) {
  if (mode === 'original') return true;
  if (mode === 'universal' || mode === 'editing') {
    return normVideoCodec === 'h264';
  }
  if (mode === 'apple' || mode === 'auto') {
    return normVideoCodec === 'h264' || normVideoCodec === 'hevc';
  }
  return false;
}

function isAudioCodecCompatibleWithMp4(normAudioCodec) {
  return normAudioCodec === 'aac' || normAudioCodec === 'mp3' || normAudioCodec === 'ac3';
}

function selectTargetVideoCodec(mode, sourceVideoCodec, hwCaps, { height = 0, isHdr = false } = {}) {
  if (mode === 'original') return sourceVideoCodec;
  if (mode === 'universal' || mode === 'editing') return 'h264';
  if (mode === 'apple') return 'hevc';
  // Smart Auto: prefer HEVC for >1080p or HDR when hardware HEVC is available, else H.264
  if ((height > 1080 || isHdr) && hwCaps?.hevc?.available) return 'hevc';
  if (hwCaps?.h264?.available) return 'h264';
  if (hwCaps?.hevc?.available) return 'hevc';
  return 'h264';
}

function validateMode(mode, fallback = 'auto') {
  const m = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (m === 'smart') return 'auto';
  if (m === 'fastest') return 'original';
  if (m === 'compatible') return process.platform === 'darwin' ? 'apple' : 'universal';
  return COMPATIBILITY_MODES.has(m) ? m : fallback;
}

function validateConversionQuality(q, fallback = 'balanced') {
  const v = typeof q === 'string' ? q.trim().toLowerCase() : '';
  return CONVERSION_QUALITIES.has(v) ? v : fallback;
}

function validateDeliveryPreference(d, fallback = 'auto') {
  const v = typeof d === 'string' ? d.trim().toLowerCase() : '';
  return DELIVERY_PREFERENCES.has(v) ? v : fallback;
}

function validateHardwarePreference(h, fallback = 'auto') {
  const v = typeof h === 'string' ? h.trim().toLowerCase() : '';
  return HARDWARE_PREFERENCES.has(v) ? v : fallback;
}

module.exports = {
  COMPATIBILITY_MODES,
  CONVERSION_QUALITIES,
  DELIVERY_PREFERENCES,
  HARDWARE_PREFERENCES,
  normalizeVideoCodec,
  normalizeAudioCodec,
  isVideoCodecCompatibleWithMode,
  isAudioCodecCompatibleWithMp4,
  selectTargetVideoCodec,
  validateMode,
  validateConversionQuality,
  validateDeliveryPreference,
  validateHardwarePreference,
};
