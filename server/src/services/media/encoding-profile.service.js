/**
 * YT Quick Download — Quality-Aware Encoding Profiles
 *
 * Maps conversionQuality (efficient | balanced | high | maximum) and
 * target encoder to FFmpeg arguments without unnecessary bitrate inflation.
 */

const VT_QUALITY_SCALE = {
  efficient: 50,
  balanced: 65,
  high: 75,
  maximum: 85,
};

const SW_CRF_SCALE = {
  efficient: { h264: 26, hevc: 28 },
  balanced: { h264: 22, hevc: 24 },
  high: { h264: 19, hevc: 21 },
  maximum: { h264: 17, hevc: 19 },
};

function getKeyframeIntervalSeconds(compatibilityMode) {
  const defaultKf = parseInt(process.env.DEFAULT_KEYFRAME_INTERVAL_SECONDS, 10) || 2;
  const editingKf = parseInt(process.env.EDITING_KEYFRAME_INTERVAL_SECONDS, 10) || 1;
  return compatibilityMode === 'editing' ? editingKf : defaultKf;
}

function buildVideoEncodeArgs({
  encoder,
  targetCodec,
  conversionQuality = 'balanced',
  compatibilityMode = 'auto',
  is10BitOrHdr = false,
  preserveHdr = true,
} = {}) {
  const qualityKey = VT_QUALITY_SCALE[conversionQuality] ? conversionQuality : 'balanced';
  const keyframeSec = getKeyframeIntervalSeconds(compatibilityMode);
  const args = ['-c:v', encoder];

  const isVt = encoder.includes('videotoolbox');
  const isHevc = targetCodec === 'hevc';

  if (isVt) {
    args.push('-q:v', String(VT_QUALITY_SCALE[qualityKey]));
    if (isHevc) {
      args.push('-tag:v', 'hvc1');
      args.push('-spatial_aq', '1');
      if (is10BitOrHdr && preserveHdr) {
        args.push('-profile:v', 'main10', '-pix_fmt', 'p010le');
      } else {
        args.push('-profile:v', 'main', '-pix_fmt', 'yuv420p');
      }
    } else {
      args.push('-profile:v', 'high', '-pix_fmt', 'yuv420p');
    }
  } else if (encoder === 'libx265') {
    args.push('-crf', String(SW_CRF_SCALE[qualityKey].hevc), '-preset', 'medium', '-tag:v', 'hvc1');
    args.push('-pix_fmt', is10BitOrHdr && preserveHdr ? 'yuv420p10le' : 'yuv420p');
  } else if (encoder === 'libx264') {
    args.push('-crf', String(SW_CRF_SCALE[qualityKey].h264), '-preset', 'medium', '-pix_fmt', 'yuv420p');
  } else {
    // NVENC / QSV / VAAPI generic balanced args
    args.push('-pix_fmt', 'yuv420p');
    if (isHevc) args.push('-tag:v', 'hvc1');
  }

  args.push('-force_key_frames', `expr:gte(t,n_forced*${keyframeSec})`);
  return { args, keyframeIntervalSeconds: keyframeSec };
}

module.exports = {
  buildVideoEncodeArgs,
  getKeyframeIntervalSeconds,
};
