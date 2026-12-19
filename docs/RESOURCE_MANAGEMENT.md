# Resource Management & Cancellation Lifecycle

- **Idempotent Cancellation (`process-manager.service.js`)**: `cleanupRequest(entry)` is guarded by `entry._cleanupPromise` so simultaneous `res.on('close')`, `POST /api/video/download/:requestId/cancel`, and `finally` blocks execute cleanup exactly once.
- **Terminal Request Registry**: Completed, failed, and cancelled `requestId`s are retained in a bounded in-memory `terminalRequests` map (max 500 entries, 5-minute TTL, no URLs or permanent history) so late `/cancel` calls return explicit outcomes (`cancelled`, `already_cancelled`, `already_completed`, `already_failed`, `cancellation_pending`, `not_found`, or `unauthorized`).
- **Large-File (> 4 GiB) Safety**: `buildSegmentPlan()` and `parseByteLimit()` use IEEE 754 safe integer arithmetic without 32-bit bitwise truncation, supporting `MAX_DOWNLOAD_FILESIZE=20G`.
