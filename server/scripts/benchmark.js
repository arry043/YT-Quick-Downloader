/**
 * YT Quick Download — Controlled Download Performance Benchmark
 *
 * Benchmarks single-stream, fixed parallel connections (2, 4, 6, 8),
 * and adaptive concurrency against controlled local HTTP fixtures
 * (unrestricted, per-connection throttled, high-latency, mux-stream, audio-stream).
 */

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

process.env.ALLOW_LOCAL_UPSTREAM_TEST = '1';

const downloadService = require('../src/services/download.service');
const processManager = require('../src/services/process-manager.service');

let parallelService = null;
try {
  parallelService = require('../src/services/parallel-download.service');
} catch {
  // Parallel service not yet built during baseline run
}

const TMP_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'ytqd-bench-'));
const PAYLOAD_50M = path.join(TMP_DIR, 'payload-50m.bin');
const VIDEO_MUX = path.join(TMP_DIR, 'video-mux.mp4');
const AUDIO_MUX = path.join(TMP_DIR, 'audio-mux.m4a');

function createFixtures() {
  // 50 MiB deterministic payload
  const chunk = crypto.randomBytes(1024 * 1024);
  const fd = fs.openSync(PAYLOAD_50M, 'w');
  for (let i = 0; i < 50; i++) fs.writeSync(fd, chunk);
  fs.closeSync(fd);

  // 10s synthetic fMP4 video + audio for mux/audio benchmarks
  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'testsrc=duration=10:size=1280x720:rate=30',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    VIDEO_MUX,
  ], { stdio: 'pipe' });

  execFileSync('ffmpeg', [
    '-y', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=10',
    '-c:a', 'aac', '-b:a', '128k',
    '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
    '-f', 'mp4',
    AUDIO_MUX,
  ], { stdio: 'pipe' });
}

