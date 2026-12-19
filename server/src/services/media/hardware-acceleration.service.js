/**
 * YT Quick Download — Runtime Hardware Acceleration Detection
 *
 * Probes FFmpeg encoders and runs short synthetic smoke tests to verify
 * actual hardware initialization (never assuming listed == usable).
 * Caches validated capabilities with failure invalidation.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');
const logger = require('../../utils/logger');

const execFileAsync = promisify(execFile);

const CAPABILITY_CACHE_TTL_MS = 10 * 60 * 1000;
let cachedCapabilities = null;
let cachedAt = 0;

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

async function listAvailableHwaccels() {
  try {
    const { stdout } = await execFileAsync(getFfmpegPath(), ['-hide_banner', '-hwaccels'], {
      timeout: 5000,
    });
    return stdout
      .split(/\r?\n/)
      .map((line) => line.trim().toLowerCase())
      .filter((line) => line && !line.startsWith('hardware acceleration'));
  } catch {
    return [];
  }
}

async function listAvailableEncoders() {
  const { stdout } = await execFileAsync(getFfmpegPath(), ['-hide_banner', '-encoders'], {
    timeout: 5000,
  });
  return stdout;
}

async function smokeTestEncoder(encoderName) {
  try {
    await execFileAsync(
      getFfmpegPath(),
      [
        '-hide_banner',
        '-loglevel', 'error',
        '-f', 'lavfi',
        '-i', 'testsrc=duration=0.2:size=320x240:rate=25',
        '-c:v', encoderName,
        '-pix_fmt', 'yuv420p',
        '-f', 'null',
        '-',
      ],
      { timeout: 8000 }
    );
    return true;
  } catch (err) {
    logger.debug(`[hwaccel] Smoke test failed for ${encoderName}: ${err.message}`);
    return false;
  }
}

function getCandidateEncodersForPlatform() {
  const platform = process.platform;
  if (platform === 'darwin') {
    return {
      hevc: ['hevc_videotoolbox', 'libx265'],
      h264: ['h264_videotoolbox', 'libx264'],
    };
  }
  if (platform === 'win32') {
    return {
      hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_amf', 'libx265'],
      h264: ['h264_nvenc', 'h264_qsv', 'h264_amf', 'libx264'],
    };
  }
  // Linux / Docker
  return {
    hevc: ['hevc_nvenc', 'hevc_qsv', 'hevc_vaapi', 'libx265'],
    h264: ['h264_nvenc', 'h264_qsv', 'h264_vaapi', 'libx264'],
  };
}

function isHardwareEncoderName(name) {
  return Boolean(name && (
    name.includes('videotoolbox')
    || name.includes('nvenc')
    || name.includes('qsv')
    || name.includes('vaapi')
    || name.includes('amf')
  ));
}

async function detectCapabilities({ forceRefresh = false } = {}) {
  const now = Date.now();
  if (!forceRefresh && cachedCapabilities && now - cachedAt < CAPABILITY_CACHE_TTL_MS) {
    return cachedCapabilities;
  }

  let encoderOutput = '';
  try {
    encoderOutput = await listAvailableEncoders();
  } catch (err) {
    logger.warn(`[hwaccel] Failed to list FFmpeg encoders: ${err.message}`);
    return {
      platform: process.platform,
      hevc: { available: false, encoder: null, hardware: false },
      h264: { available: false, encoder: null, hardware: false },
      encoders: {},
    };
  }

  const candidates = getCandidateEncodersForPlatform();
  const results = {
    platform: process.platform,
    hevc: { available: false, encoder: null, hardware: false },
    h264: { available: false, encoder: null, hardware: false },
    encoders: {},
    hwaccels: await listAvailableHwaccels(),
  };

  for (const family of ['hevc', 'h264']) {
    for (const enc of candidates[family]) {
      const listed = encoderOutput.includes(` ${enc} `) || encoderOutput.includes(` ${enc}\n`);
      if (!listed) {
        results.encoders[enc] = false;
        continue;
      }
      const works = await smokeTestEncoder(enc);
      results.encoders[enc] = works;
      if (works && !results[family].available) {
        results[family] = {
          available: true,
          encoder: enc,
          hardware: isHardwareEncoderName(enc),
        };
      }
    }
  }

  cachedCapabilities = results;
  cachedAt = now;
  return results;
}

function invalidateCapabilitiesCache() {
  cachedCapabilities = null;
  cachedAt = 0;
}

function selectEncoder({ targetCodec, hwPreference = 'auto', capabilities }) {
  const allowSw = String(process.env.ALLOW_SOFTWARE_TRANSCODING || 'true').toLowerCase() !== 'false';
  const family = targetCodec === 'hevc' ? 'hevc' : 'h264';
  const swFallback = family === 'hevc' ? 'libx265' : 'libx264';
  const cap = capabilities?.[family];

  if (hwPreference === 'disabled') {
    if (!allowSw) return null;
    if (capabilities?.encoders?.[swFallback]) {
      return { encoder: swFallback, hardwareAccelerated: false };
    }
    return null;
  }

  if (cap?.available && cap.hardware) {
    return { encoder: cap.encoder, hardwareAccelerated: true };
  }

  if (allowSw && capabilities?.encoders?.[swFallback]) {
    return { encoder: swFallback, hardwareAccelerated: false };
  }

  return null;
}

function selectHwDecodeArgs(sourceVideoCodec, capabilities) {
  const hwaccels = capabilities?.hwaccels || [];
  if (process.platform === 'darwin' && hwaccels.includes('videotoolbox')) {
    return ['-hwaccel', 'videotoolbox'];
  }
  if (hwaccels.includes('cuda')) return ['-hwaccel', 'cuda'];
  if (hwaccels.includes('qsv')) return ['-hwaccel', 'qsv'];
  if (hwaccels.includes('d3d11va')) return ['-hwaccel', 'd3d11va'];
  return [];
}

module.exports = {
  detectCapabilities,
  invalidateCapabilitiesCache,
  selectEncoder,
  selectHwDecodeArgs,
  smokeTestEncoder,
  isHardwareEncoderName,
};
