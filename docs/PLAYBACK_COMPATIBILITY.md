# Playback Compatibility Modes

- **Smart Auto (`auto`, default)**: Prefers compatible existing representations; converts incompatible codecs only when required; preserves resolution and FPS.
- **Original Quality (`original`)**: Preserves original codecs (`VP9`, `AV1`, `Opus`) using stream copy (`MP4` or `WebM`) at maximum speed; warns when VLC is recommended.
- **Universal (`universal`)**: Targets H.264 + AAC-LC in MP4.
- **Apple Optimized (`apple`)**: Targets HEVC (`hvc1`) or H.264 (`avc1`) + AAC-LC in finalized `+faststart` MP4 with 2s keyframes for QuickTime Player and Finder previews.
- **Editing Friendly (`editing`)**: Targets H.264 + AAC-LC in finalized `+faststart` MP4 with 1s keyframes for timeline scrubbing.
