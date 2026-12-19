#!/usr/bin/env node
/**
 * YT Quick Download Engine — Optional Chrome Native Messaging Host
 *
 * Implements Chrome's 4-byte little-endian length-prefixed JSON protocol over stdin/stdout.
 * Security:
 * - No arbitrary shell commands (spawn uses shell: false and fixed argument builders).
 * - Strict path validation restricted to user-configured/allowed working directories.
 * - Strict message schema validation.
 */

'use strict';

const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

const PROTOCOL_VERSION = '1.0.0';
const DEFAULT_WORK_DIR = path.join(os.tmpdir(), 'ytqd-engine');
const ALLOWED_ENCODERS = new Set([
  'hevc_videotoolbox',
  'h264_videotoolbox',
  'libx264',
  'libx265',
]);

const activeJobs = new Map();

function writeNativeMessage(payload) {
  const json = JSON.stringify(payload);
  const body = Buffer.from(json, 'utf8');
  const header = Buffer.alloc(4);
  header.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([header, body]));
}

function getAllowedBaseDir() {
  return path.resolve(process.env.YTQD_ENGINE_WORK_DIR || DEFAULT_WORK_DIR);
}

function resolveSafePath(targetPath) {
  if (typeof targetPath !== 'string' || targetPath.trim().length === 0) {
    throw new Error('Invalid file path');
  }
  const baseDir = getAllowedBaseDir();
  const resolved = path.resolve(baseDir, targetPath);
  const rel = path.relative(baseDir, resolved);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error('Path traversal outside allowed engine directory is forbidden');
  }
  return resolved;
}

function runCommand(bin, args, timeoutMs = 15000) {
  return new Promise((resolve, reject) => {
    const proc = spawn(bin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      proc.kill('SIGKILL');
      reject(new Error(`${bin} timed out after ${timeoutMs}ms`));
    }, timeoutMs);

    proc.stdout.on('data', (d) => {
      if (stdout.length < 131072) stdout += d.toString();
    });
    proc.stderr.on('data', (d) => {
      if (stderr.length < 131072) stderr += d.toString();
    });
    proc.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, stdout, stderr });
    });
  });
}

async function handleCapabilities() {
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  const versionRes = await runCommand(ffmpegBin, ['-version'], 5000).catch(() => null);
  const encodersRes = await runCommand(ffmpegBin, ['-encoders'], 5000).catch(() => null);
  const rawEncoders = encodersRes?.stdout || '';
  const availableEncoders = [...ALLOWED_ENCODERS].filter((enc) => rawEncoders.includes(enc));

  return {
    ok: true,
    protocolVersion: PROTOCOL_VERSION,
    platform: process.platform,
    arch: process.arch,
    cpus: os.cpus().length,
    ffmpegAvailable: Boolean(versionRes && versionRes.code === 0),
    ffmpegVersion: versionRes?.stdout?.split('\n')[0] || null,
    availableEncoders,
    workDir: getAllowedBaseDir(),
  };
}

async function handleBenchmark() {
  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  const caps = await handleCapabilities();
  if (!caps.ffmpegAvailable) {
    return { ok: false, error: 'FFmpeg not available on host' };
  }
  const encoder = caps.availableEncoders.includes('hevc_videotoolbox')
    ? 'hevc_videotoolbox'
    : caps.availableEncoders.includes('h264_videotoolbox')
      ? 'h264_videotoolbox'
      : 'libx264';

  const start = Date.now();
  const res = await runCommand(
    ffmpegBin,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-f',
      'lavfi',
      '-i',
      'testsrc2=size=1280x720:rate=30:duration=2',
      '-c:v',
      encoder,
      '-f',
      'null',
      '-',
    ],
    20000
  );
  const elapsedMs = Date.now() - start;
  return {
    ok: res.code === 0,
    encoder,
    elapsedMs,
    speedMultiplier: elapsedMs > 0 ? Number((2000 / elapsedMs).toFixed(2)) : 0,
    error: res.code === 0 ? null : res.stderr.trim(),
  };
}

function handleTranscode(msg) {
  const jobId = String(msg.jobId || `job_${Date.now()}`);
  const encoder = ALLOWED_ENCODERS.has(msg.encoder) ? msg.encoder : 'libx264';
  const inputPath = resolveSafePath(msg.inputFile);
  const outputPath = resolveSafePath(msg.outputFile);

  if (!fs.existsSync(inputPath)) {
    throw new Error('Input file does not exist in engine workspace');
  }
  fs.mkdirSync(path.dirname(outputPath), { recursive: true });

  const ffmpegBin = process.env.FFMPEG_PATH || 'ffmpeg';
  const args = [
    '-hide_banner',
    '-nostdin',
    '-y',
    '-i',
    inputPath,
    '-c:v',
    encoder,
    ...(encoder === 'hevc_videotoolbox' ? ['-tag:v', 'hvc1'] : []),
    '-c:a',
    'aac',
    '-movflags',
    '+faststart',
    outputPath,
  ];

  const proc = spawn(ffmpegBin, args, { shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  activeJobs.set(jobId, proc);

  proc.on('close', (code) => {
    activeJobs.delete(jobId);
    writeNativeMessage({
      type: 'transcode_complete',
      jobId,
      ok: code === 0,
      code,
      outputFile: path.relative(getAllowedBaseDir(), outputPath),
    });
  });

  return { ok: true, jobId, status: 'started', encoder };
}

async function processMessage(msg) {
  const id = msg?.id ?? null;
  try {
    if (!msg || typeof msg !== 'object' || typeof msg.action !== 'string') {
      return { id, ok: false, error: 'Invalid message format: action is required' };
    }
    switch (msg.action) {
      case 'ping':
        return { id, ok: true, pong: true, protocolVersion: PROTOCOL_VERSION };
      case 'capabilities':
        return { id, ...(await handleCapabilities()) };
      case 'benchmark':
        return { id, ...(await handleBenchmark()) };
      case 'transcode':
        return { id, ...handleTranscode(msg) };
      case 'cancel': {
        const proc = activeJobs.get(String(msg.jobId || ''));
        if (proc) {
          proc.kill('SIGTERM');
          activeJobs.delete(String(msg.jobId));
          return { id, ok: true, cancelled: true };
        }
        return { id, ok: true, cancelled: false };
      }
      default:
        return { id, ok: false, error: `Unsupported action: ${msg.action}` };
    }
  } catch (err) {
    return { id, ok: false, error: err.message };
  }
}

function startHost() {
  let buffer = Buffer.alloc(0);
  process.stdin.on('data', async (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 4) {
      const msgLen = buffer.readUInt32LE(0);
      if (msgLen > 1024 * 1024) {
        writeNativeMessage({ ok: false, error: 'Message exceeds 1 MiB limit' });
        buffer = Buffer.alloc(0);
        return;
      }
      if (buffer.length < 4 + msgLen) break;
      const body = buffer.slice(4, 4 + msgLen).toString('utf8');
      buffer = buffer.slice(4 + msgLen);
      let parsed;
      try {
        parsed = JSON.parse(body);
      } catch {
        writeNativeMessage({ ok: false, error: 'Malformed JSON payload' });
        continue;
      }
      const response = await processMessage(parsed);
      writeNativeMessage(response);
    }
  });
}

if (require.main === module) {
  startHost();
}

module.exports = {
  PROTOCOL_VERSION,
  resolveSafePath,
  processMessage,
};
