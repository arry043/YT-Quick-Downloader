/**
 * YT Quick Download — Popup Script
 * Manages settings, download history display, and quick download actions.
 */

/* global chrome, YTQD_CONSTANTS, YTQD_Messaging */

// Set logo image path for Chrome extension context
function initializeLogo() {
    const logo = document.getElementById("ytqd-popup-logo");
    if (logo && chrome && chrome.runtime && chrome.runtime.getURL) {
        logo.src = chrome.runtime.getURL("icons/icon-48.png");
    }
}

document.addEventListener("DOMContentLoaded", async () => {
    // Initialize logo first
    initializeLogo();
    const els = {
        currentSection: document.getElementById("current-video-section"),
        noVideoSection: document.getElementById("no-video-section"),
        videoTitle: document.getElementById("current-video-title"),
        quickDownloadBtn: document.getElementById("quick-download-btn"),
        preferredQuality: document.getElementById("preferred-quality"),
        backendUrl: document.getElementById("backend-url"),
        saveSettingsBtn: document.getElementById("save-settings-btn"),
        clearHistoryBtn: document.getElementById("clear-history-btn"),
        historyList: document.getElementById("history-list"),
    };

    // ── Load Settings ──
    try {
        const response = await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.GET_SETTINGS);
        if (response?.settings) {
            els.preferredQuality.value =
                response.settings.preferredQuality || "1080p";
            els.backendUrl.value =
                response.settings.backendUrl || YTQD_CONSTANTS.API_BASE_URL;
        }
    } catch {
        /* use defaults */
    }

    // ── Check Current Tab ──
    try {
        const [tab] = await chrome.tabs.query({
            active: true,
            currentWindow: true,
        });
        if (tab?.url && YTQD_CONSTANTS.isSupportedYouTubeUrl(tab.url)) {
            const resp = await chrome.tabs.sendMessage(tab.id, {
                action: YTQD_CONSTANTS.MSG.GET_CURRENT_VIDEO,
                data: {},
            });
            if (resp?.videoId) {
                els.currentSection.style.display = "";
                els.noVideoSection.style.display = "none";
                // Get video title from tab
                els.videoTitle.textContent =
                    tab.title?.replace(" - YouTube", "") ||
                    `Video: ${resp.videoId}`;

                els.quickDownloadBtn.addEventListener("click", () => {
                    chrome.tabs.sendMessage(tab.id, {
                        action: "OPEN_MODAL",
                        data: {},
                    });
                    window.close();
                });
            }
        }
    } catch {
        /* not on a YouTube video page */
    }

    // ── Load History & Subscribe to Live Updates ──
    await loadHistory();
    const historyRefreshTimer = setInterval(loadHistory, 1500);
    window.addEventListener("pagehide", () => clearInterval(historyRefreshTimer));

    chrome.runtime.onMessage.addListener((message) => {
        if (message?.action === YTQD_CONSTANTS.MSG.HISTORY_UPDATED && Array.isArray(message.data?.history)) {
            renderHistory(message.data.history);
        }
    });

    // ── Delegated Cancel / Retry Actions ──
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

        const retryBtn = e.target.closest(".history-retry-btn");
        if (retryBtn) {
            const clientId = retryBtn.getAttribute("data-client-id") || "";
            retryBtn.disabled = true;
            try {
                await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.RETRY_DOWNLOAD, {
                    clientId,
                });
            } catch {
                retryBtn.disabled = false;
            }
        }
    });

    // ── Save Settings ──
    els.saveSettingsBtn.addEventListener("click", async () => {
        const updates = {
            preferredQuality: els.preferredQuality.value,
            backendUrl: els.backendUrl.value.trim(),
        };
        try {
            await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.UPDATE_SETTINGS, updates);
            els.saveSettingsBtn.textContent = "✓ Saved";
            setTimeout(() => {
                els.saveSettingsBtn.textContent = "Save Settings";
            }, 1500);
        } catch (err) {
            els.saveSettingsBtn.textContent = "Error!";
            setTimeout(() => {
                els.saveSettingsBtn.textContent = "Save Settings";
            }, 1500);
        }
    });

    // ── Clear History ──
    els.clearHistoryBtn.addEventListener("click", async () => {
        try {
            await YTQD_Messaging.sendToBackground(YTQD_CONSTANTS.MSG.CLEAR_HISTORY);
            els.historyList.innerHTML =
                '<p class="empty-history">No downloads yet</p>';
        } catch {
            /* ignore */
        }
    });

    // ── Functions ──

    async function loadHistory() {
        try {
            const historyResponse = await YTQD_Messaging.sendToBackground(
                YTQD_CONSTANTS.MSG.GET_HISTORY,
            );
            renderHistory(historyResponse?.history || []);
        } catch {
            els.historyList.innerHTML =
                '<p class="empty-history">Could not load history</p>';
        }
    }

    function renderHistory(history) {
        if (!Array.isArray(history) || history.length === 0) {
            els.historyList.innerHTML =
                '<p class="empty-history">No downloads yet</p>';
            return;
        }

        els.historyList.innerHTML = "";
        const STATUS = YTQD_CONSTANTS.DOWNLOAD_STATUS;

        history.slice(0, 30).forEach((item) => {
            const status = item.status || STATUS.COMPLETED;
            const isPreparing = status === STATUS.PREPARING;
            const isDownloading = status === STATUS.DOWNLOADING;
            const isInFlight = isPreparing || isDownloading;
            const isRetryable = status === STATUS.FAILED || status === STATUS.CANCELLED;

            const bytesReceived = Math.max(0, Number(item.bytesReceived || 0));
            const totalBytes = Math.max(0, Number(item.totalBytes || 0));
            let progress = Number(item.progress || 0);
            if (totalBytes > 0) {
                progress = (bytesReceived / totalBytes) * 100;
            }
            progress = Math.min(100, Math.max(0, progress));

            const div = document.createElement("div");
            div.className = `history-item${isInFlight ? " active-item" : ""}`;

            let metaText = "";
            if (isPreparing) {
                metaText = `${item.quality || "—"} • Preparing on server...`;
            } else if (isDownloading) {
                const sizePart = totalBytes > 0
                    ? `${formatFileSize(bytesReceived)} / ${formatFileSize(totalBytes)}`
                    : `${formatFileSize(bytesReceived)} / Unknown`;
                metaText = [
                    item.quality || "—",
                    sizePart,
                    formatSpeed(item.speed || 0),
                    `ETA ${formatEta(item.eta)}`,
                ].join(" • ");
            } else {
                const date = new Date(item.updatedAt || item.createdAt || Date.now()).toLocaleDateString(
                    undefined,
                    {
                        month: "short",
                        day: "numeric",
                        hour: "2-digit",
                        minute: "2-digit",
                    },
                );
                metaText = `${item.quality || "—"} • ${date}`;
                if (status === STATUS.FAILED && item.error) {
                    metaText += ` • ${item.error}`;
                }
            }

            let statusLabel = "✓";
            let statusClass = "complete";
            if (isPreparing) {
                statusLabel = "Preparing";
                statusClass = "preparing";
            } else if (isDownloading) {
                statusLabel = `${Math.round(progress)}%`;
                statusClass = "active";
            } else if (status === STATUS.FAILED) {
                statusLabel = "Failed";
                statusClass = "failed";
            } else if (status === STATUS.CANCELLED) {
                statusLabel = "Cancelled";
                statusClass = "cancelled";
            }

            const actionBtn = isInFlight
                ? `<button class="history-action-btn history-cancel-btn" data-client-id="${escapeHtml(item.clientId || "")}" data-download-id="${item.chromeDownloadId ?? ""}" title="Cancel">Cancel</button>`
                : isRetryable
                  ? `<button class="history-action-btn history-retry-btn" data-client-id="${escapeHtml(item.clientId || "")}" title="Retry">Retry</button>`
                  : "";

            const progressBar = isInFlight
                ? `<div class="history-progress${isPreparing ? " preparing" : ""}"><span style="width:${(isPreparing ? 100 : progress).toFixed(2)}%"></span></div>`
                : "";

            div.innerHTML = `
              <div class="history-info">
                <div class="history-title">${escapeHtml(item.title || item.videoId || "Video")}</div>
                <div class="history-meta">${escapeHtml(metaText)}</div>
                ${progressBar}
              </div>
              <div class="history-controls">
                <span class="history-status ${statusClass}">${escapeHtml(statusLabel)}</span>
                ${actionBtn}
              </div>
            `;
            els.historyList.appendChild(div);
        });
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
        div.textContent = str || "";
        return div.innerHTML;
    }
});
