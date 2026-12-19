# Hardware Acceleration & Encoding Profiles

- `hardware-acceleration.service.js` lists FFmpeg encoders and runs a 0.2s `lavfi` smoke test per encoder before caching capabilities (`GET /api/video/capabilities`).
- On Apple Silicon (M4), `hevc_videotoolbox` and `h264_videotoolbox` are verified and used when `HARDWARE_ACCELERATION=auto|enabled`.
- On Linux/Docker servers without GPU acceleration, `selectEncoder()` falls back cleanly to `libx264`/`libx265` when `ALLOW_SOFTWARE_TRANSCODING=true`.
- `encoding-profile.service.js` uses VideoToolbox `-q:v` quality scaling (`50` efficient, `65` balanced, `75` high, `85` maximum) instead of fixed bitrate inflation, plus `-spatial_aq 1` and `main10`/`p010le` when preserving 10-bit/HDR.
