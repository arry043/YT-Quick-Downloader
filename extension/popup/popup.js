/**
 * YT Quick Download — Popup Script
 * Manages settings, download history display, and quick download actions.
 */

/* global chrome */

// Set logo image path for Chrome extension context
function initializeLogo() {
    const logo = document.getElementById("ytqd-popup-logo");
    if (logo && chrome && chrome.runtime && chrome.runtime.getURL) {
        logo.src = chrome.runtime.getURL(
            "icons/ChatGPT Image May 26, 2026, 08_23_40 PM.png",
        );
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
        const response = await sendMessage("GET_SETTINGS");
        if (response?.settings) {
            els.preferredQuality.value =
                response.settings.preferredQuality || "1080p";
            els.backendUrl.value =
                response.settings.backendUrl || "http://localhost:3000/api";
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
        if (tab?.url?.includes("youtube.com/watch")) {
            const resp = await chrome.tabs.sendMessage(tab.id, {
                action: "GET_CURRENT_VIDEO",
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

    // ── Load History ──
    await loadHistory();
    const historyRefreshTimer = setInterval(loadHistory, 1500);
    window.addEventListener("unload", () => clearInterval(historyRefreshTimer));

    // ── Save Settings ──
    els.saveSettingsBtn.addEventListener("click", async () => {
        const updates = {
            preferredQuality: els.preferredQuality.value,
            backendUrl: els.backendUrl.value.trim(),
        };
        try {
            await sendMessage("UPDATE_SETTINGS", updates);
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
            await sendMessage("CLEAR_HISTORY");
            els.historyList.innerHTML =
                '<p class="empty-history">No downloads yet</p>';
        } catch {
            /* ignore */
        }
    });

    // ── Functions ──

    async function loadHistory() {
        try {
            const [historyResponse, activeResponse] = await Promise.all([
                sendMessage("GET_HISTORY"),
                sendMessage("GET_ACTIVE_DOWNLOADS"),
            ]);

            const history = historyResponse?.history || [];
            const activeDownloads = (activeResponse?.downloads || []).filter(
                (d) => d && d.state !== "complete" && d.state !== "interrupted",
            );

            if (history.length === 0 && activeDownloads.length === 0) {
                els.historyList.innerHTML =
                    '<p class="empty-history">No downloads yet</p>';
                return;
            }

            els.historyList.innerHTML = "";

            if (activeDownloads.length > 0) {
                const activeLabel = document.createElement("p");
                activeLabel.className = "history-group-label";
                activeLabel.textContent = "Active Downloads";
                els.historyList.appendChild(activeLabel);

                activeDownloads
                    .sort((a, b) => (a.startTime || 0) - (b.startTime || 0))
                    .slice(0, 6)
                    .forEach((item) => {
                        const bytesReceived = Math.max(
                            0,
                            Number(item.bytesReceived || 0),
                        );
                        const totalBytesRaw = Number(item.totalBytes || 0);
                        const totalBytes =
                            totalBytesRaw > 0 ? totalBytesRaw : 0;
                        let progress = Number(item.progress || 0);
                        if (totalBytes > 0) {
                            progress = (bytesReceived / totalBytes) * 100;
                        }
                        progress = Math.min(100, Math.max(0, progress));

                        const metaParts = [
                            item.quality || "—",
                            totalBytes > 0
                                ? `${formatFileSize(bytesReceived)} / ${formatFileSize(totalBytes)}`
                                : `${formatFileSize(bytesReceived)} / Unknown`,
                            formatSpeed(item.speedBps || 0),
                            `ETA ${formatEta(item.etaSeconds)}`,
                        ];

                        const div = document.createElement("div");
                        div.className = "history-item active-item";
                        div.innerHTML = `
              <div class="history-info">
                <div class="history-title">${escapeHtml(item.title || item.videoId || "Video")}</div>
                <div class="history-meta">${escapeHtml(metaParts.join(" • "))}</div>
                <div class="history-progress"><span style="width:${progress.toFixed(2)}%"></span></div>
              </div>
              <span class="history-status active">${Math.round(progress)}%</span>
            `;
                        els.historyList.appendChild(div);
                    });
            }

            if (history.length > 0) {
                const recentLabel = document.createElement("p");
                recentLabel.className = "history-group-label";
                recentLabel.textContent = "Recent Downloads";
                els.historyList.appendChild(recentLabel);

                history.slice(0, 20).forEach((item) => {
                    const div = document.createElement("div");
                    div.className = "history-item";
                    const date = new Date(item.timestamp).toLocaleDateString(
                        "en-IN",
                        {
                            month: "short",
                            day: "numeric",
                            hour: "2-digit",
                            minute: "2-digit",
                        },
                    );
                    div.innerHTML = `
            <div class="history-info">
              <div class="history-title">${escapeHtml(item.title || item.videoId)}</div>
              <div class="history-meta">${item.quality || "—"} • ${date}</div>
            </div>
            <span class="history-status ${item.status}">${item.status === "complete" ? "✓" : "✗"}</span>
          `;
                    els.historyList.appendChild(div);
                });
            }
        } catch {
            els.historyList.innerHTML =
                '<p class="empty-history">Could not load history</p>';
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

    function sendMessage(action, data = {}) {
        return new Promise((resolve, reject) => {
            chrome.runtime.sendMessage({ action, data }, (response) => {
                if (chrome.runtime.lastError)
                    reject(new Error(chrome.runtime.lastError.message));
                else resolve(response);
            });
        });
    }

    function escapeHtml(str) {
        const div = document.createElement("div");
        div.textContent = str || "";
        return div.innerHTML;
    }
});
