/**
 * YT Quick Download — Media Output Validation Service
 *
 * Validates finalized media files using ffprobe (container, streams,
 * duration, resolution, codec tags) and optional keyframe/decoder checks.
 */

const { execFile } = require('child_process');
const { promisify } = require('util');

const execFileAsync = promisify(execFile);

function getFfprobePath() {
  return process.env.FFPROBE_PATH || 'ffprobe';
}

function getFfmpegPath() {
  return process.env.FFMPEG_PATH || 'ffmpeg';
}

async function probeOutputFile(filePath) {
  const { stdout } = await execFileAsync(
    getFfprobePath(),
    ['-v', 'error', '-show_format', '-show_streams', '-of', 'json', filePath],
    { timeout: 15000 }
  );
  const parsed = JSON.parse(stdout);
  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const videoStream = streams.find((s) => s.codec_type === 'video') || null;
  const audioStream = streams.find((s) => s.codec_type === 'audio') || null;

  return {
    formatName: parsed.format?.format_name || '',
    durationSec: parsed.format?.duration ? parseFloat(parsed.format.duration) : null,
    sizeBytes: parsed.format?.size ? parseInt(parsed.format.size, 10) : null,
    videoStream,
    audioStream,
  };
}

async function validateKeyframeIntervals(filePath) {
  const { stdout } = await execFileAsync(
    getFfprobePath(),
    [
      '-v', 'error',
      '-select_streams', 'v:0',
      '-skip_frame', 'nokey',
      '-show_entries', 'frame=pts_time',
      '-of', 'csv=p=0',
      filePath,
    ],
    { timeout: 20000 }
  );
  const times = stdout
    .trim()
    .split('\n')
    .map((line) => parseFloat(line))
    .filter(Number.isFinite);

  let maxGapSec = 0;
  for (let i = 1; i < times.length; i++) {
    const gap = times[i] - times[i - 1];
    if (gap > maxGapSec) maxGapSec = gap;
  }
  return { count: times.length, times, maxGapSec };
}

async function validateFullDecode(filePath) {
  await execFileAsync(
    getFfmpegPath(),
    ['-v', 'error', '-i', filePath, '-f', 'null', '-'],
    { timeout: 120000 }
  );
  return true;
}

module.exports = {
  probeOutputFile,
  validateKeyframeIntervals,
  validateFullDecode,
};
