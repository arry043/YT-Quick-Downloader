# Metrics Reference

Every pipeline stage has a single, non-overlapping measurement boundary in `server/src/services/download-metrics.service.js`:

- **Network Boundary**: `networkVideoBytesReceived`, `networkAudioBytesReceived`, `uniqueVideoBytesReceived`, `uniqueAudioBytesReceived`, `retryBytesReceived`. Counted once when bytes are read from the upstream socket (in `parallel-download.service.js` or single-stream metering transforms).
- **Ordered Buffer Boundary**: `orderedVideoBytesEmitted`, `orderedAudioBytesEmitted`. Counted when `OrderedByteStream` pushes contiguous bytes downstream.
- **FFmpeg Input Boundary**: `ffmpegVideoInputBytes`, `ffmpegAudioInputBytes`. Counted via `createMeteringTransform` entering `pipe:3` / `pipe:4` or `pipe:0`.
- **FFmpeg Output Boundary**: `ffmpegOutputBytes`. Counted once on FFmpeg `stdout`.
- **HTTP Response Boundary**: `httpResponseBytesWritten`. Counted once in `stream.service.js` `pipeReadableToResponse`.

## Bottleneck Classification
`classifyBottleneck()` includes a 1500 ms startup warm-up (`initializing`), a 64 KiB minimum threshold (`insufficient-data`), and 2-interval hysteresis across: `downstream`, `ordered-buffer`, `ffmpeg-processing`, `ffmpeg-input-starvation`, `upstream`, and `balanced`.
