# Streaming Architecture

## Previous Architecture (Download-First)
Previously, `server/src/services/download.service.js` spawned `yt-dlp` to download the entire video/audio to a temporary directory, waited for `yt-dlp` and `ffmpeg` to finish merging/converting, and only then sent HTTP response headers and streamed the temp file. During that entire preparation window, Chrome's Download Manager showed nothing.

## New Strategy-Based Streaming Architecture
`download.service.js` now delegates format resolution to `format-resolver.service.js` and selects one of four strategies:

1. **Strategy A — Direct Media Streaming (`direct-stream.strategy.js`)**:
   - Used when the selected format already contains both video and audio (`vcodec !== 'none' && acodec !== 'none'`) over `http`/`https`.
   - Fetches the upstream stream directly via `stream.service.js` (`fetchUpstreamSafe` with SSRF & redirect validation), commits headers immediately (`Content-Type`, RFC 5987 `Content-Disposition`, `Cache-Control: no-store`, `X-Accel-Buffering: no`, exact `Content-Length` only when verified, `Accept-Ranges` / `206` when requested), and pipes bytes progressively with backpressure and runtime byte-limit enforcement.
2. **Strategy B — Real-Time Video & Audio Muxing (`mux-stream.strategy.js`)**:
   - Used when the selected video format is video-only (`acodec === 'none'`).
   - Pairs it with the best compatible audio format (preferring `mp4a`/`m4a` for zero-transcode stream copying), fetches both streams concurrently, and pipes them into FFmpeg via independent file descriptors (`-i pipe:3 -i pipe:4`).
   - FFmpeg outputs fragmented MP4 (`-movflags +frag_keyframe+empty_moov+default_base_moof -f mp4 pipe:1`).
   - Response headers are committed as soon as FFmpeg emits its first valid media byte. `Content-Length` is omitted because fragmented MP4 output size is unknown ahead of time.
3. **Strategy C — Real-Time MP3 Audio Streaming (`audio-stream.strategy.js`)**:
   - Used for `type === 'audio'`.
   - Fetches the selected audio stream concurrently and pipes it into FFmpeg (`libmp3lame` at the requested bitrate `128k`/`192k`/`256k`/`320k`, `-f mp3 pipe:1`), committing `audio/mpeg` headers on the first valid MP3 frame.
4. **Strategy D — Controlled Compatibility Fallback (`temporary-file.strategy.js`)**:
   - Used only when the format protocol requires seekable/manifest handling (`m3u8`/DASH) or when a streaming strategy fails *before* response headers are committed.
   - Uses a unique per-request `ytqd-*` temp directory, enforces `MAX_DOWNLOAD_FILESIZE`, and guarantees cleanup on completion, cancellation, timeout, or error.

## Security & Resource Guardrails
- **Ticket Authentication (`ticket.service.js`)**: `POST /api/video/download-ticket` issues cryptographically random, single-use, short-lived tickets passed via `X-Download-Ticket` header. Permanent `API_KEY` values are never accepted in query parameters.
- **SSRF Protection (`stream.service.js`)**: `validateUpstreamUrl` and `fetchUpstreamSafe` block loopback, link-local, and RFC 1918 private IP destinations across initial URLs and redirects.
- **Process Lifecycle (`process-manager.service.js`)**: Spawns processes in detached POSIX process groups (`shell: false`), tracks actual `exit`/`close` events, and escalates `SIGTERM` -> bounded grace -> `SIGKILL` across the process group.
