# Download Benchmarks (Controlled Local Fixtures)

Run with:
```bash
cd server
npm run benchmark:downloads
```

## Measured Results (50 MiB Payload, 2.0 MB/s Per-Connection Throttle, 20 ms Latency)

| Mode | Connections | Average MB/s | Duration | First Byte | Peak RSS | CPU |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Standard (Single Stream) | 1 | 1.95 MB/s | 25,626 ms | 71 ms | 158 MB | 4.9% |
| Parallel (2x) | 2 | 3.63 MB/s | 13,760 ms | 75 ms | 173 MB | 8.2% |
| Parallel (4x) | 4 | 6.68 MB/s | 7,480 ms | 68 ms | 186 MB | 10.7% |
| Parallel (6x) | 6 | 9.34 MB/s | 5,352 ms | 69 ms | 187 MB | 16.6% |
| Parallel (8x) | 8 | 11.59 MB/s | 4,314 ms | 67 ms | 204 MB | 16.9% |
| Adaptive (`auto`) | 2–8 (auto) | 3.63 MB/s | 13,759 ms | 60 ms | 204 MB | 6.6% |

## Unrestricted Local Fixture (50 MiB) & Media Pipelines

| Scenario | Connections | Average MB/s | Duration | First Byte | Peak RSS | CPU |
| :--- | :---: | :---: | :---: | :---: | :---: | :---: |
| Local Fast 50 MiB (Standard) | 1 | 683.19 MB/s | 73 ms | 10 ms | 255 MB | 100.0% |
| Local Fast 50 MiB (Adaptive) | auto | 635.65 MB/s | 79 ms | 6 ms | 246 MB | 100.0% |
| Live Mux (720p fMP4) | auto | 7.11 MB/s | 73 ms | 71 ms | 208 MB | 14.7% |
| Audio MP3 (192kbps) | auto | 4.11 MB/s | 56 ms | 28 ms | 211 MB | 35.3% |

*Note: Controlled local HTTP fixture benchmarks measure backend and streaming engine behaviour under simulated per-connection throttling; real YouTube CDN throughput depends on upstream edge capacity and network conditions.*
