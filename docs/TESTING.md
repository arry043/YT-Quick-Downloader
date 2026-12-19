# Testing & Media Validation

## Automated Test Suite
Run all backend, streaming, media validation, and extension service-worker tests:

```bash
cd server
npm test
```

Test files:
- `server/test/server.test.js`: Sanitization, format parsing, error handler, CORS, API key auth, and route validation.
- `server/test/streaming.test.js`: Synthetic FFmpeg fixture generation, SSRF protection, Strategy A (`direct-stream`), Strategy B (`mux-stream` fMP4), Strategy C (`audio-stream` MP3), early first-byte verification against throttled upstream, `ffprobe` & `ffmpeg -f null -` decode validation, single-use ticket auth, pre-registration cancel tombstones, `SIGTERM` -> `SIGKILL` escalation, duplicate request prevention, concurrency limits, and orphan temp directory cleanup.
- `server/test/extension.test.js`: `vm`-sandboxed tests for `service-worker.js` and `storage.js` covering optimistic Preparing, ticket auth (no `apiKey` in URL/history), `onCreated` vs callback ordering, pre-ID cancellation, batched progress sampling with unknown `totalBytes`, native `USER_CANCELED` handling, legacy history migration, and `MAX_HISTORY` eviction preserving active downloads.

## Syntax Validation
```bash
find extension server/src server/test -name '*.js' -print0 | xargs -0 -n1 node --check
```
