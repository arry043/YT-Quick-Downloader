/**
 * YT Quick Download — Health Routes
 */

const { Router } = require('express');
const { spawn } = require('child_process');

const router = Router();

// GET /api/health — Server health check
router.get('/', (req, res) => {
  res.json({
    status: 'ok',
    timestamp: new Date().toISOString(),
    uptime: process.uptime(),
  });
});

// GET /api/health/ytdlp — Check if yt-dlp is available
router.get('/ytdlp', (req, res) => {
  const ytdlpPath = process.env.YTDLP_PATH || 'yt-dlp';
  const proc = spawn(ytdlpPath, ['--version'], { timeout: 5000 });

  let version = '';
  let responded = false;
  proc.stdout.on('data', (chunk) => { version += chunk.toString(); });

  proc.on('close', (code) => {
    if (responded) return;
    responded = true;
    if (code === 0) {
      res.json({ status: 'ok', version: version.trim() });
    } else {
      res.status(503).json({ status: 'error', error: 'yt-dlp not available' });
    }
  });

  proc.on('error', () => {
    if (responded) return;
    responded = true;
    res.status(503).json({ status: 'error', error: 'yt-dlp not found. Install with: pip install yt-dlp' });
  });
});

module.exports = router;
