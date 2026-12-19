# Final Independent Code Review (Phase 7)

An independent 7-pass code review was executed across Architecture, Performance, Reliability, Media Correctness, Security, UX, and Configuration.

## Findings & Fixes Applied

### P1 — Important Issues (All Fixed)

1. **`estimateDownload` hardware flag & `ALLOW_SOFTWARE_TRANSCODING`**: `video.controller.js` previously read `.hardwareAccelerated` instead of `.hardware` on `detectCapabilities()` results and bypassed `selectEncoder()`. Fixed to use `hardwareAccel.selectEncoder()`.
2. **Dual-stage progress fields dropped in Popup & Content Script**: `extension/popup/popup.js:getMergedItem()` and `extension/content/injector.js:normalizeDownload()` omitted `sourceBytesReceived`, `sourceTotalBytes`, `sourceSpeedBps`, `sourceProgressPct`, and `deliveryMode`. Fixed in both files.
3. **MV3 `conversionDone` flag & `loadSessionMaps()` clobber**: `service-worker.js` previously reloaded `chrome.storage.session` on every 750ms poll and did not persist `meta.conversionDone = true`. Added `sessionMapsLoaded` guard and `saveActiveMetaMap()` persistence.
4. **Buffered transcode `-progress`, Stage 3 `onActivity`, and HW decode fallback**: Fixed line-buffered `-progress pipe:3` parsing, added Stage 3 `readStream` `onActivity` heartbeat, and added automatic software-decode retry before invalidating encoder capability cache.
5. **Pre-registration cancellation tombstone & terminal progress ownership**: `process-manager.service.js` now stores `cancelTokenHash` on tombstones, checks ownership before deleting tombstones in `registerRequest()`, and enforces ownership on `terminalRequests` in `getRequestProgress()`.
6. **Duplicate `"Download Mode"` label**: Renamed `#performance-mode` label in `popup.html` to `"Speed Mode"`.
7. **Concurrent completion/interruption race**: Added `completingDownloadIds` in-flight guard to `handleDownloadCompleted` and `handleDownloadInterrupted` in `service-worker.js`.

### P2 — Minor Issues

- Added optional `API Key` input in `popup.html` (`<details class="advanced-settings">`) and wired it in `popup.js`.
- Remaining minor observations: `ffmpeg-processing` bottleneck check in `mux-stream` still checks Node CPU (`nodeCpuPct`) rather than child FFmpeg CPU; `render.yaml` has `YOUR_EXTENSION_ID` template placeholder for production deployment.
