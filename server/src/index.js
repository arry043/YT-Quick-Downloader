/**
 * YT Quick Download — Express Server Entry Point
 */

require('dotenv').config();

const express = require('express');
const helmet = require('helmet');
const logger = require('./utils/logger');
const createCorsMiddleware = require('./middleware/cors');
const createRateLimiter = require('./middleware/rateLimit');
const apiKeyAuth = require('./middleware/auth');
const errorHandler = require('./middleware/errorHandler');
const videoRoutes = require('./routes/video.routes');
const healthRoutes = require('./routes/health.routes');
const processManager = require('./services/process-manager.service');

const app = express();
const PORT = parseInt(process.env.PORT, 10) || 3000;
const trustProxyRaw = process.env.TRUST_PROXY;
const parsedTrustProxy = trustProxyRaw === undefined
  ? 1
  : (trustProxyRaw === 'false' || trustProxyRaw === '0')
    ? 0
    : (trustProxyRaw === 'true' ? true : (Number.isFinite(Number(trustProxyRaw)) ? Number(trustProxyRaw) : trustProxyRaw));
app.set('trust proxy', parsedTrustProxy);

// ── Security ──
app.use(helmet({ crossOriginResourcePolicy: { policy: 'cross-origin' } }));

// ── CORS ──
app.use(createCorsMiddleware());

// ── Rate Limiting ──
app.use(createRateLimiter());

// ── Body Parsing ──
app.use(express.json({ limit: '1mb' }));

// ── Request Logging ──
app.use((req, res, next) => {
  logger.info(`${req.method} ${req.path}`);
  next();
});

// ── Routes ──
app.use('/api/video', apiKeyAuth, videoRoutes);
app.use('/api/health', healthRoutes);

// ── Root ──
app.get('/', (req, res) => {
  res.json({
    name: 'YT Quick Download API',
    version: '1.0.0',
    endpoints: {
      formats: 'GET /api/video/formats/:videoId',
      download: 'GET /api/video/download/:videoId',
      downloadProbe: 'HEAD /api/video/download/:videoId',
      info: 'GET /api/video/info/:videoId',
      thumbnail: 'GET /api/video/thumbnail/:videoId',
      filesize: 'GET /api/video/filesize/:videoId/:formatId',
      health: 'GET /api/health',
      ytdlpHealth: 'GET /api/health/ytdlp',
    },
  });
});

// ── 404 ──
app.use((req, res) => {
  res.status(404).json({ error: `Route not found: ${req.method} ${req.path}` });
});

// ── Error Handler ──
app.use(errorHandler);

if (require.main === module) {
  processManager.cleanupOrphanTempDirs();

  const server = app.listen(PORT, () => {
    logger.info(`🚀 YT Quick Download server running on http://localhost:${PORT}`);
    logger.info(`   Environment: ${process.env.NODE_ENV || 'development'}`);
    if (process.env.NODE_ENV === 'production' && !process.env.API_KEY) {
      logger.warn('⚠️  API_KEY is not set in production. Set API_KEY to prevent unauthorized public access.');
    }
  });
  // Disable Node's 5-minute default requestTimeout so long 4K buffered transcodes are governed
  // by downloadService's progress-aware inactivity timeout instead of dropping idle HTTP sockets.
  server.requestTimeout = 0;
  server.headersTimeout = 60000;

  // ── Graceful Shutdown ──
  async function shutdown(signal) {
    logger.info(`${signal} received. Shutting down gracefully...`);
    const forceTimer = setTimeout(() => { process.exit(1); }, 10000);
    try {
      await processManager.terminateAll();
    } catch (err) {
      logger.warn(`Error terminating active downloads: ${err.message}`);
    }
    server.close(() => {
      clearTimeout(forceTimer);
      logger.info('Server closed.');
      process.exit(0);
    });
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

module.exports = app;
