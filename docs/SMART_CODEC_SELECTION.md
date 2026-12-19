# Smart Codec Selection Engine

`server/src/services/media/codec-selection.service.js` evaluates source representations, user compatibility mode (`auto`, `original`, `universal`, `apple`, `editing`), conversion quality (`efficient`, `balanced`, `high`, `maximum`), delivery mode (`auto`, `live`, `finalized`), and verified hardware capabilities:

1. **Source Selection First**: In `auto`, if the user did not lock an incompatible `formatId` and an equivalent compatible representation (e.g., H.264 + AAC) exists at the exact same resolution and FPS, it selects that source to avoid transcoding.
2. **Stream Copy & Lossless Remux**: Compatible H.264/HEVC + AAC sources are stream-copied (`-c:v copy -c:a copy`) via live streaming or finalized `+faststart` MP4.
3. **Audio-Only Conversion**: Compatible video with Opus/Vorbis audio copies video and transcodes only audio to AAC-LC.
4. **Hardware-Accelerated Transcoding**: When transcoding is required (e.g., VP9 4K in `apple` mode), uses verified `hevc_videotoolbox` (`-tag:v hvc1 -q:v 65`) or `h264_videotoolbox` with 2s keyframes (1s in `editing` mode) and finalized `+faststart` MP4.