function startFixtureServer({ perConnBps = 0, latencyMs = 0 } = {}) {
  const payloadBuf = fs.readFileSync(PAYLOAD_50M);
  const videoBuf = fs.readFileSync(VIDEO_MUX);
  const audioBuf = fs.readFileSync(AUDIO_MUX);

  const server = http.createServer((req, res) => {
    const buf = req.url === '/video.mp4' ? videoBuf : req.url === '/audio.m4a' ? audioBuf : payloadBuf;
    const range = req.headers.range;

    let start = 0;
    let end = buf.length - 1;
    let status = 200;

    if (range) {
      const m = range.match(/bytes=(\d+)-(\d*)/);
      if (m) {
        start = parseInt(m[1], 10);
        end = m[2] ? Math.min(buf.length - 1, parseInt(m[2], 10)) : buf.length - 1;
        status = 206;
      }
    }

    const slice = buf.subarray(start, end + 1);
    const headers = {
      'Content-Type': 'application/octet-stream',
      'Content-Length': String(slice.length),
      'Accept-Ranges': 'bytes',
      'ETag': '"ytqd-bench-v1"',
    };
    if (status === 206) {
      headers['Content-Range'] = `bytes ${start}-${end}/${buf.length}`;
    }

    const send = () => {
      if (req.destroyed || res.destroyed) return;
      res.writeHead(status, headers);
      if (perConnBps <= 0) {
        res.end(slice);
        return;
      }

      // Throttled sender: emit 64 KiB chunks paced to perConnBps
      const chunkSize = 65536;
      const intervalMs = Math.max(1, (chunkSize / perConnBps) * 1000);
      let offset = 0;
      const timer = setInterval(() => {
        if (req.destroyed || res.destroyed) {
          clearInterval(timer);
          return;
        }
        const nextEnd = Math.min(slice.length, offset + chunkSize);
        res.write(slice.subarray(offset, nextEnd));
        offset = nextEnd;
        if (offset >= slice.length) {
          clearInterval(timer);
          res.end();
        }
      }, intervalMs);
    };

    if (latencyMs > 0) {
      setTimeout(send, latencyMs);
    } else {
      send();
    }
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

async function runSingleScenario({ name, baseUrl, mode, fixedConns = null, type = 'video', formatId = '22' }) {
  const rawInfo = {
    title: 'Benchmark',
    formats: type === 'mux'
      ? [
          { format_id: '137', vcodec: 'avc1.640028', acodec: 'none', height: 1080, ext: 'mp4', protocol: 'https', url: `${baseUrl}/video.mp4` },
          { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a', protocol: 'https', url: `${baseUrl}/audio.m4a` },
        ]
      : type === 'audio'
        ? [{ format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, ext: 'm4a', protocol: 'https', url: `${baseUrl}/audio.m4a` }]
        : [{ format_id: '22', vcodec: 'avc1.64001F', acodec: 'mp4a.40.2', height: 720, ext: 'mp4', protocol: 'https', url: `${baseUrl}/payload.bin` }],
  };

  if (fixedConns !== null) {
    process.env.INITIAL_PARALLEL_CONNECTIONS = String(fixedConns);
    process.env.MAX_PARALLEL_CONNECTIONS = String(fixedConns);
    process.env.ENABLE_ADAPTIVE_CONCURRENCY = 'false';
  } else {
    delete process.env.INITIAL_PARALLEL_CONNECTIONS;
    delete process.env.MAX_PARALLEL_CONNECTIONS;
    delete process.env.ENABLE_ADAPTIVE_CONCURRENCY;
  }

  const appServer = http.createServer(async (req, res) => {
    await downloadService.streamDownload(
      'dQw4w9WgXcQ',
      { formatId: type === 'mux' ? '137' : formatId, type: type === 'audio' ? 'audio' : 'video', quality: type === 'audio' ? '192kbps' : '720p', performanceMode: mode },
      res,
      { title: 'Benchmark' },
      { rawInfo }
    );
  });

  await new Promise((r) => appServer.listen(0, '127.0.0.1', r));
  const port = appServer.address().port;

  const t0 = process.hrtime.bigint();
  const cpu0 = process.cpuUsage();
  let firstByteMs = null;
  let totalBytes = 0;
  let peakRssMb = 0;

  try {
    const resp = await fetch(`http://127.0.0.1:${port}/`);
    const reader = resp.body.getReader();
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (firstByteMs === null) {
        firstByteMs = Number(process.hrtime.bigint() - t0) / 1e6;
      }
      totalBytes += value.length;
      const rss = process.memoryUsage().rss / (1024 * 1024);
      if (rss > peakRssMb) peakRssMb = rss;
    }
    const elapsedSec = Math.max(0.001, Number(process.hrtime.bigint() - t0) / 1e9);
    const cpuDelta = process.cpuUsage(cpu0);
    const cpuPct = Math.min(100, ((cpuDelta.user + cpuDelta.system) / 1e6 / elapsedSec) * 100);
    const avgMBs = totalBytes / (1024 * 1024) / elapsedSec;

    return {
      name,
      conns: fixedConns ?? (mode === 'standard' ? 1 : 'auto'),
      avgMBs: avgMBs.toFixed(2),
      durationMs: Math.round(elapsedSec * 1000),
      firstByteMs: Math.round(firstByteMs || 0),
      peakRssMb: Math.round(peakRssMb),
      cpuPct: cpuPct.toFixed(1),
      bytes: totalBytes,
    };
  } finally {
    appServer.closeAllConnections?.();
    appServer.close();
    delete process.env.INITIAL_PARALLEL_CONNECTIONS;
    delete process.env.MAX_PARALLEL_CONNECTIONS;
    delete process.env.ENABLE_ADAPTIVE_CONCURRENCY;
  }
}

async function main() {
  createFixtures();
  const results = [];

  // 1. Throttled per-connection fixture (2.0 MB/s per connection, 20ms latency)
  const throttled = await startFixtureServer({ perConnBps: 2 * 1024 * 1024, latencyMs: 20 });
  try {
    results.push(await runSingleScenario({ name: 'Throttled 2MB/s/conn | Standard (1x)', baseUrl: throttled.baseUrl, mode: 'standard', fixedConns: 1 }));
    if (parallelService) {
      for (const c of [2, 4, 6, 8]) {
        results.push(await runSingleScenario({ name: `Throttled 2MB/s/conn | Parallel (${c}x)`, baseUrl: throttled.baseUrl, mode: 'performance', fixedConns: c }));
      }
      results.push(await runSingleScenario({ name: 'Throttled 2MB/s/conn | Adaptive (Auto)', baseUrl: throttled.baseUrl, mode: 'auto', fixedConns: null }));
    }
  } finally {
    throttled.server.closeAllConnections?.();
    throttled.server.close();
  }

  // 2. Unrestricted local fixture (50 MiB)
  const fast = await startFixtureServer({ perConnBps: 0, latencyMs: 0 });
  try {
    results.push(await runSingleScenario({ name: 'Local Fast 50MiB | Standard (1x)', baseUrl: fast.baseUrl, mode: 'standard', fixedConns: 1 }));
    if (parallelService) {
      results.push(await runSingleScenario({ name: 'Local Fast 50MiB | Adaptive (Auto)', baseUrl: fast.baseUrl, mode: 'auto', fixedConns: null }));
    }
    results.push(await runSingleScenario({ name: 'Live Mux (720p fMP4) | Auto', baseUrl: fast.baseUrl, mode: 'auto', type: 'mux' }));
    results.push(await runSingleScenario({ name: 'Audio MP3 (192kbps) | Auto', baseUrl: fast.baseUrl, mode: 'auto', type: 'audio' }));
  } finally {
    fast.server.closeAllConnections?.();
    fast.server.close();
  }

  console.table(results);

  await processManager.terminateAll();
  fs.rmSync(TMP_DIR, { recursive: true, force: true });
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
