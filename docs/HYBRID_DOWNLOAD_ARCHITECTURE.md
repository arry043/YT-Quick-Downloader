# Hybrid Download & Hardware Acceleration Architecture (Phase 6)

## Overview

Phase 6 introduces an Intelligent Hybrid Download & Hardware Acceleration Engine that selects the fastest compatible processing path for each download without silently reducing resolution, frame rate, HDR, or quality.

## Processing Routes

1. **Direct Stream (`direct-stream`)**: Single combined compatible format streamed directly to Chrome via adaptive parallel HTTP Range acquisition. Zero FFmpeg overhead.
2. **Lossless Remux (`mux-stream` with `copy`)**: Separate compatible video + audio streams muxed into fragmented MP4 (`-c:v copy -c:a copy`) concurrently.
3. **Live Hardware Transcode (`mux-stream` with `hevc_videotoolbox` / `h264_videotoolbox`)**: Used for smaller/short transcodes or explicit `live` preference to achieve earliest Chrome Download Manager visibility.
4. **Independent Producer-Consumer Buffered Transcode (`buffered-transcode`)**: Used when `ENABLE_HYBRID_PROCESSING=true` and `ENABLE_INDEPENDENT_BUFFERING=true` for large transcodes (`> BUFFERED_TRANSCODE_THRESHOLD_MB`, default `200 MiB`) or `editing` mode, or when `deliveryPreference=finalized`.
   - **Producer**: Downloads video and audio at full parallel speed into bounded per-request temp files (`src_video.bin`, `src_audio.bin`), reporting `downloading_source` progress.
   - **Consumer**: Runs FFmpeg hardware encoding from local seekable files with `-movflags +faststart` and `-progress pipe:3`, reporting `converting` progress (`Optimizing (HW)`), then removes intermediate source files immediately, validates via `ffprobe`, and streams with exact `Content-Length`.

## Key Backend Services

- `server/src/services/media/processing-decision.service.js`: Route selection (`selectTranscodeExecutionRoute`), ETA estimation (`estimateCompletionTimes`), and host resource snapshot (`getSystemResourceSnapshot`).
- `server/src/services/strategies/buffered-transcode.strategy.js`: Producer-consumer buffered transcoding strategy.
- `POST /api/video/estimate`: Pre-download route and ETA estimation endpoint.
