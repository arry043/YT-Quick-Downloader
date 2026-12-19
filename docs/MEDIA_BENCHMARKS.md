# Media Benchmarks & Seek Validation

Controlled 10s 1080p 30fps VP9 + AAC benchmark on Apple MacBook Air M4 (FFmpeg 9.1):

| Strategy | Source Size | Output Size | Duration | Speed | Seek @ 5s |
| :--- | :---: | :---: | :---: | :---: | :---: |
| Original (`fMP4 copy`) | 965 KB | 966 KB | 28 ms | 357.14x | OK |
| Remux (`+faststart copy`) | 965 KB | 971 KB | 28 ms | 357.14x | OK |
| Apple Optimized (`hevc_videotoolbox -q:v 65`, 2s KF) | 965 KB | 544 KB | 1,517 ms | 6.59x | OK |
| Universal (`h264_videotoolbox -q:v 65`, 2s KF) | 965 KB | 628 KB | 1,407 ms | 7.11x | OK |
| Editing Friendly (`h264_videotoolbox -q:v 75`, 1s KF) | 965 KB | 807 KB | 1,392 ms | 7.18x | OK |

Seek & integrity validation (`phase4-codec.test.js`) verified `ffprobe` streams, `maxGapSec <= 2.1s`, full `ffmpeg -f null -` decode, and random seeks at 10%, 50%, and 90% with zero decoder errors.
