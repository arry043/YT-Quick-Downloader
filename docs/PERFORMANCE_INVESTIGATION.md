# Phase 6A Performance Investigation

## Controlled Same-Input Benchmark

Tested on Apple MacBook Air M4 (macOS, FFmpeg 9.1, Apple VideoToolbox) using an identical 6-second 1080p 25fps VP9 + AAC synthetic fixture:

| Mode | Wall Time | Speed Multiplier | Output Size | Exit Code |
| :--- | :--- | :--- | :--- | :--- |
| A: Local File → File (`hevc_videotoolbox -q:v 65`) | 853 ms | 7.03x | 311 KB | 0 |
| B: Local File → File (`-hwaccel videotoolbox` + `hevc_videotoolbox`) | 844 ms | 7.11x | 311 KB | 0 |
| C: `pipe:3` + `pipe:4` → fMP4 `pipe:1` (`hevc_videotoolbox -q:v 65`) | 854 ms | 7.03x | 312 KB | 0 |
| D: `pipe:3` + `pipe:4` → fMP4 `pipe:1` (stream copy) | 34 ms | 176.47x | 512 KB | 0 |

## Root-Cause Findings

1. **Pipe-based FFmpeg is NOT inherently slower than file-to-file encoding** (`7.03x` vs `7.03x` when input is immediately available).
2. **Why `0.32x` / `200–850 KB/s` occurs in live `pipe:3` + `pipe:4` mode**:
   - Live transcoding couples FFmpeg's VideoToolbox encoder directly to upstream network segment arrivals and the 32 MiB `OrderedByteStream` buffer cap.
   - Any slow or throttled upstream video segment starves FFmpeg, and Chrome's observed download speed drops to the instantaneous encode/starvation rate.
   - Additionally, `-hwaccel videotoolbox` should not be forced for VP9/AV1 inputs when VideoToolbox hardware decode is unavailable for that codec; software decode + `hevc_videotoolbox` hardware encode avoids unnecessary init failures.
3. **Solution**: Decouple high-speed parallel source download from FFmpeg transcoding via `buffered-transcode.strategy.js` for large transcodes (`> 200 MiB` by default), while preserving live streaming for stream-copy, remux, and small live transcodes.
