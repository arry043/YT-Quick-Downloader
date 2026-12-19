# Adaptive High-Speed Download Engine Architecture

## Bottleneck Identified
Baseline instrumentation and controlled benchmarks showed that Node.js + FFmpeg local processing is not the bottleneck (`626–767 MB/s` local delivery; `14 MB/s` live fMP4 muxing). The throughput ceiling on real-world streams (~`1.5–1.95 MB/s`) is **single-connection upstream delivery**.

## Parallel Acquisition Pipeline
1. **Range Capability Probe (`range-probe.service.js`)**: Sends `Range: bytes=0-0` with `Accept-Encoding: identity` to verify HTTP `206 Partial Content`, valid `Content-Range`, total resource length, and `ETag`/`Last-Modified` validators. Reuses byte `0` from the probe so it is never downloaded twice.
2. **Segment Scheduler (`parallel-download.service.js`)**: Splits eligible resources (> 1 MiB) into half-open segments (`INITIAL_SEGMENT_SIZE_KB=2048`), prioritizes the head-of-line segment, retries only missing bytes on transient failures (`MAX_SEGMENT_RETRIES=3`), and honors `Retry-After` on HTTP 429.
3. **Bounded Ordered Reassembly (`ordered-buffer.service.js`)**: `OrderedByteStream` reassembles out-of-order segments into an exact sequential `Readable` stream (`highWaterMark: 256 KiB`), enforces `MAX_ORDERED_BUFFER_MB=32` and `MAX_GLOBAL_MEDIA_BUFFER_MB=96`, and propagates downstream backpressure.
4. **Adaptive Concurrency (`adaptive-concurrency.service.js`)**: Enforces `MAX_GLOBAL_MEDIA_CONNECTIONS=12` across all downloads and dynamically scales per-download connections between `1` and `MAX_PARALLEL_CONNECTIONS=8` based on rolling throughput windows, buffer occupancy, and error/429 signals.
5. **FFmpeg & Node.js Optimizations**: Stream-copies compatible codecs (`-c:v copy -c:a copy`), uses `-flush_packets 1`, removes artificial pacing, and uses `256 KiB` `highWaterMark` on Node streams.
