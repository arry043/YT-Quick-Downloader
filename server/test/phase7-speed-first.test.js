/**
 * YT Quick Download — Phase 7 Speed-First Architecture, Metrics & Hardening Tests
 */

const test = require('node:test');
const assert = require('node:assert/strict');

const { DownloadMetrics } = require('../src/services/download-metrics.service');
const hardwareAccel = require('../src/services/media/hardware-acceleration.service');
const formatResolver = require('../src/services/format-resolver.service');

test('Phase 7: DownloadMetrics never reports idle during active local buffered transcode', () => {
  const metrics = new DownloadMetrics({
    requestId: 'req_p7_metrics',
    mode: 'auto',
    quality: '2160p',
    strategy: 'buffered-transcode',
  });
  metrics.addNetworkBytes(128 * 1024);
  metrics.setLocalStage('converting');

  const bottleneck = metrics.classifyBottleneck({
    elapsedMs: 3000,
    netTotalBps: 0,
    ffInBps: 0,
    ffOutBps: 0,
    httpOutBps: 0,
    backpressurePct: 0,
    bufferPct: 0,
    nodeCpuPct: 45,
  });

  assert.equal(bottleneck.classification, 'ffmpeg-processing');
  assert.equal(bottleneck.confidence, 'high');

  metrics.setLocalStage('finalizing');
  const fin = metrics.classifyBottleneck({
    elapsedMs: 4000,
    netTotalBps: 0,
    ffInBps: 0,
    ffOutBps: 0,
    httpOutBps: 0,
    backpressurePct: 0,
    bufferPct: 0,
    nodeCpuPct: 10,
  });
  assert.equal(fin.classification, 'finalization');
});

test('Phase 7: hardwareAccel probes hwaccels and selectHwDecodeArgs does not exclude VP9/AV1', async () => {
  const caps = await hardwareAccel.detectCapabilities();
  assert.ok(Array.isArray(caps.hwaccels));
  if (process.platform === 'darwin') {
    assert.ok(caps.hwaccels.includes('videotoolbox'));
    assert.deepEqual(hardwareAccel.selectHwDecodeArgs('av1', caps), ['-hwaccel', 'videotoolbox']);
    assert.deepEqual(hardwareAccel.selectHwDecodeArgs('vp9', caps), ['-hwaccel', 'videotoolbox']);
  }
});

test('Phase 7: resolveDownloadPlan defaults to original (no transcode) for 4K AV1/VP9', async () => {
  const mockRawInfo = {
    title: '4K60 Test Video',
    duration: 300,
    formats: [
      { format_id: '401', vcodec: 'av01.0.13M.08', acodec: 'none', height: 2160, fps: 60, tbr: 16000, ext: 'mp4', protocol: 'https', url: 'https://example.com/v401.mp4', filesize: 600_000_000 },
      { format_id: '315', vcodec: 'vp9', acodec: 'none', height: 2160, fps: 60, tbr: 18000, ext: 'webm', protocol: 'https', url: 'https://example.com/v315.webm', filesize: 650_000_000 },
      { format_id: '140', vcodec: 'none', acodec: 'mp4a.40.2', abr: 128, tbr: 128, ext: 'm4a', protocol: 'https', url: 'https://example.com/a140.m4a', filesize: 5_000_000 },
    ],
  };

  const plan = await formatResolver.resolveDownloadPlan(
    'dQw4w9WgXcQ',
    { type: 'video', quality: '2160p', compatibilityMode: 'original' },
    { rawInfo: mockRawInfo }
  );

  assert.equal(plan.strategy, 'mux-stream');
  assert.equal(plan.processingPlan.videoAction, 'copy');
  // Prefers VP9 (format 315) over AV1 (format 401) at equal 4K60 tier
  assert.equal(plan.videoFormat.format_id, '315');
});

test('Phase 7: yt-dlp invocations always include --ignore-config and never pass cookie/credential args', () => {
  const ytdlpService = require('../src/services/ytdlp.service');
  const prevBrowser = process.env.YTDLP_COOKIES_FROM_BROWSER;
  const prevFile = process.env.YTDLP_COOKIES_FILE;
  process.env.YTDLP_COOKIES_FROM_BROWSER = 'chrome';
  process.env.YTDLP_COOKIES_FILE = '/tmp/fake-cookies.txt';

  try {
    const args = ytdlpService.buildAnonymousYtdlpArgs([
      '-J', '--no-playlist', '--cookies-from-browser', 'chrome', '--cookies=/tmp/x', 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
    ]);
    assert.ok(args.includes('--ignore-config'));
    assert.equal(args.some((a) => String(a).includes('--cookies')), false);

    const env = ytdlpService.buildSanitizedYtdlpEnv();
    assert.equal('YTDLP_COOKIES_FROM_BROWSER' in env, false);
    assert.equal('YTDLP_COOKIES_FILE' in env, false);
  } finally {
    if (prevBrowser === undefined) delete process.env.YTDLP_COOKIES_FROM_BROWSER;
    else process.env.YTDLP_COOKIES_FROM_BROWSER = prevBrowser;
    if (prevFile === undefined) delete process.env.YTDLP_COOKIES_FILE;
    else process.env.YTDLP_COOKIES_FILE = prevFile;
  }
});
