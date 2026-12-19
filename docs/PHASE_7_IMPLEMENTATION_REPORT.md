# Phase 7 Implementation Report

## Executive Summary

Phase 7 recovered 4K download performance, switched the default download mode to **Fastest Original** (`original` / `fastest`), fixed hardware decode capability detection and stage-aware metrics, eliminated MV3 storage/progress races, resolved `npm audit` vulnerabilities, fixed `.gitignore` for `server/.env.example`, and passed an independent 7-pass code review.

## Confirmed Root Causes

1. **Unnecessary 4K AV1/VP9 transcoding by default**: `video.controller.js` did not read `DEFAULT_COMPATIBILITY_MODE` / `DEFAULT_DOWNLOAD_MODE` from `process.env`, and `compatibilityMode` defaulted to `auto` (which marked VP9 and AV1 incompatible). On 4K60 AV1 (~497.66M pixels/sec vs 51.84M for 1080p25), real-time HEVC transcoding is CPU/pixel-bound (`0.90x` on synthetic 4K60 AV1, `0.16x` on complex high-bitrate 4K60 AV1), whereas stream copy runs at `42.55x`–`62.50x`.
2. **Incorrect `Bottleneck: idle` during buffered transcode**: `buffered-transcode.strategy.js` did not update `DownloadMetrics` during Stage 2 local FFmpeg encoding, causing `classifyBottleneck()` to see `0` network/HTTP bytes and report `idle`.
3. **Hardcoded VP9/AV1 hardware decode exclusion**: `buffered-transcode.strategy.js` excluded `vp9` and `av1` from `-hwaccel videotoolbox`, even though FFmpeg 9.1 on M4 executes `-hwaccel videotoolbox` cleanly (`1.96x` on 4K25 VP9, `0.89x` on 4K60 AV1). Replaced with capability-driven `selectHwDecodeArgs()` + automatic software-decode retry.
4. **Fixed 10-minute wall-clock timeout & Node `requestTimeout`**: Replaced fixed timeout with a progress-aware inactivity timeout (`INACTIVITY_TIMEOUT_MS=180000`) plus `server.requestTimeout = 0` in `server/src/index.js`.
5. **`.gitignore` blocking `server/.env.example`**: `.env.*` ignored `server/.env.example`; added `!.env.example`.

## Verification

- `cd server && npm test`: **58/58 tests passing** (`0` failed, `0` skipped) across 10 suites.
- `node --check`: `SYNTAX_OK` across `server/src`, `server/test`, `extension`, and `native-helper`.
- `git diff --check`: passed (`0`).
- `npm audit --omit=dev`: `found 0 vulnerabilities`.
- Live server check: `/api/health`, `/api/video/capabilities`, and `POST /api/video/estimate` verified returning HTTP 200.
