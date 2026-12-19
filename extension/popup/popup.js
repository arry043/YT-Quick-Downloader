/**
 * YT Quick Download — Popup Script
 * Manages settings, live download progress, and client-owned history actions.
 */

/* global chrome, YTQD_CONSTANTS, YTQD_Messaging */

function initializeLogo() {
    const logo = document.getElementById("ytqd-popup-logo");
    if (logo && chrome && chrome.runtime && chrome.runtime.getURL) {
        logo.src = chrome.runtime.getURL("icons/icon-48.png");
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    initializeLogo();
    const els = {
        currentSection: document.getElementById("current-video-section"),
        noVideoSection: document.getElementById("no-video-section"),
        videoTitle: document.getElementById("current-video-title"),
        quickDownloadBtn: document.getElementById("quick-download-btn"),
        preferredQuality: document.getElementById("preferred-quality"),
        compatibilityMode: document.getElementById("compatibility-mode"),
        performanceMode: document.getElementById("performance-mode"),
        conversionQuality: document.getElementById("conversion-quality"),
        hardwareAccel: document.getElementById("hardware-accel"),
        deliveryMode: document.getElementById("delivery-mode"),
        apiKey: document.getElementById("api-key"),
        backendUrl: document.getElementById("backend-url"),
        saveSettingsBtn: document.getElementById("save-settings-btn"),
        clearHistoryBtn: document.getElementById("clear-history-btn"),
        historyList: document.getElementById("history-list"),
    };

    let currentHistory = [];
    let liveByClientId = new Map();
    let pollTimer = null;

    // ── Load Settings ──
    try {
        const response = await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.GET_SETTINGS);
        if (response?.settings) {
            els.preferredQuality.value = response.settings.preferredQuality || "1080p";
            if (els.compatibilityMode) {
                const mode = response.settings.compatibilityMode || "original";
                els.compatibilityMode.value = (mode === "apple" || mode === "universal") ? "compatible" : mode;
            }
            if (els.performanceMode) {
                els.performanceMode.value = response.settings.performanceMode || "auto";
            }
            if (els.conversionQuality) {
                els.conversionQuality.value = response.settings.conversionQuality || "balanced";
            }
            if (els.hardwareAccel) {
                els.hardwareAccel.value = response.settings.hardwareAcceleration || "auto";
            }
            if (els.deliveryMode) {
                els.deliveryMode.value = response.settings.deliveryMode || "auto";
            }
            if (els.apiKey) {
                els.apiKey.value = response.settings.apiKey || "";
            }
            els.backendUrl.value = response.settings.backendUrl || YTQD_CONSTANTS.API_BASE_URL;
        }
    } catch {
        /* use defaults */
    }

    // ── Check Current Tab ──
    try {
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab?.url && YTQD_CONSTANTS.isSupportedYouTubeUrl(tab.url)) {
            const resp = await chrome.tabs.sendMessage(tab.id, {
                action: YTQD_CONSTANTS.MSG.GET_CURRENT_VIDEO,
                data: {},
            });
            if (resp?.videoId) {
                els.currentSection.style.display = "";
                els.noVideoSection.style.display = "none";
                els.videoTitle.textContent =
                    tab.title?.replace(" - YouTube", "") || `Video: ${resp.videoId}`;

                els.quickDownloadBtn.addEventListener("click", () => {
                    chrome.tabs.sendMessage(tab.id, {
                        action: YTQD_CONSTANTS.MSG.OPEN_MODAL,
                        data: {},
                    });
                    window.close();
                });
            }
        }
    } catch {
        /* not on a YouTube video page */
    }

    // ── Load History & Live Sampling ──
    await loadHistoryAndActive();
    scheduleActivePoll();
    window.addEventListener("pagehide", () => {
        if (pollTimer) clearTimeout(pollTimer);
    });

    chrome.runtime.onMessage.addListener((message) => {
        if (message?.action === YTQD_CONSTANTS.MSG.HISTORY_UPDATED && Array.isArray(message.data?.history)) {
            currentHistory = message.data.history;
            renderHistoryMerged();
        }
    });

    // ── Delegated History Actions ──
    els.historyList.addEventListener("click", async (e) => {
        const cancelBtn = e.target.closest(".history-cancel-btn");
        if (cancelBtn) {
            const clientId = cancelBtn.getAttribute("data-client-id") || "";
            const didRaw = cancelBtn.getAttribute("data-download-id");
            const chromeDownloadId = didRaw && /^\d+$/.test(didRaw) ? Number(didRaw) : null;
            cancelBtn.disabled = true;
            try {
                await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.CANCEL_DOWNLOAD, {
                    clientId,
                    chromeDownloadId,
                });
            } catch {
                cancelBtn.disabled = false;
            }
            return;
        }

        const pauseBtn = e.target.closest(".history-pause-btn");
        if (pauseBtn) {
            const did = Number(pauseBtn.getAttribute("data-download-id"));
            if (Number.isFinite(did)) {
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.PAUSE_DOWNLOAD, { chromeDownloadId: did }).catch(() => {});
            }
            return;
        }

        const resumeBtn = e.target.closest(".history-resume-btn");
        if (resumeBtn) {
            const did = Number(resumeBtn.getAttribute("data-download-id"));
            if (Number.isFinite(did)) {
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.RESUME_DOWNLOAD, { chromeDownloadId: did }).catch(() => {});
            }
            return;
        }

        const retryBtn = e.target.closest(".history-retry-btn");
        if (retryBtn) {
            const clientId = retryBtn.getAttribute("data-client-id") || "";
            retryBtn.disabled = true;
            try {
                await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.RETRY_DOWNLOAD, { clientId });
            } catch {
                retryBtn.disabled = false;
            }
            return;
        }

        const openBtn = e.target.closest(".history-open-btn");
        if (openBtn) {
            const did = Number(openBtn.getAttribute("data-download-id"));
            if (Number.isFinite(did)) {
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.OPEN_FILE, { chromeDownloadId: did }).catch(() => {});
            }
            return;
        }

        const folderBtn = e.target.closest(".history-folder-btn");
        if (folderBtn) {
            const did = Number(folderBtn.getAttribute("data-download-id"));
            if (Number.isFinite(did)) {
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.SHOW_IN_FOLDER, { chromeDownloadId: did }).catch(() => {});
            }
            return;
        }

        const removeBtn = e.target.closest(".history-remove-btn");
        if (removeBtn) {
            const clientId = removeBtn.getAttribute("data-client-id") || "";
            if (clientId) {
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.REMOVE_HISTORY_ITEM, { clientId }).catch(() => {});
            }
        }
    });

    // ── Save Settings ──
    els.saveSettingsBtn.addEventListener("click", async () => {
        const updates = {
            preferredQuality: els.preferredQuality.value,
            compatibilityMode: els.compatibilityMode ? els.compatibilityMode.value : "auto",
            performanceMode: els.performanceMode ? els.performanceMode.value : "auto",
            conversionQuality: els.conversionQuality ? els.conversionQuality.value : "balanced",
            hardwareAcceleration: els.hardwareAccel ? els.hardwareAccel.value : "auto",
            deliveryMode: els.deliveryMode ? els.deliveryMode.value : "auto",
            apiKey: els.apiKey ? els.apiKey.value.trim() : "",
            backendUrl: els.backendUrl.value.trim(),
        };
        try {
            await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.UPDATE_SETTINGS, updates);
            els.saveSettingsBtn.textContent = "✓ Saved";
            setTimeout(() => {
                els.saveSettingsBtn.textContent = "Save Settings";
            }, 1500);
        } catch {
            els.saveSettingsBtn.textContent = "Error!";
            setTimeout(() => {
                els.saveSettingsBtn.textContent = "Save Settings";
            }, 1500);
        }
    });

    // ── Clear History ──
    els.clearHistoryBtn.addEventListener("click", async () => {
        try {
            const resp = await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.CLEAR_HISTORY);
            currentHistory = Array.isArray(resp?.history) ? resp.history : [];
            renderHistoryMerged();
        } catch {
            /* ignore */
        }
    });

    // ── Polling & Rendering ──

    async function loadHistoryAndActive() {
        try {
            const [histResp, activeResp] = await Promise.all([
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.GET_HISTORY),
                YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.GET_ACTIVE_DOWNLOADS),
            ]);
            currentHistory = Array.isArray(histResp?.history) ? histResp.history : [];
            updateLiveMap(activeResp?.downloads || []);
            renderHistoryMerged();
        } catch {
            els.historyList.innerHTML = '<p class="empty-history">Could not load history</p>';
        }
    }

    function updateLiveMap(downloads) {
        liveByClientId.clear();
        if (!Array.isArray(downloads)) return;
        for (const d of downloads) {
            if (d?.clientId) {
                liveByClientId.set(d.clientId, d);
            }
        }
    }

    function scheduleActivePoll() {
        if (pollTimer) clearTimeout(pollTimer);
        const hasActive = currentHistory.some((h) => {
            const s = h.status;
            return s === YTQD_CONSTANTS.DOWNLOAD_STATUS.PREPARING
                || s === YTQD_CONSTANTS.DOWNLOAD_STATUS.DOWNLOADING
                || s === YTQD_CONSTANTS.DOWNLOAD_STATUS.PAUSED;
        }) || liveByClientId.size > 0;

        pollTimer = setTimeout(async () => {
            try {
                const activeResp = await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.GET_ACTIVE_DOWNLOADS);
                updateLiveMap(activeResp?.downloads || []);
                renderHistoryMerged();
            } catch {
                /* ignore transient poll error */
            } finally {
                scheduleActivePoll();
            }
        }, hasActive ? 750 : 2500);
    }

    function getMergedItem(item) {
        const live = liveByClientId.get(item.clientId);
        if (!live) return item;
        const STATUS = YTQD_CONSTANTS.DOWNLOAD_STATUS;
        if (item.status === STATUS.COMPLETED || item.status === STATUS.FAILED || item.status === STATUS.CANCELLED) {
            return item;
        }
        return {
            ...item,
            chromeDownloadId: live.chromeDownloadId ?? item.chromeDownloadId,
            status: live.status || item.status,
            bytesReceived: live.bytesReceived ?? item.bytesReceived,
            totalBytes: live.totalBytes ?? item.totalBytes,
            progress: live.progress,
            speed: live.speedBps ?? item.speed,
            eta: live.etaSeconds ?? item.eta,
            stage: live.stage || item.stage || "",
            deliveryMode: live.deliveryMode || item.deliveryMode || "",
            encoder: live.encoder || item.encoder || "",
            hardwareAccelerated: Boolean(live.hardwareAccelerated ?? item.hardwareAccelerated),
            sourceBytesReceived: live.sourceBytesReceived ?? item.sourceBytesReceived ?? 0,
            sourceTotalBytes: live.sourceTotalBytes ?? item.sourceTotalBytes ?? 0,
            sourceSpeedBps: live.sourceSpeedBps ?? item.sourceSpeedBps ?? 0,
            sourceProgressPct: live.sourceProgressPct ?? item.sourceProgressPct ?? null,
            encodingProgress: live.encodingProgress ?? live.progress ?? null,
            encodingSpeed: live.encodingSpeed ?? live.speedMultiplier ?? null,
            conversionEtaSeconds: live.conversionEtaSeconds ?? null,
            paused: Boolean(live.paused),
            canResume: Boolean(live.canResume),
        };
    }

    function renderHistoryMerged() {
        const visible = currentHistory.slice(0, 30).map(getMergedItem);
        if (visible.length === 0) {
            els.historyList.innerHTML = '<p class="empty-history">No downloads yet</p>';
            return;
        }

        const existingRows = Array.from(els.historyList.querySelectorAll(".history-item"));
        const existingIds = existingRows.map((el) => el.getAttribute("data-client-id"));
        const desiredIds = visible.map((item) => item.clientId);
        const sameOrder = existingIds.length === desiredIds.length && existingIds.every((id, i) => id === desiredIds[i]);

        if (!sameOrder) {
            const scrollTop = els.historyList.scrollTop;
            els.historyList.innerHTML = visible.map(buildHistoryItemHtml).join("");
            els.historyList.scrollTop = scrollTop;
            return;
        }

        visible.forEach((item, idx) => {
            updateHistoryItemElement(existingRows[idx], item);
        });
    }

    function computeHistoryDisplay(item) {
        const STATUS = YTQD_CONSTANTS.DOWNLOAD_STATUS;
        const status = item.status || STATUS.COMPLETED;
        const isPreparing = status === STATUS.PREPARING;
        const isPaused = status === STATUS.PAUSED || Boolean(item.paused);
        const isDownloading = status === STATUS.DOWNLOADING && !isPaused;
        const isInFlight = isPreparing || isDownloading || isPaused;
        const isRetryable = status === STATUS.FAILED || status === STATUS.CANCELLED;
        const isCompleted = status === STATUS.COMPLETED;

        const bytesReceived = Math.max(0, Number(item.bytesReceived || 0));
        const totalBytes = Math.max(0, Number(item.totalBytes || 0));
        const hasKnownSize = totalBytes > 0;
        const progress = hasKnownSize
            ? Math.min(100, Math.max(0, (bytesReceived / totalBytes) * 100))
            : null;

        let metaText = "";
        let statusLabel = "✓";
        let statusClass = "complete";
        let isIndeterminate = false;
        let barWidth = 0;

        if (isPreparing) {
            metaText = `${item.quality || "—"} • Preparing download…`;
            statusLabel = "Preparing";
            statusClass = "preparing";
            isIndeterminate = true;
            barWidth = 100;
        } else if (isPaused) {
            const sizePart = hasKnownSize
                ? `${formatFileSize(bytesReceived)} / ${formatFileSize(totalBytes)}`
                : `${formatFileSize(bytesReceived)} downloaded`;
            metaText = `${item.quality || "—"} • ${sizePart} • Paused`;
            statusLabel = progress !== null ? `${Math.round(progress)}%` : "Paused";
            statusClass = "paused";
            barWidth = progress !== null ? progress : 0;
        } else if (isDownloading) {
            if (item.stage === "downloading_source") {
                const srcPct = item.sourceProgressPct !== null && item.sourceProgressPct !== undefined
                    ? Math.round(item.sourceProgressPct)
                    : null;
                const parts = [
                    item.quality || "—",
                    "Source Download",
                    item.sourceTotalBytes > 0
                        ? `${formatFileSize(item.sourceBytesReceived || 0)} / ${formatFileSize(item.sourceTotalBytes)}`
                        : `${formatFileSize(item.sourceBytesReceived || 0)} fetched`,
                    item.sourceSpeedBps > 0 ? formatSpeed(item.sourceSpeedBps) : null,
                ].filter(Boolean);
                metaText = parts.join(" • ");
                statusLabel = srcPct !== null ? `Src ${srcPct}%` : "Fetching";
                barWidth = srcPct !== null ? Math.min(100, Math.max(0, srcPct)) : 100;
                isIndeterminate = srcPct === null;
            } else if (item.stage === "converting" && item.encodingProgress !== null && item.encodingProgress !== undefined) {
                const parts = [
                    item.quality || "—",
                    item.hardwareAccelerated ? "Optimizing (HW)" : "Optimizing video",
                    bytesReceived > 0 ? `${formatFileSize(bytesReceived)} received` : null,
                    item.speed > 0 ? formatSpeed(item.speed) : null,
                ].filter(Boolean);
                metaText = parts.join(" • ");
                statusLabel = `${Math.round(item.encodingProgress)}%`;
                barWidth = Math.min(100, Math.max(0, Number(item.encodingProgress)));
            } else if (hasKnownSize && progress !== null) {
                const parts = [
                    item.quality || "—",
                    `${formatFileSize(bytesReceived)} / ${formatFileSize(totalBytes)}`,
                    formatSpeed(item.speed || 0),
                ];
                if (item.eta !== null && item.eta !== undefined && Number(item.eta) > 0) {
                    parts.push(`${formatEta(item.eta)} remaining`);
                }
                metaText = parts.join(" • ");
                statusLabel = `${Math.round(progress)}%`;
                barWidth = progress;
            } else {
                metaText = [
                    item.quality || "—",
                    `${formatFileSize(bytesReceived)} downloaded`,
                    formatSpeed(item.speed || 0),
                ].join(" • ");
                statusLabel = "Downloading";
                isIndeterminate = true;
                barWidth = 100;
            }
            statusClass = "active";
        } else {
            const date = new Date(item.updatedAt || item.createdAt || Date.now()).toLocaleDateString(
                undefined,
                { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
            );
            const parts = [item.quality || "—"];
            if (isCompleted && (totalBytes > 0 || bytesReceived > 0)) {
                parts.push(formatFileSize(totalBytes || bytesReceived));
            }
            parts.push(date);
            if (status === STATUS.FAILED && item.error) {
                parts.push(item.error);
            }
            metaText = parts.join(" • ");
            if (status === STATUS.FAILED) {
                statusLabel = "Failed";
                statusClass = "failed";
            } else if (status === STATUS.CANCELLED) {
                statusLabel = "Cancelled";
                statusClass = "cancelled";
            }
        }

        return {
            status,
            isPreparing,
            isPaused,
            isDownloading,
            isInFlight,
            isRetryable,
            isCompleted,
            metaText,
            statusLabel,
            statusClass,
            isIndeterminate,
            barWidth,
        };
    }

    function buildActionsHtml(item, d) {
        const cid = escapeHtml(item.clientId || "");
        const did = typeof item.chromeDownloadId === "number" ? String(item.chromeDownloadId) : "";

        if (d.isInFlight) {
            const pauseResume = !d.isPreparing && did && item.canResume
                ? d.isPaused
                    ? `<button class="history-action-btn history-resume-btn" data-download-id="${did}" title="Resume">Resume</button>`
                    : `<button class="history-action-btn history-pause-btn" data-download-id="${did}" title="Pause">Pause</button>`
                : "";
            return `${pauseResume}<button class="history-action-btn history-cancel-btn" data-client-id="${cid}" data-download-id="${did}" title="Cancel">Cancel</button>`;
        }

        if (d.isCompleted && did) {
            return `
              <button class="history-action-btn history-open-btn" data-download-id="${did}" title="Open file">Open</button>
              <button class="history-action-btn history-folder-btn" data-download-id="${did}" title="Show in folder">Folder</button>
              <button class="history-action-btn history-remove-btn" data-client-id="${cid}" title="Remove from history">&times;</button>
            `;
        }

        if (d.isRetryable) {
            return `
              <button class="history-action-btn history-retry-btn" data-client-id="${cid}" title="Retry">Retry</button>
              <button class="history-action-btn history-remove-btn" data-client-id="${cid}" title="Remove from history">&times;</button>
            `;
        }

        return `<button class="history-action-btn history-remove-btn" data-client-id="${cid}" title="Remove from history">&times;</button>`;
    }

    function buildHistoryItemHtml(item) {
        const d = computeHistoryDisplay(item);
        const progressBar = d.isInFlight
            ? `<div class="history-progress${d.isIndeterminate ? " preparing" : ""}"><span style="width:${d.barWidth.toFixed(2)}%"></span></div>`
            : "";

        return `
        <div class="history-item${d.isInFlight ? " active-item" : ""}" data-client-id="${escapeHtml(item.clientId || "")}" data-status="${escapeHtml(d.status)}">
          <div class="history-info">
            <div class="history-title">${escapeHtml(item.title || item.videoId || "Video")}</div>
            <div class="history-meta">${escapeHtml(d.metaText)}</div>
            ${progressBar}
          </div>
          <div class="history-controls">
            <span class="history-status ${d.statusClass}">${escapeHtml(d.statusLabel)}</span>
            <div class="history-action-row">${buildActionsHtml(item, d)}</div>
          </div>
        </div>`;
    }

    function updateHistoryItemElement(rowEl, item) {
        if (!rowEl) return;
        const prevStatus = rowEl.getAttribute("data-status");
        const d = computeHistoryDisplay(item);

        // If status category changed (e.g. preparing -> downloading -> completed), replace row HTML cleanly
        if (prevStatus !== d.status) {
            rowEl.outerHTML = buildHistoryItemHtml(item);
            return;
        }

        rowEl.classList.toggle("active-item", d.isInFlight);
        const metaEl = rowEl.querySelector(".history-meta");
        if (metaEl) metaEl.textContent = d.metaText;

        const statusEl = rowEl.querySelector(".history-status");
        if (statusEl) {
            statusEl.className = `history-status ${d.statusClass}`;
            statusEl.textContent = d.statusLabel;
        }

        const barEl = rowEl.querySelector(".history-progress");
        if (barEl && d.isInFlight) {
            barEl.classList.toggle("preparing", d.isIndeterminate);
            const spanEl = barEl.querySelector("span");
            if (spanEl) spanEl.style.width = `${d.barWidth.toFixed(2)}%`;
        }
    }

    function formatFileSize(bytes) {
        if (!bytes || bytes <= 0) return "0 B";
        const units = ["B", "KB", "MB", "GB"];
        let size = Number(bytes);
        let idx = 0;
        while (size >= 1024 && idx < units.length - 1) {
            size /= 1024;
            idx++;
        }
        return `${size.toFixed(1)} ${units[idx]}`;
    }

    function formatSpeed(bytesPerSec) {
        if (!bytesPerSec || Number(bytesPerSec) <= 0) return "—";
        return `${formatFileSize(bytesPerSec)}/s`;
    }

    function formatEta(seconds) {
        const sec = Number(seconds);
        if (!Number.isFinite(sec) || sec <= 0) return "—";
        if (sec < 60) return `${Math.round(sec)}s`;
        const min = Math.floor(sec / 60);
        const remSec = Math.round(sec % 60);
        if (min < 60) return `${min}m ${remSec}s`;
        const hr = Math.floor(min / 60);
        return `${hr}h ${min % 60}m`;
    }

    function escapeHtml(str) {
        const div = document.createElement("div");
        div.textContent = str == null ? "" : String(str);
        return div.innerHTML;
    }
});
