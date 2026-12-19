/**
 * YT Quick Download — Button & Modal Injector
 * Injects download button into YouTube action bar and manages the quality selector modal.
 */

/* global window, document, YTQD_CONSTANTS, YTQD_Messaging */

const YTQD_Injector = (() => {
    let _currentVideoId = null;
    let _currentVideoTitle = null;
    let _currentVideoThumbnail = null;
    let _observer = null;
    let _modalVisible = false;
    const _formatById = new Map();
    let _globalFormatHandlerBound = false;
    const _activeDownloads = new Map();
    let _downloadWidget = null;
    let _downloadWidgetExpanded = false;
    let _progressPollTimer = null;
    let _progressPollInFlight = false;
    let _injectRetryTimer = null;
    let _injectRetryCount = 0;
    const MAX_INJECT_RETRIES = 15;
    let _settings = {
        preferredQuality: "1080p",
        preferredFormat: "mp4",
        showToastNotifications: true,
        autoSelectBestQuality: false,
    };
    const PROGRESS_POLL_FAST_MS = 750;
    const PROGRESS_POLL_IDLE_MS = 4000;

    // ── Helpers ──

    async function refreshSettings() {
        try {
            const resp = await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.GET_SETTINGS,
                {},
            );
            if (resp && resp.settings) {
                _settings = { ..._settings, ...resp.settings };
            }
        } catch {
            // Keep existing defaults if background is unavailable
        }
    }

    function qs(selectors) {
        for (const sel of selectors.split(",")) {
            const el = document.querySelector(sel.trim());
            if (el) return el;
        }
        return null;
    }

    function formatFileSize(bytes) {
        if (!bytes || bytes === 0) return "Unknown";
        const units = ["B", "KB", "MB", "GB"];
        let i = 0;
        let size = bytes;
        while (size >= 1024 && i < units.length - 1) {
            size /= 1024;
            i++;
        }
        return `${size.toFixed(1)} ${units[i]}`;
    }

    function formatSpeed(bytesPerSec) {
        if (!bytesPerSec || bytesPerSec <= 0) return "—";
        return `${formatFileSize(bytesPerSec)}/s`;
    }

    function formatEta(seconds) {
        if (!Number.isFinite(seconds) || seconds <= 0) return "—";
        const sec = Math.max(0, Math.round(seconds));
        if (sec < 60) return `${sec}s`;
        const min = Math.floor(sec / 60);
        const remSec = sec % 60;
        if (min < 60) return `${min}m ${remSec}s`;
        const hr = Math.floor(min / 60);
        const remMin = min % 60;
        return `${hr}h ${remMin}m`;
    }

    function toNumber(value, fallback = 0) {
        const num = Number(value);
        return Number.isFinite(num) ? num : fallback;
    }

    // ── Button Creation ──

    function createButton() {
        if (document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID)) return null;

        const btn = document.createElement("button");
        btn.id = YTQD_CONSTANTS.DOM.BUTTON_ID;
        btn.className = "ytqd-btn";
        btn.setAttribute(YTQD_CONSTANTS.DOM.INJECTED_ATTR, "true");
        btn.innerHTML = `
      <span class="ytqd-btn-icon">
        <svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
          <path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/>
        </svg>
      </span>
      <span class="ytqd-btn-text">YT Download</span>
      <span class="ytqd-btn-spinner" style="display:none">
        <svg viewBox="0 0 24 24" width="16" height="16" class="ytqd-spin">
          <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-width="3" fill="none" stroke-dasharray="31 31" stroke-linecap="round"/>
        </svg>
      </span>
    `;
        btn.addEventListener("click", handleButtonClick);
        return btn;
    }

    // ── Button Injection ──

    function injectButton() {
        if (!_currentVideoId) return;
        if (document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID)) return;

        const btn = createButton();
        if (!btn) return;

        // 1. Try to target #top-level-buttons-computed directly to place it beautifully inline
        const topLevelButtons = document.querySelector(
            "#top-level-buttons-computed",
        );
        if (topLevelButtons) {
            const likeBtnContainer = topLevelButtons.querySelector(
                "ytd-segmented-like-dislike-button-view-model, ytd-segmented-like-dislike-button-renderer, yt-segmented-like-dislike-button-renderer, ytd-toggle-button-renderer, segmented-like-dislike-button-view-model, segmented-like-dislike-button-renderer",
            );
            if (likeBtnContainer) {
                topLevelButtons.insertBefore(btn, likeBtnContainer);
                console.log(
                    "[YTQD Injector] Button injected before likeBtnContainer in top-level-buttons",
                );
                return;
            } else {
                topLevelButtons.insertBefore(btn, topLevelButtons.firstChild);
                console.log(
                    "[YTQD Injector] Button injected as first child of top-level-buttons",
                );
                return;
            }
        }

        // 2. Fallback to older/alternative action containers
        const actionsContainer =
            qs(YTQD_CONSTANTS.SELECTORS.ACTIONS_CONTAINER) ||
            qs(YTQD_CONSTANTS.SELECTORS.ACTIONS_FALLBACK_1) ||
            qs(YTQD_CONSTANTS.SELECTORS.ACTIONS_FALLBACK_2);

        if (!actionsContainer) {
            if (_injectRetryCount < MAX_INJECT_RETRIES) {
                _injectRetryCount += 1;
                _injectRetryTimer = setTimeout(injectButton, 1000);
            }
            return;
        }
        _injectRetryCount = 0;

        const likeBtn = qs(YTQD_CONSTANTS.SELECTORS.LIKE_BUTTON);
        if (likeBtn && actionsContainer.contains(likeBtn)) {
            // Find top-most parent of likeBtn that is a child of actionsContainer to prevent internal nesting
            let target = likeBtn;
            while (
                target.parentElement &&
                target.parentElement !== actionsContainer
            ) {
                target = target.parentElement;
            }
            actionsContainer.insertBefore(btn, target);
            console.log(
                "[YTQD Injector] Button injected before likeBtn wrapper inside actionsContainer",
            );
        } else {
            actionsContainer.insertBefore(btn, actionsContainer.firstChild);
            console.log(
                "[YTQD Injector] Button injected as first child of actionsContainer",
            );
        }
    }

    // ── Cleanup ──

    function removeButton() {
        const btn = document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID);
        if (btn) btn.remove();
    }

    function removeModal() {
        const modal = document.getElementById(YTQD_CONSTANTS.DOM.MODAL_ID);
        if (modal) modal.remove();
        _modalVisible = false;
    }

    // ── Button Click Handler ──

    async function handleButtonClick(e) {
        e.preventDefault();
        e.stopPropagation();

        if (_modalVisible) {
            closeModal();
            return;
        }
        if (!_currentVideoId) return;

        const btn = document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID);
        setButtonLoading(btn, true);

        try {
            await refreshSettings();
            const response = await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.FETCH_FORMATS,
                { videoId: _currentVideoId },
            );
            if (response && response.formats) {
                showModal(response);
            } else {
                showModal({ error: "No formats available for this video." });
            }
        } catch (err) {
            let errMsg = err.message || "Failed to fetch video formats.";
            if (errMsg.includes("context invalidated")) {
                errMsg =
                    "Extension was updated. Please reload the page to continue.";
            }
            showModal({ error: errMsg });
        } finally {
            setButtonLoading(btn, false);
        }
    }

    function setButtonLoading(btn, loading) {
        if (!btn) return;
        const text = btn.querySelector(".ytqd-btn-text");
        const spinner = btn.querySelector(".ytqd-btn-spinner");
        if (loading) {
            btn.disabled = true;
            btn.classList.add("ytqd-loading");
            if (text) text.style.display = "none";
            if (spinner) spinner.style.display = "inline-flex";
        } else {
            btn.disabled = false;
            btn.classList.remove("ytqd-loading");
            if (text) text.style.display = "";
            if (spinner) spinner.style.display = "none";
        }
    }

    // ── Modal ──

    function showModal(data) {
        removeModal(); // Remove any existing modal
        _formatById.clear();
        // Store the video title and thumbnail for download history
        if (data.title) _currentVideoTitle = data.title;
        if (data.thumbnail) _currentVideoThumbnail = data.thumbnail;

        const overlay = document.createElement("div");
        overlay.id = YTQD_CONSTANTS.DOM.MODAL_ID;
        overlay.className = "ytqd-modal-overlay";
        overlay.addEventListener("click", (e) => {
            if (e.target === overlay) closeModal();
        });

        const modal = document.createElement("div");
        modal.className = "ytqd-modal";

        // Header
        const header = document.createElement("div");
        header.className = "ytqd-modal-header";
        header.innerHTML = `
      <div class="ytqd-modal-title">
        <svg viewBox="0 0 24 24" width="22" height="22" fill="currentColor"><path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/></svg>
        <span>Download Videos/Audios by YT quick Downloader</span>
      </div>
      <button class="ytqd-modal-close" title="Close">&times;</button>
    `;
        header
            .querySelector(".ytqd-modal-close")
            .addEventListener("click", closeModal);
        modal.appendChild(header);

        // Two-column body: preview on left, download options on right
        const body = document.createElement("div");
        body.className = "ytqd-modal-body";

        const preview = document.createElement("aside");
        preview.className = "ytqd-preview";
        const previewThumb = data.thumbnail
            ? `<img class="ytqd-preview-thumb" src="${escapeHtml(data.thumbnail)}" alt="${escapeHtml(data.title || "Video thumbnail")}">`
            : `<div class="ytqd-preview-thumb-placeholder"><span>No Thumbnail</span></div>`;
        preview.innerHTML = `
      <div class="ytqd-preview-thumb-wrap">${previewThumb}</div>
      <div class="ytqd-preview-meta">
        <p class="ytqd-video-title">${escapeHtml(data.title || "Unknown video")}</p>
        ${data.duration ? `<span class="ytqd-video-duration">${escapeHtml(data.duration)}</span>` : ""}
      </div>
    `;
        body.appendChild(preview);

        // Content
        const content = document.createElement("div");
        content.className = "ytqd-modal-content ytqd-modal-content-right";

        if (data.error) {
            content.innerHTML = `<div class="ytqd-error"><svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor"><path d="M12 2C6.48 2 2 6.48 2 12s4.48 10 10 10 10-4.48 10-10S17.52 2 12 2zm1 15h-2v-2h2v2zm0-4h-2V7h2v6z"/></svg><span>${escapeHtml(data.error)}</span></div>`;
        } else if (data.formats) {
            data.formats.forEach((f) => _formatById.set(String(f.formatId), f));
            const videoFormats = data.formats.filter((f) => f.type === "video");
            const audioFormats = data.formats.filter((f) => f.type === "audio");

            if (videoFormats.length > 0) {
                content.innerHTML +=
                    '<h3 class="ytqd-section-title">Video + Audio</h3>';
                const list = document.createElement("div");
                list.className = "ytqd-format-list";
                videoFormats.forEach((f) =>
                    list.appendChild(createFormatItem(f)),
                );
                content.appendChild(list);
            }

            if (audioFormats.length > 0) {
                content.innerHTML +=
                    '<h3 class="ytqd-section-title">Audio Only</h3>';
                const list = document.createElement("div");
                list.className = "ytqd-format-list";
                audioFormats.forEach((f) =>
                    list.appendChild(createFormatItem(f)),
                );
                content.appendChild(list);
            }

            if (videoFormats.length === 0 && audioFormats.length === 0) {
                content.innerHTML =
                    '<div class="ytqd-error"><span>No downloadable formats found.</span></div>';
            }
        }

        body.appendChild(content);
        modal.appendChild(body);
        overlay.appendChild(modal);
        document.body.appendChild(overlay);

        // Highlight preferred quality/format
        const preferredItem = findPreferredFormatElement(overlay, data.formats || []);
        if (preferredItem) {
            preferredItem.classList.add("ytqd-preferred");
        }

        // Trigger animation
        requestAnimationFrame(() => {
            overlay.classList.add("ytqd-modal-visible");
        });

        _modalVisible = true;
        bindGlobalFormatHandlerOnce();

        if (_settings.autoSelectBestQuality && data.formats && data.formats.length > 0) {
            const targetItem = preferredItem || overlay.querySelector(".ytqd-format-item");
            const targetFormatId = targetItem?.getAttribute("data-format-id");
            const targetFormat = targetFormatId ? _formatById.get(String(targetFormatId)) : null;
            if (targetItem && targetFormat) {
                handleFormatSelect(targetFormat, targetItem);
            }
        }

        // Lazy load the exact resolved filesizes for formats that need them
        if (data.formats) {
            data.formats.forEach((f) => {
                if (!f.filesize && !f.filesizeApprox) {
                    fetchExactSizeAsync(f.formatId);
                }
            });
        }
    }

    function findPreferredFormatElement(root, formats) {
        if (!root || !Array.isArray(formats) || formats.length === 0) return null;
        const prefQ = (_settings.preferredQuality || "").toLowerCase();
        const prefFmt = (_settings.preferredFormat || "").toLowerCase();

        const normalizedPrefQ = prefQ === "2160p" ? "4k (2160p)" : prefQ;
        let match = formats.find(
            (f) =>
                String(f.quality || "").toLowerCase() === normalizedPrefQ &&
                (!prefFmt || String(f.ext || "").toLowerCase() === prefFmt),
        );
        if (!match && normalizedPrefQ) {
            match = formats.find(
                (f) => String(f.quality || "").toLowerCase() === normalizedPrefQ,
            );
        }
        if (!match) return null;
        return root.querySelector(`.ytqd-format-item[data-format-id="${CSS.escape(String(match.formatId))}"]`);
    }

    function bindGlobalFormatHandlerOnce() {
        if (_globalFormatHandlerBound) return;
        _globalFormatHandlerBound = true;

        const selectFromEvent = (e) => {
            if (!_modalVisible) return;
            const row =
                e.target && e.target.closest
                    ? e.target.closest(".ytqd-format-item")
                    : null;
            if (!row) return;

            const formatId = row.getAttribute("data-format-id");
            const format = _formatById.get(String(formatId));
            if (!format) return;

            e.preventDefault();
            e.stopPropagation();
            handleFormatSelect(format, row);
        };

        document.addEventListener("click", selectFromEvent, true);
        document.addEventListener("keydown", (e) => {
            if (e.key === "Enter" || e.key === " ") {
                selectFromEvent(e);
            }
        }, true);
    }

    function createFormatItem(format) {
        const item = document.createElement("div");
        item.className = "ytqd-format-item";
        item.setAttribute("data-format-id", format.formatId);
        item.setAttribute("data-format-type", format.type || "video");
        item.setAttribute("title", `Download in ${format.quality}`);
        item.setAttribute("role", "button");
        item.setAttribute("tabindex", "0");
        item.setAttribute("aria-disabled", "false");

        const hasSize = format.filesize || format.filesizeApprox;
        let sizeHTML = "";

        if (hasSize) {
            const sizeVal = format.filesize || format.filesizeApprox;
            sizeHTML = format.filesize
                ? formatFileSize(sizeVal)
                : "Est. " + formatFileSize(sizeVal);
        } else {
            sizeHTML = `
        <span class="ytqd-size-loading-spinner">
          <svg viewBox="0 0 24 24" class="ytqd-spin" style="width: 12px; height: 12px; color: var(--ytqd-accent);">
            <circle cx="12" cy="12" r="10" stroke="currentColor" stroke-dasharray="31 31" stroke-linecap="round" fill="none" stroke-width="3"/>
          </svg>
          <span>Fetching...</span>
        </span>
      `;
        }

        const codecLabel = format.videoCodec && format.videoCodec !== "none"
            ? format.videoCodec.toUpperCase()
            : (format.ext?.toUpperCase() || "MP4");
        const fpsLabel = format.fps ? `${Math.round(format.fps)} FPS` : "";
        const hdrLabel = format.dynamicRange && format.dynamicRange !== "SDR" ? format.dynamicRange : "";
        const compatLabel = format.type === "video" && format.compatibility === "compatible"
            ? "COMPATIBLE"
            : format.type === "video" && format.compatibility === "conversion_recommended"
              ? "ORIGINAL"
              : "";

        item.innerHTML = `
      <div class="ytqd-format-info">
        <span class="ytqd-format-quality">${escapeHtml(format.quality)}</span>
        <span class="ytqd-format-ext">${escapeHtml(codecLabel)}</span>
        ${fpsLabel ? `<span class="ytqd-format-ext">${escapeHtml(fpsLabel)}</span>` : ""}
        ${hdrLabel ? `<span class="ytqd-format-ext">${escapeHtml(hdrLabel)}</span>` : ""}
        ${compatLabel ? `<span class="ytqd-format-size">${escapeHtml(compatLabel)}</span>` : ""}
      </div>
      <div class="ytqd-format-meta">
        <span class="ytqd-format-size" id="ytqd-size-${format.formatId}">${sizeHTML}</span>
        <div class="ytqd-format-icon-container" style="position: relative; width: 18px; height: 18px; display: flex; align-items: center; justify-content: center; color: var(--ytqd-text-secondary);">
          <svg class="ytqd-format-dl-icon" viewBox="0 0 24 24" width="18" height="18" fill="currentColor" style="transition: color var(--ytqd-transition);"><path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"/></svg>
          <svg class="ytqd-format-spinner-icon" viewBox="0 0 24 24" width="16" height="16" style="display: none; position: absolute;"><circle cx="12" cy="12" r="10" stroke="currentColor" stroke-dasharray="31 31" stroke-linecap="round" fill="none" stroke-width="3"/></svg>
        </div>
      </div>
    `;

        return item;
    }

    async function fetchExactSizeAsync(formatId) {
        try {
            const response = await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.FETCH_FILESIZE,
                { videoId: _currentVideoId, formatId: formatId },
            );

            const sizeEl = document.getElementById(`ytqd-size-${formatId}`);
            if (sizeEl) {
                if (response && response.filesize) {
                    sizeEl.innerHTML = formatFileSize(response.filesize);
                } else {
                    sizeEl.innerHTML = "Est. ~";
                }
            }
        } catch (err) {
            if (err.message && err.message.includes("context invalidated")) {
                return;
            }
            console.error(
                "[YTQD] Failed to asynchronously fetch exact format size:",
                formatId,
                err,
            );
            const sizeEl = document.getElementById(`ytqd-size-${formatId}`);
            if (sizeEl) {
                sizeEl.innerHTML = "Est. ~";
            }
        }
    }

    async function handleFormatSelect(format, itemEl) {
        if (
            !itemEl ||
            itemEl.getAttribute("aria-disabled") === "true" ||
            itemEl.classList.contains("ytqd-preparing")
        )
            return;

        // Physically disable button immediately to prevent double click and duplications
        itemEl.setAttribute("aria-disabled", "true");
        itemEl.classList.add("ytqd-preparing");

        const dlIcon = itemEl.querySelector(".ytqd-format-dl-icon");
        const spinner = itemEl.querySelector(".ytqd-format-spinner-icon");

        if (dlIcon) dlIcon.style.display = "none";
        if (spinner) spinner.style.display = "block";

        showToast("Preparing download... please wait", "info");

        const clientId = YTQD_CONSTANTS.generateClientId();
        const attemptId = YTQD_CONSTANTS.generateAttemptId();
        updateDownloadProgress({
            download: {
                clientId,
                attemptId,
                downloadId: clientId,
                chromeDownloadId: null,
                videoId: _currentVideoId,
                formatId: format.formatId,
                title: _currentVideoTitle || "video",
                thumbnail: _currentVideoThumbnail || "",
                quality: format.quality,
                type: format.type,
                format: format.ext,
                progress: null,
                bytesReceived: 0,
                totalBytes: 0,
                speedBps: 0,
                etaSeconds: null,
                state: "in_progress",
                status: YTQD_CONSTANTS.DOWNLOAD_STATUS.PREPARING,
                startTime: Date.now(),
            },
        });

        try {
            await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.START_DOWNLOAD,
                {
                    clientId,
                    attemptId,
                    videoId: _currentVideoId,
                    formatId: format.formatId,
                    quality: format.quality,
                    ext: format.ext,
                    title: _currentVideoTitle || "video",
                    thumbnail: _currentVideoThumbnail || "",
                    type: format.type,
                },
            );

            // Download initiated successfully
            itemEl.classList.remove("ytqd-preparing");
            itemEl.classList.add("ytqd-downloading-active");
            itemEl.setAttribute("aria-disabled", "false");
            itemEl.setAttribute(
                "title",
                "Downloading... (Check Chrome Downloads)",
            );

            if (spinner) spinner.style.display = "none";
            if (dlIcon) {
                dlIcon.style.display = "block";
                dlIcon.classList.add("ytqd-pulse-download");
            }

            showToast("Download started! Check Chrome downloads.", "success");
            updateDownloadProgress({ forceRefresh: true });
        } catch (err) {
            console.error("[YTQD] Download starting error:", err);
            // Re-enable on error
            itemEl.setAttribute("aria-disabled", "false");
            itemEl.classList.remove("ytqd-preparing");

            if (spinner) spinner.style.display = "none";
            if (dlIcon) {
                dlIcon.style.display = "block";
                dlIcon.classList.remove("ytqd-pulse-download");
            }

            let errMsg = err.message || "Download failed";
            if (errMsg.includes("context invalidated")) {
                errMsg = "Extension was updated. Please reload the page.";
            }
            showToast(errMsg, "error");
            updateDownloadProgress({ forceRefresh: true });
        }
    }

    function withTimeout(promise, ms, message) {
        return Promise.race([
            promise,
            new Promise((_, reject) =>
                setTimeout(() => reject(new Error(message)), ms),
            ),
        ]);
    }

    function closeModal() {
        const overlay = document.getElementById(YTQD_CONSTANTS.DOM.MODAL_ID);
        if (overlay) {
            overlay.classList.remove("ytqd-modal-visible");
            overlay.classList.add("ytqd-modal-hiding");
            setTimeout(() => {
                overlay.remove();
            }, 300);
        }
        _modalVisible = false;
    }

    // ── Toast Notifications ──

    function showToast(message, type = "info") {
        if (_settings.showToastNotifications === false && type !== "error") {
            return;
        }
        let container = document.getElementById(YTQD_CONSTANTS.DOM.TOAST_ID);
        if (!container) {
            container = document.createElement("div");
            container.id = YTQD_CONSTANTS.DOM.TOAST_ID;
            container.className = "ytqd-toast-container";
            document.body.appendChild(container);
        }

        const toast = document.createElement("div");
        toast.className = `ytqd-toast ytqd-toast-${type}`;
        toast.innerHTML = `<span>${escapeHtml(message)}</span><button class="ytqd-toast-close">&times;</button>`;
        toast
            .querySelector(".ytqd-toast-close")
            .addEventListener("click", () => toast.remove());
        container.appendChild(toast);

        requestAnimationFrame(() => toast.classList.add("ytqd-toast-visible"));
        setTimeout(() => {
            toast.classList.remove("ytqd-toast-visible");
            setTimeout(() => toast.remove(), 300);
        }, 4000);
    }

    // ── Floating Download Progress Widget ──

    function initDownloadProgress() {
        refreshSettings();
        ensureDownloadWidget();
        refreshActiveDownloads().finally(() => {
            if (
                typeof chrome !== "undefined" &&
                chrome.runtime &&
                chrome.runtime.id
            ) {
                scheduleProgressPoll(PROGRESS_POLL_FAST_MS);
            }
        });
    }

    function ensureDownloadWidget() {
        let root = document.getElementById("ytqd-download-widget");
        if (_downloadWidget && root) return _downloadWidget;

        // Clear reference if DOM element is missing to force recreation
        if (!root) {
            _downloadWidget = null;
        } else {
            // Root exists but _downloadWidget reference was somehow lost
            _downloadWidget = {
                root,
                fab: root.querySelector(".ytqd-download-fab"),
                ringProgress: root.querySelector(
                    ".ytqd-download-ring-progress",
                ),
                ringCircumference: 2 * Math.PI * 20,
                count: root.querySelector(".ytqd-download-count"),
                panel: root.querySelector(".ytqd-download-panel"),
                subtitle: root.querySelector(".ytqd-download-panel-subtitle"),
                list: root.querySelector(".ytqd-download-list"),
            };
            return _downloadWidget;
        }

        const newRoot = document.createElement("div");
        newRoot.id = "ytqd-download-widget";
        newRoot.className = "ytqd-download-widget ytqd-hidden";
        newRoot.innerHTML = `
      <button class="ytqd-download-fab" type="button" aria-label="Active downloads">
        <span class="ytqd-download-ring-wrap">
          <svg class="ytqd-download-ring" viewBox="0 0 52 52" aria-hidden="true">
            <circle class="ytqd-download-ring-track" cx="26" cy="26" r="20"></circle>
            <circle class="ytqd-download-ring-progress" cx="26" cy="26" r="20"></circle>
          </svg>
          <svg class="ytqd-download-fab-icon" viewBox="0 0 24 24" width="20" height="20" fill="currentColor" aria-hidden="true">
            <path d="M12 16l-5-5h3V4h4v7h3l-5 5zm-7 2h14v2H5v-2z"></path>
          </svg>
        </span>
        <span class="ytqd-download-count">0</span>
      </button>
      <div class="ytqd-download-panel" aria-live="polite">
        <div class="ytqd-download-panel-header">
          <div class="ytqd-download-panel-headline">
            <p class="ytqd-download-panel-title">Background Downloads</p>
            <p class="ytqd-download-panel-subtitle">Waiting for data...</p>
          </div>
          <button class="ytqd-download-panel-hide" type="button" title="Hide details">-</button>
        </div>
        <div class="ytqd-download-list"></div>
      </div>
    `;

        document.body.appendChild(newRoot);

        const fab = newRoot.querySelector(".ytqd-download-fab");
        const hideBtn = newRoot.querySelector(".ytqd-download-panel-hide");
        const ringProgress = newRoot.querySelector(
            ".ytqd-download-ring-progress",
        );
        const ringRadius = 20;
        const ringCircumference = 2 * Math.PI * ringRadius;

        ringProgress.style.strokeDasharray = `${ringCircumference}`;
        ringProgress.style.strokeDashoffset = `${ringCircumference}`;

        fab.addEventListener("click", () => {
            if (_activeDownloads.size === 0) return;
            setDownloadWidgetExpanded(!_downloadWidgetExpanded);
        });

        hideBtn.addEventListener("click", (e) => {
            e.preventDefault();
            e.stopPropagation();
            setDownloadWidgetExpanded(false);
        });

        const listEl = newRoot.querySelector(".ytqd-download-list");
        listEl.addEventListener("click", (e) => {
            const cancelBtn = e.target.closest(".ytqd-download-cancel");
            if (cancelBtn) {
                e.preventDefault();
                e.stopPropagation();
                const cid = cancelBtn.getAttribute("data-client-id") || "";
                const didRaw = cancelBtn.getAttribute("data-download-id");
                const did = didRaw && /^\d+$/.test(didRaw) ? Number(didRaw) : null;
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.CANCEL_DOWNLOAD, {
                    clientId: cid,
                    chromeDownloadId: did,
                }).catch((err) => {
                    console.warn("[YTQD] Failed to cancel download:", err.message);
                });
                return;
            }
            const pauseBtn = e.target.closest(".ytqd-download-pause");
            if (pauseBtn) {
                e.preventDefault();
                e.stopPropagation();
                const did = Number(pauseBtn.getAttribute("data-download-id"));
                if (Number.isFinite(did)) {
                    YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.PAUSE_DOWNLOAD, {
                        chromeDownloadId: did,
                    }).catch(() => {});
                }
                return;
            }
            const resumeBtn = e.target.closest(".ytqd-download-resume");
            if (resumeBtn) {
                e.preventDefault();
                e.stopPropagation();
                const did = Number(resumeBtn.getAttribute("data-download-id"));
                if (Number.isFinite(did)) {
                    YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.RESUME_DOWNLOAD, {
                        chromeDownloadId: did,
                    }).catch(() => {});
                }
            }
        });

        _downloadWidget = {
            root: newRoot,
            fab,
            ringProgress,
            ringCircumference,
            count: newRoot.querySelector(".ytqd-download-count"),
            panel: newRoot.querySelector(".ytqd-download-panel"),
            subtitle: newRoot.querySelector(".ytqd-download-panel-subtitle"),
            list: listEl,
        };

        return _downloadWidget;
    }

    function setDownloadWidgetExpanded(expanded) {
        _downloadWidgetExpanded = Boolean(expanded);
        if (_downloadWidget) {
            _downloadWidget.root.classList.toggle(
                "ytqd-download-widget-expanded",
                _downloadWidgetExpanded,
            );
        }
    }

    function scheduleProgressPoll(delayMs) {
        if (_progressPollTimer) clearTimeout(_progressPollTimer);
        if (
            typeof chrome === "undefined" ||
            !chrome.runtime ||
            !chrome.runtime.id
        ) {
            _progressPollTimer = null;
            return;
        }
        _progressPollTimer = setTimeout(pollActiveDownloads, delayMs);
    }

    async function pollActiveDownloads() {
        if (
            typeof chrome === "undefined" ||
            !chrome.runtime ||
            !chrome.runtime.id
        ) {
            if (_progressPollTimer) {
                clearTimeout(_progressPollTimer);
                _progressPollTimer = null;
            }
            if (_observer) {
                _observer.disconnect();
                _observer = null;
            }
            return;
        }

        if (_progressPollInFlight) {
            scheduleProgressPoll(PROGRESS_POLL_FAST_MS);
            return;
        }

        _progressPollInFlight = true;
        try {
            await refreshActiveDownloads();
        } finally {
            _progressPollInFlight = false;
            if (
                typeof chrome !== "undefined" &&
                chrome.runtime &&
                chrome.runtime.id
            ) {
                scheduleProgressPoll(
                    _activeDownloads.size > 0
                        ? PROGRESS_POLL_FAST_MS
                        : PROGRESS_POLL_IDLE_MS,
                );
            }
        }
    }

    async function refreshActiveDownloads() {
        try {
            if (
                typeof chrome === "undefined" ||
                !chrome.runtime ||
                !chrome.runtime.id
            ) {
                throw new Error("Extension context invalidated");
            }
            const response = await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.GET_ACTIVE_DOWNLOADS,
                {},
            );
            const downloads = Array.isArray(response?.downloads)
                ? response.downloads
                : [];
            replaceActiveDownloads(downloads);
        } catch (err) {
            if (
                err.message &&
                (err.message.includes("Extension context invalidated") ||
                    err.message.includes("context invalidated"))
            ) {
                console.log(
                    "[YTQD] Extension context invalidated. Stopping active download polling.",
                );
                if (_progressPollTimer) {
                    clearTimeout(_progressPollTimer);
                    _progressPollTimer = null;
                }
                if (_observer) {
                    _observer.disconnect();
                    _observer = null;
                }
                return;
            }
            console.warn(
                "[YTQD] Failed to refresh active downloads:",
                err?.message || err,
            );
        }
    }

    function normalizeDownload(raw) {
        if (!raw) return null;

        const downloadId = String(raw.clientId || raw.downloadId || raw.id || "");
        if (!downloadId) return null;

        const bytesReceived = Math.max(0, toNumber(raw.bytesReceived, 0));
        const totalBytesRaw = toNumber(raw.totalBytes, 0);
        const totalBytes = totalBytesRaw > 0 ? totalBytesRaw : 0;

        let progress = null;
        if (totalBytes > 0) {
            progress = Math.min(100, Math.max(0, (bytesReceived / totalBytes) * 100));
        } else if (raw.progress !== null && raw.progress !== undefined && Number.isFinite(Number(raw.progress))) {
            progress = Math.min(100, Math.max(0, Number(raw.progress)));
        }

        return {
            clientId: raw.clientId || downloadId,
            attemptId: raw.attemptId || "",
            downloadId,
            chromeDownloadId:
                typeof raw.chromeDownloadId === "number"
                    ? raw.chromeDownloadId
                    : /^\d+$/.test(String(raw.downloadId))
                      ? Number(raw.downloadId)
                      : null,
            title: raw.title || raw.filename || "Video",
            thumbnail: raw.thumbnail || "",
            quality: raw.quality || "—",
            type: raw.type || "video",
            format: raw.format || raw.ext || "",
            filename: raw.filename || "",
            bytesReceived,
            totalBytes,
            progress,
            speedBps: Math.max(0, toNumber(raw.speedBps ?? raw.speed, 0)),
            etaSeconds: raw.etaSeconds !== null && raw.etaSeconds !== undefined && Number.isFinite(Number(raw.etaSeconds ?? raw.eta))
                ? Number(raw.etaSeconds ?? raw.eta)
                : null,
            state: raw.state || "in_progress",
            status: raw.status || "",
            stage: raw.stage || "",
            deliveryMode: raw.deliveryMode || "",
            encoder: raw.encoder || "",
            hardwareAccelerated: Boolean(raw.hardwareAccelerated),
            sourceBytesReceived: Math.max(0, toNumber(raw.sourceBytesReceived, 0)),
            sourceTotalBytes: Math.max(0, toNumber(raw.sourceTotalBytes, 0)),
            sourceSpeedBps: Math.max(0, toNumber(raw.sourceSpeedBps, 0)),
            sourceProgressPct: raw.sourceProgressPct !== null && raw.sourceProgressPct !== undefined
                ? toNumber(raw.sourceProgressPct, null)
                : null,
            encodingProgress: raw.encodingProgress ?? null,
            encodingSpeed: raw.encodingSpeed ?? null,
            speedMultiplier: raw.speedMultiplier ?? null,
            conversionEtaSeconds: raw.conversionEtaSeconds ?? null,
            paused: Boolean(raw.paused),
            canResume: Boolean(raw.canResume),
            startTime: toNumber(raw.startTime ?? raw.createdAt, Date.now()),
        };
    }

    function replaceActiveDownloads(downloads) {
        const next = new Map();
        downloads.forEach((download) => {
            const normalized = normalizeDownload(download);
            if (!normalized) return;
            if (
                normalized.state === "complete" ||
                normalized.state === "interrupted"
            )
                return;
            next.set(normalized.downloadId, normalized);
        });

        _activeDownloads.clear();
        next.forEach((value, key) => _activeDownloads.set(key, value));

        if (_activeDownloads.size === 0) setDownloadWidgetExpanded(false);
        renderDownloadWidget();
    }

    function updateDownloadProgress(data = {}) {
        ensureDownloadWidget();
        const downloads = Array.isArray(data.downloads)
            ? data.downloads
            : data.download
              ? [data.download]
              : [];

        if (downloads.length === 0) {
            if (data.forceRefresh) {
                refreshActiveDownloads();
            }
            return;
        }

        let hasNewDownload = false;

        downloads.forEach((raw) => {
            const normalized = normalizeDownload(raw);
            if (!normalized) return;
            const existed = _activeDownloads.has(normalized.downloadId);
            if (
                normalized.state === "complete" ||
                normalized.state === "interrupted"
            ) {
                _activeDownloads.delete(normalized.downloadId);
            } else {
                _activeDownloads.set(normalized.downloadId, normalized);
                if (!existed) hasNewDownload = true;
            }
        });

        if (hasNewDownload) {
            setDownloadWidgetExpanded(true);
        } else if (_activeDownloads.size === 0) {
            setDownloadWidgetExpanded(false);
        }

        renderDownloadWidget();
        scheduleProgressPoll(
            _activeDownloads.size > 0
                ? PROGRESS_POLL_FAST_MS
                : PROGRESS_POLL_IDLE_MS,
        );
    }

    function renderDownloadWidget() {
        const widget = ensureDownloadWidget();
        const downloads = Array.from(_activeDownloads.values()).sort(
            (a, b) => a.startTime - b.startTime,
        );

        if (downloads.length === 0) {
            widget.root.classList.add("ytqd-hidden");
            widget.list.innerHTML = "";
            widget.subtitle.textContent = "No active downloads";
            return;
        }

        widget.root.classList.remove("ytqd-hidden");
        widget.root.classList.toggle(
            "ytqd-download-widget-expanded",
            _downloadWidgetExpanded,
        );
        widget.count.textContent = String(downloads.length);

        const totalKnownBytes = downloads.reduce(
            (sum, d) => sum + (d.totalBytes > 0 ? d.totalBytes : 0),
            0,
        );
        const receivedKnownBytes = downloads.reduce(
            (sum, d) => sum + (d.totalBytes > 0 ? d.bytesReceived : 0),
            0,
        );
        const aggregateProgress = totalKnownBytes > 0
            ? Math.min(100, Math.max(0, (receivedKnownBytes / totalKnownBytes) * 100))
            : null;

        const ringPct = aggregateProgress !== null ? aggregateProgress : 35;
        const strokeOffset = widget.ringCircumference * (1 - ringPct / 100);
        widget.ringProgress.style.strokeDashoffset = `${strokeOffset}`;

        const totalSpeedBps = downloads.reduce(
            (sum, d) => sum + (d.speedBps || 0),
            0,
        );
        const activeCount = downloads.filter(
            (d) =>
                d.status !== YTQD_CONSTANTS.DOWNLOAD_STATUS.PREPARING &&
                !d.downloadId.toString().startsWith("pending") &&
                d.chromeDownloadId !== null,
        ).length;
        const pendingCount = downloads.length - activeCount;

        if (pendingCount > 0 && activeCount === 0) {
            widget.subtitle.textContent = `${pendingCount} preparing • Please wait...`;
        } else if (aggregateProgress !== null) {
            widget.subtitle.textContent = `${downloads.length} active • ${Math.round(aggregateProgress)}% • ${formatSpeed(totalSpeedBps)}`;
        } else {
            widget.subtitle.textContent = `${downloads.length} active • ${formatSpeed(totalSpeedBps)}`;
        }

        // Targeted DOM updates: reuse existing rows by data-client-id
        const desiredIds = downloads.map((d) => d.clientId);
        const existingRows = Array.from(widget.list.querySelectorAll(".ytqd-download-row"));
        const existingIds = existingRows.map((el) => el.getAttribute("data-client-id"));
        const sameOrder = existingIds.length === desiredIds.length && existingIds.every((id, i) => id === desiredIds[i]);

        if (!sameOrder) {
            widget.list.innerHTML = downloads.map((d) => buildDownloadRowHtml(d)).join("");
            return;
        }

        downloads.forEach((d, idx) => {
            updateDownloadRowElement(existingRows[idx], d);
        });
    }

    function getDownloadRowDisplay(d) {
        const isPending =
            d.status === YTQD_CONSTANTS.DOWNLOAD_STATUS.PREPARING ||
            d.downloadId.toString().startsWith("pending") ||
            d.chromeDownloadId === null;
        const isPaused = d.paused || d.status === YTQD_CONSTANTS.DOWNLOAD_STATUS.PAUSED;
        const hasKnownSize = d.totalBytes > 0;

        let percentText = "Preparing";
        let sizeText = "Preparing download…";
        let speedText = "";
        let etaText = "";
        let isIndeterminate = isPending;
        let barWidth = 100;

        if (isPending && d.stage === "downloading_source") {
            const pct = d.sourceProgressPct !== null && d.sourceProgressPct !== undefined
                ? `${Math.round(d.sourceProgressPct)}%`
                : "Fetching";
            percentText = pct;
            sizeText = d.sourceTotalBytes > 0
                ? `Downloading source • ${formatFileSize(d.sourceBytesReceived || 0)} / ${formatFileSize(d.sourceTotalBytes)}`
                : `Downloading source • ${formatFileSize(d.sourceBytesReceived || 0)}`;
            speedText = d.sourceSpeedBps > 0 ? formatSpeed(d.sourceSpeedBps) : "";
            etaText = d.etaSeconds !== null && d.etaSeconds > 0 ? `${formatEta(d.etaSeconds)} remaining` : "Estimating time remaining…";
            isIndeterminate = d.sourceProgressPct === null || d.sourceProgressPct === undefined;
            barWidth = !isIndeterminate ? d.sourceProgressPct : 100;
        } else if (isPending && (d.stage === "converting" || d.stage === "muxing" || d.stage === "finalizing")) {
            const pct = d.progress !== null ? `${Math.round(d.progress)}%` : null;
            percentText = pct || (d.stage === "finalizing" ? "Finalizing" : "Preparing");
            sizeText = d.stage === "finalizing"
                ? "Finalizing MP4…"
                : d.stage === "muxing"
                  ? "Muxing media…"
                  : (d.hardwareAccelerated ? "Optimizing video (HW)…" : "Optimizing video…");
            speedText = "";
            etaText = d.etaSeconds !== null && d.etaSeconds > 0 ? `${formatEta(d.etaSeconds)} remaining` : "Estimating time remaining…";
            isIndeterminate = d.progress === null;
            barWidth = d.progress !== null ? d.progress : 100;
        } else if (!isPending && isPaused) {
            percentText = hasKnownSize && d.progress !== null ? `${Math.round(d.progress)}%` : "Paused";
            sizeText = hasKnownSize
                ? `${formatFileSize(d.bytesReceived)} / ${formatFileSize(d.totalBytes)}`
                : `${formatFileSize(d.bytesReceived)} downloaded`;
            speedText = "Paused";
            isIndeterminate = false;
            barWidth = hasKnownSize && d.progress !== null ? d.progress : 0;
        } else if (!isPending && d.stage === "converting" && d.encodingProgress !== null) {
            percentText = `${Math.round(d.encodingProgress)}%`;
            sizeText = `Optimizing video • ${formatFileSize(d.bytesReceived)} received`;
            speedText = d.speedBps > 0 ? formatSpeed(d.speedBps) : "";
            etaText = d.conversionEtaSeconds !== null && d.conversionEtaSeconds > 0
                ? `${formatEta(d.conversionEtaSeconds)} remaining`
                : "Estimating time remaining…";
            isIndeterminate = false;
            barWidth = d.encodingProgress;
        } else if (!isPending && hasKnownSize && d.progress !== null) {
            percentText = `${Math.round(d.progress)}%`;
            sizeText = `${formatFileSize(d.bytesReceived)} / ${formatFileSize(d.totalBytes)}`;
            speedText = formatSpeed(d.speedBps);
            etaText = d.etaSeconds !== null ? `${formatEta(d.etaSeconds)} remaining` : "";
            isIndeterminate = false;
            barWidth = d.progress;
        } else if (!isPending) {
            percentText = "Downloading";
            sizeText = `${formatFileSize(d.bytesReceived)} downloaded`;
            speedText = formatSpeed(d.speedBps);
            etaText = "";
            isIndeterminate = true;
            barWidth = 100;
        }

        return { isPending, isPaused, percentText, sizeText, speedText, etaText, isIndeterminate, barWidth };
    }

    function buildDownloadRowHtml(d) {
        const info = getDownloadRowDisplay(d);
        const metaParts = [d.quality, info.sizeText, info.speedText, info.etaText].filter(Boolean);
        const pauseResumeBtn = !info.isPending && d.chromeDownloadId !== null && d.canResume
            ? info.isPaused
                ? `<button class="ytqd-download-resume" type="button" data-download-id="${d.chromeDownloadId}" title="Resume download">▶</button>`
                : `<button class="ytqd-download-pause" type="button" data-download-id="${d.chromeDownloadId}" title="Pause download">❚❚</button>`
            : "";

        return `
        <div class="ytqd-download-row" data-client-id="${escapeHtml(d.clientId)}">
          <div class="ytqd-download-row-top">
            <span class="ytqd-download-row-title">${escapeHtml(d.title)}</span>
            <div class="ytqd-download-row-actions">
              <span class="ytqd-download-row-percent">${escapeHtml(info.percentText)}</span>
              ${pauseResumeBtn}
              <button class="ytqd-download-cancel" type="button" data-client-id="${escapeHtml(d.clientId)}" data-download-id="${d.chromeDownloadId ?? ""}" title="Cancel download">&times;</button>
            </div>
          </div>
          <div class="ytqd-download-row-meta">
            ${metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("")}
          </div>
          <div class="ytqd-download-row-bar${info.isIndeterminate ? " ytqd-bar-pulse" : ""}">
            <span style="width:${Math.min(100, Math.max(0, info.barWidth)).toFixed(2)}%"></span>
          </div>
        </div>`;
    }

    function updateDownloadRowElement(rowEl, d) {
        if (!rowEl) return;
        const info = getDownloadRowDisplay(d);
        const percentEl = rowEl.querySelector(".ytqd-download-row-percent");
        if (percentEl) percentEl.textContent = info.percentText;

        const cancelBtn = rowEl.querySelector(".ytqd-download-cancel");
        if (cancelBtn) cancelBtn.setAttribute("data-download-id", d.chromeDownloadId ?? "");

        const metaEl = rowEl.querySelector(".ytqd-download-row-meta");
        if (metaEl) {
            const metaParts = [d.quality, info.sizeText, info.speedText, info.etaText].filter(Boolean);
            metaEl.innerHTML = metaParts.map((part) => `<span>${escapeHtml(part)}</span>`).join("");
        }

        const barEl = rowEl.querySelector(".ytqd-download-row-bar");
        if (barEl) {
            barEl.classList.toggle("ytqd-bar-pulse", info.isIndeterminate);
            const spanEl = barEl.querySelector("span");
            if (spanEl) {
                spanEl.style.width = `${Math.min(100, Math.max(0, info.barWidth)).toFixed(2)}%`;
            }
        }
    }

    // ── MutationObserver (re-inject if YouTube rebuilds DOM) ──

    function startObserver() {
        if (_observer) _observer.disconnect();

        _observer = new MutationObserver(() => {
            if (
                _currentVideoId &&
                !document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID)
            ) {
                injectButton();
            }
        });

        const target = qs(YTQD_CONSTANTS.SELECTORS.ABOVE_FOLD) || document.body;
        _observer.observe(target, { childList: true, subtree: true });
    }

    // ── Escaping ──

    function escapeHtml(str) {
        const div = document.createElement("div");
        div.textContent = str == null ? "" : String(str);
        return div.innerHTML;
    }

    // ── Public API ──

    function onVideoDetected(videoId) {
        if (_injectRetryTimer) {
            clearTimeout(_injectRetryTimer);
            _injectRetryTimer = null;
        }
        _injectRetryCount = 0;
        removeButton();
        removeModal();
        _currentVideoId = videoId;
        if (videoId) {
            // Delay to let YouTube finish rendering the action bar
            _injectRetryTimer = setTimeout(injectButton, 800);
            startObserver();
        }
    }

    function openModalForCurrentVideo() {
        if (_currentVideoId) {
            const btn = document.getElementById(YTQD_CONSTANTS.DOM.BUTTON_ID);
            if (btn) btn.click();
        }
    }

    function syncFromHistory(history) {
        if (!Array.isArray(history)) return;
        const inFlight = history
            .filter(
                (h) =>
                    h.status === YTQD_CONSTANTS.DOWNLOAD_STATUS.PREPARING ||
                    h.status === YTQD_CONSTANTS.DOWNLOAD_STATUS.DOWNLOADING ||
                    h.status === YTQD_CONSTANTS.DOWNLOAD_STATUS.PAUSED,
            )
            .map((h) => ({
                ...h,
                downloadId: h.clientId,
                speedBps: h.speed || 0,
                etaSeconds: h.eta ?? null,
                state: "in_progress",
                startTime: h.createdAt,
            }));
        replaceActiveDownloads(inFlight);
    }

    return {
        onVideoDetected,
        closeModal,
        showToast,
        openModalForCurrentVideo,
        initDownloadProgress,
        updateDownloadProgress,
        syncFromHistory,
    };
})();

if (typeof window !== "undefined") window.YTQD_Injector = YTQD_Injector;
