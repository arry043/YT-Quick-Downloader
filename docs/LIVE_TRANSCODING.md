# Live Hardware Transcoding (Phase 5)

## Problem Solved
Phase 4 routed compatibility transcodes (e.g. 4K VP9 -> Apple HEVC) to `finalized-mp4`, forcing Chrome to wait for the entire transcode before receiving any bytes. Phase 5 enables **Live Hardware Transcoding** (`ENABLE_LIVE_TRANSCODING=true`, `PREFER_LIVE_STREAMING=true`) via `mux-stream.strategy.js`.

## Pipeline
- **Input**: Concurrent adaptive parallel HTTP Range acquisition (`pipe:3` video, `pipe:4` audio).
- **Encoding**: Authoritative `processingPlan` from `codec-selection.service.js` + `encoding-profile.service.js` (e.g., `-c:v hevc_videotoolbox -q:v 65 -tag:v hvc1 -spatial_aq 1 -force_key_frames "expr:gte(t,n_forced*2)" -c:a copy`).
- **Container**: Streaming fragmented MP4 (`-movflags +frag_keyframe+empty_moov+default_base_moof -flush_packets 1 -f mp4 pipe:1`).
- **Progress**: Machine-readable `-progress pipe:5 -nostats` streamed to `GET /api/video/download/:requestId/progress` so the extension shows simultaneous conversion %/speed and native Chrome `bytesReceived`/speed.
- **False-Success Guard**: Response completion awaits both `pipeReadableToResponse` and FFmpeg `close` (`code === 0`); non-zero exits destroy the response rather than delivering truncated media.
