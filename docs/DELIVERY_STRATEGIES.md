# Delivery Strategies

1. **Direct Live (`direct-stream.strategy.js`)**: Combined compatible source, zero FFmpeg, exact `Content-Length`, Range support.
2. **Live Mux / Live Transcode (`mux-stream.strategy.js`)**: Separate or incompatible streams processed concurrently into fragmented MP4 (or WebM in `original` mode). Commits headers on first valid FFmpeg byte for immediate Chrome visibility.
3. **Live MP3 (`audio-stream.strategy.js`)**: Concurrent audio acquisition + `libmp3lame` streaming.
4. **Finalized MP4 (`finalized-mp4.strategy.js`)**: Seekable `+faststart` MP4 for `editing` mode, explicit `deliveryMode=finalized`, or pre-header fallback (`ALLOW_FINALIZED_FALLBACK=true`).
