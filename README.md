# YT Quick Download

A production-ready Chrome Extension (Manifest V3) that injects a download button directly into YouTube's watch page UI, paired with a Node.js backend powered by yt-dlp.

## Features

- **Seamless YouTube Integration** — Download button injected directly into YouTube's action bar
- **SPA-Aware** — Works with YouTube's single-page navigation, video switching, and back/forward
- **Quality Selector** — Modal popup with all available video and audio formats
- **Dark/Light Mode** — Automatically matches YouTube's theme
- **Download History** — Tracks all downloads with status
- **Keyboard Shortcut** — `Alt+D` to open download modal
- **Toast Notifications** — Download started/completed/failed alerts
- **Backend Powered** — Reliable downloads via yt-dlp with stream merging

## Architecture

```
┌─────────────────────────────────────────┐
│           Chrome Extension              │
│  ┌─────────────┐  ┌──────────────────┐  │
│  │Content Script│  │Service Worker    │  │
│  │ • Detector   │──│ • API Calls      │  │
│  │ • Injector   │  │ • Downloads API  │  │
│  │ • Modal UI   │  │ • History/Store  │  │
│  └─────────────┘  └──────────────────┘  │
└─────────────────────┬───────────────────┘
                      │ HTTP
┌─────────────────────▼───────────────────┐
│           Backend Server                │
│  Express + yt-dlp + ffmpeg              │
│  • Format extraction                   │
│  • Stream merging (video+audio)         │
│  • Download proxying                    │
└─────────────────────────────────────────┘
```

## Prerequisite

