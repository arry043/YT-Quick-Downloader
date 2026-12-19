/**
 * YT Quick Download — Browser WebCodecs Capability Probe
 *
 * Safely probes browser VideoDecoder / VideoEncoder hardware acceleration support
 * without loading media files into RAM.
 */

(function initWebCodecsProbe(globalObj) {
  const WEBCODECS_CODECS = {
    vp9: 'vp09.00.10.08',
    av1: 'av01.0.04M.08',
    h264: 'avc1.640028',
    hevc: 'hvc1.1.6.L120.90',
  };

  async function probeCodecSupport({ width = 1920, height = 1080, framerate = 30 } = {}) {
    if (
      typeof VideoDecoder === 'undefined' ||
      typeof VideoEncoder === 'undefined' ||
      typeof VideoDecoder.isConfigSupported !== 'function' ||
      typeof VideoEncoder.isConfigSupported !== 'function'
    ) {
      return {
        supported: false,
        reason: 'WebCodecs API not available in this browser context',
        decoders: {},
        encoders: {},
      };
    }

    const decoders = {};
    const encoders = {};

    for (const [name, codec] of Object.entries(WEBCODECS_CODECS)) {
      try {
        const decRes = await VideoDecoder.isConfigSupported({
          codec,
          codedWidth: width,
          codedHeight: height,
          hardwareAcceleration: 'prefer-hardware',
        });
        decoders[name] = Boolean(decRes?.supported);
      } catch {
        decoders[name] = false;
      }

      if (name === 'h264' || name === 'hevc') {
        try {
          const encRes = await VideoEncoder.isConfigSupported({
            codec,
            width,
            height,
            framerate,
            bitrate: 8_000_000,
            hardwareAcceleration: 'prefer-hardware',
          });
          encoders[name] = Boolean(encRes?.supported);
        } catch {
          encoders[name] = false;
        }
      }
    }

    return {
      supported: true,
      decoders,
      encoders,
    };
  }

  const exported = { probeCodecSupport, WEBCODECS_CODECS };
  if (typeof module !== 'undefined' && module.exports) {
    module.exports = exported;
  }
  if (globalObj) {
    globalObj.YTQDWebCodecsProbe = exported;
  }
})(typeof globalThis !== 'undefined' ? globalThis : this);
