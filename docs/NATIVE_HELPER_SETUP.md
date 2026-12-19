# Native Desktop Accelerator Setup (`YT Quick Download Engine`)

`native-helper/ytqd-engine.js` is an optional Chrome Native Messaging host for users who want local FFmpeg capability detection, benchmarking, and hardware-accelerated transcoding without running the full Node.js backend.

## Files

- `native-helper/ytqd-engine.js` — Node.js Native Messaging host using Chrome's 4-byte little-endian length-prefixed JSON protocol over `stdin`/`stdout`.
- `native-helper/com.ytqd.engine.json` — Chrome Native Messaging host manifest template.
- `native-helper/install-macos.sh` — macOS installer script.

## Security Model

- `spawn(..., { shell: false })` with fixed argument arrays; arbitrary shell commands are rejected.
- `resolveSafePath()` restricts all input/output paths to `YTQD_ENGINE_WORK_DIR` (default: `<os.tmpdir()>/ytqd-engine`), rejecting `..` traversal.
- `allowed_origins` in `com.ytqd.engine.json` restricts access to the installed Chrome Extension ID.
- Multi-gigabyte media is never serialized through Native Messaging JSON/Base64; only control messages and metadata cross stdio.

## Installation (macOS)

```bash
cd native-helper
./install-macos.sh <YOUR_CHROME_EXTENSION_ID>
```

Windows and Linux Native Messaging manifest registration follow the same JSON schema (`com.ytqd.engine.json`) placed in the platform's Chrome `NativeMessagingHosts` location; those platform installers are not yet automated.