| Tool | Version | Install |
|------|---------|---------|
| Node.js | ≥ 18 | [nodejs.org](https://nodejs.org) |
| yt-dlp | Latest | `pip install yt-dlp` or `brew install yt-dlp` |
| ffmpeg | Latest | `brew install ffmpeg` or [ffmpeg.org](https://ffmpeg.org) |
| Chrome | ≥ 88 | Manifest V3 support |

## Project Structure

```
YT-Quick-Download/
├── extension/                    # Chrome Extension
│   ├── manifest.json             # Manifest V3 config
│   ├── icons/                    # Extension icons
│   ├── background/
│   │   └── service-worker.js     # Background service worker
│   ├── content/
│   │   ├── content.js            # Entry point
│   │   ├── detector.js           # SPA navigation detection
│   │   ├── injector.js           # Button & modal injection
│   │   └── styles.css            # Injected CSS
│   ├── popup/
│   │   ├── popup.html            # Extension popup
│   │   ├── popup.js
│   │   └── popup.css
│   └── utils/
│       ├── constants.js          # Shared constants
│       ├── messaging.js          # Chrome messaging helpers
│       └── storage.js            # Chrome storage helpers
├── server/                       # Backend Server
│   ├── package.json
│   ├── .env.example
│   └── src/
│       ├── index.js              # Express entry point
│       ├── routes/
│       ├── controllers/
│       ├── services/
│       ├── middleware/
│       └── utils/
└── README.md
```

## Setup Guide

### 1. Install Prerequisites..

```bash
# macOS
brew install yt-dlp ffmpeg node

# Ubuntu/Debian
sudo apt install ffmpeg
pip install yt-dlp

# Windows
pip install yt-dlp
# Download ffmpeg from https://ffmpeg.org/download.html
```

Verify installations:
```bash
yt-dlp --version
ffmpeg -version
node --version
```

### 2. Start the Backend Server

```bash
cd server

# Copy environment configuration
cp .env.example .env

# Install dependencies
npm install

# Start development server
npm run dev
```

The server starts on `http://localhost:3000`. Verify:
```bash
curl http://localhost:3000/api/health
curl http://localhost:3000/api/health/ytdlp
```

### 3. Load the Chrome Extension

1. Open Chrome and go to `chrome://extensions/`
2. Enable **Developer mode** (top-right toggle)
3. Click **Load unpacked**
4. Select the `extension/` folder
5. The YT Quick Download icon appears in your toolbar

### 4. Use It

1. Navigate to any YouTube video
2. A **"YT Download"** button appears in the action bar (left of Like)
3. Click it → quality selector modal opens
4. Select a format → download starts automatically
5. Toast notification confirms when download is complete

## API Endpoints

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/video/formats/:videoId` | Available download formats |
| HEAD | `/api/video/download/:videoId` | Lightweight probe (no download job) |
| GET | `/api/video/download/:videoId?formatId=...&type=...` | Stream download |
| GET | `/api/video/info/:videoId` | Video metadata |
| GET | `/api/video/thumbnail/:videoId` | Thumbnail URL |
| GET | `/api/video/filesize/:videoId/:formatId` | Exact resolved filesize |
| GET | `/api/health` | Server health |
| GET | `/api/health/ytdlp` | yt-dlp availability |

## Technical Details

### YouTube SPA Detection

YouTube is a Single Page Application built with Polymer. Traditional page load events don't fire on navigation. We use:

1. **`yt-navigate-finish`** — YouTube's custom event fired on every SPA navigation
2. **`popstate`** — Browser back/forward navigation
3. **`yt-page-data-updated`** — Fires when video metadata loads

This is the same mechanism YouTube's own components use internally.

### Download Flow (Stream Proxying)

We **proxy downloads through the backend** rather than sending YouTube CDN URLs directly:

1. YouTube CDN URLs expire within minutes
2. High-quality video and audio are separate streams that need merging
3. yt-dlp handles signature decryption and format selection
4. ffmpeg merges video+audio streams into a single MP4
5. The merged output is written to a temp file, then streamed to HTTP response

### Manifest V3 Service Workers

MV3 service workers can be terminated at any time by Chrome. Our approach:
- All state (history, settings) stored in `chrome.storage.local`
- Message listeners registered at top level (not inside async callbacks)
- No long-lived in-memory state (format cache is acceptable to lose)

### Dark Mode

YouTube sets `<html dark>` attribute. Our CSS uses `html[dark] .ytqd-*` selectors — zero JavaScript needed for theme switching.

## Edge Cases

| Case | Handling |
|------|----------|
| Age-restricted | yt-dlp error detected → user-friendly message |
| Live streams | Detected via format data → "Live — not downloadable" |
| Unavailable | Backend returns 404 with clear message |
| Premium-only | yt-dlp error → "Premium content" message |
| Region-blocked | yt-dlp error → "Region restricted" message |
| Playlist nav | SPA detector re-fires on each video change |
| YouTube DOM update | Minimal DOM coupling + MutationObserver re-injects |

## Configuration

### Extension Settings (via popup)
- **Default Quality** — Pre-selects/highlights preferred quality in modal
- **Backend URL** — Point to your backend server (note: non-`localhost:3000` hosts also require updating `host_permissions` in `extension/manifest.json`)

### Backend Environment (.env)
- `PORT` — Server port (default: 3000)
- `TRUST_PROXY` — Express `trust proxy` setting (default: 1)
- `API_KEY` — Optional API key required for `/api/video/*` when set (recommended in production)
- `ALLOWED_ORIGINS` — CORS whitelist
- `RATE_LIMIT_MAX` — General requests per minute (default: 30)
- `DOWNLOAD_RATE_LIMIT_MAX` — Download requests per minute (default: 10)
- `MAX_CONCURRENT_DOWNLOADS` — Max simultaneous `yt-dlp` downloads (default: 3)
- `DOWNLOAD_TIMEOUT_MS` — Subprocess timeout in ms (default: 600000)
- `MAX_DOWNLOAD_FILESIZE` — Max `yt-dlp` filesize (default: 2G)
- `YTDLP_PATH` — Custom `yt-dlp` binary path
- `FFMPEG_PATH` — Custom `ffmpeg` binary path (`--ffmpeg-location`)
- `DOWNLOAD_DIR` — Custom temp download directory (default: OS temp dir)

## Packaging for Chrome Web Store

```bash
cd extension
zip -r ../yt-quick-download.zip . -x ".*"
```

Upload `yt-quick-download.zip` to the [Chrome Developer Dashboard](https://chrome.google.com/webstore/devconsole).

## Production Deployment (Backend)

### Option 1: VPS (Recommended)
```bash
# On your VPS
git clone <repo>
cd server
npm install --production
cp .env.example .env
# Edit .env with production values
NODE_ENV=production node src/index.js
```

### Option 2: Docker
```dockerfile
FROM node:20-slim
RUN pip install yt-dlp && apt-get update && apt-get install -y ffmpeg
WORKDIR /app
COPY server/ .
RUN npm install --production
EXPOSE 3000
CMD ["node", "src/index.js"]
```

### Option 3: PM2 Process Manager
```bash
npm install -g pm2
pm2 start src/index.js --name ytqd-server
pm2 save
pm2 startup
```

## Security

- Video IDs validated server-side (`/^[a-zA-Z0-9_-]{11}$/`)
- CORS restricted to extension origin in production
- Rate limiting (30 req/min default)
- No secrets in extension code
- Input sanitization on all parameters
- Helmet security headers enabled

## Disclaimerr

This tool is intended for educational purposes and for downloading content you have the right to download. Downloading YouTube videos may violate YouTube's Terms of Service. Use responsibly.

## License

MIT
