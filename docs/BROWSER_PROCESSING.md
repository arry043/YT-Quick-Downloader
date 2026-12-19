# Browser WebCodecs Capability Probe

`extension/utils/webcodecs-probe.js` provides a lightweight capability probe (`YTQDWebCodecsProbe.probeCodecSupport()`) using `VideoDecoder.isConfigSupported()` and `VideoEncoder.isConfigSupported()` with `hardwareAcceleration: 'prefer-hardware'`.

## Design Constraints

- **No Full-File RAM Buffering**: The probe only inspects browser codec support metadata and never loads video files or large `Blob` objects into extension memory.
- **Controlled by Flag**: `ENABLE_BROWSER_WEBCODECS=false` by default; server-side VideoToolbox on localhost remains the primary hardware accelerator on macOS.
- **Graceful Degradation**: In environments without `VideoDecoder`/`VideoEncoder` (or service workers where WebCodecs is unavailable), the probe returns `{ supported: false }` cleanly.
