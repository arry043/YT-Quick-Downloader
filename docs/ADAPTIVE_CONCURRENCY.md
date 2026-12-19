# Adaptive Concurrency Engine

`AdaptiveConcurrencyController` in `server/src/services/adaptive-concurrency.service.js` adjusts per-download parallel connections dynamically:

- **Modes**:
  - `standard`: Fixed `1` connection (single-stream baseline).
  - `auto` (default): Starts at `INITIAL_PARALLEL_CONNECTIONS=2`, probes upward when throughput improves by >= 10% and buffer utilization < 65%, and scales down on sustained buffer accumulation (> 75%), errors, or HTTP 429.
  - `performance`: Starts more proactively (`min(4, MAX_PARALLEL_CONNECTIONS)`) and scales up to `MAX_PARALLEL_CONNECTIONS=8` in steps of 2 while healthy.
- **Audio Fairness**: Audio streams are capped at `min(2, MAX_PARALLEL_CONNECTIONS)` so audio never starves video or exhausts global connection permits.
- **Global Limits**: `MAX_GLOBAL_MEDIA_CONNECTIONS=12` and `MAX_GLOBAL_MEDIA_BUFFER_MB=96` are shared fairly across all concurrent downloads.
