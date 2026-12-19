# Download Lifecycle

1. **User Action**: User selects a format in the YouTube modal (`extension/content/injector.js`).
2. **Optimistic Preparing State**: `injector.js` generates `clientId` and `attemptId`, immediately displays the floating widget in `preparing` state, and sends `MSG.START_DOWNLOAD` to `extension/background/service-worker.js`.
3. **History & Ticket**: `service-worker.js` immediately inserts a `preparing` record into `chrome.storage.local` (`downloadHistory`, serialized write queue), broadcasts `HISTORY_UPDATED`, and requests a single-purpose ticket + `requestId` + `cancelToken` via `POST /api/video/download-ticket`.
4. **Native Initiation**: `service-worker.js` calls `chrome.downloads.download()` **once** with `X-Download-Ticket` and `X-Request-Id` headers (no `apiKey` in URL, no 60-second duplicate helper-tab fallback).
5. **Idempotent Binding**: Whether `chrome.downloads.onCreated` fires before or after the `chrome.downloads.download()` callback, `bindChromeDownload()` binds `chromeDownloadId` idempotently and transitions the record to `downloading`.
6. **Live Progress Sampling**: While the popup or floating widget is visible, `GET_ACTIVE_DOWNLOADS` runs a single batched `chrome.downloads.search({})`, computes EMA-smoothed download speed (`alpha = 0.35`), and computes percentage/ETA only when `totalBytes > 0`.
7. **Cancellation**:
   - **Pre-ID (Preparing)** or **In-Flight**: Cancelling from the popup, floating widget, or `chrome://downloads` cancels the Chrome download (if bound) and calls `POST /api/video/download/:requestId/cancel` to abort upstream fetches and terminate `yt-dlp`/`ffmpeg` process groups.
8. **Completion & Retry**: On `complete`, history updates to `completed` with Open File and Show in Folder actions. Retries generate a fresh `attemptId` while updating the attempt cleanly without creating duplicate jobs.
