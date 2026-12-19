# YT Quick Download - Render Deployment Guide

Complete setup guide for deploying your server on Render and configuring your Chrome extension to work with it.

---

## PART 1: DEPLOY SERVER TO RENDER

### Step 1: Create Render Account

1. Go to [render.com](https://render.com)
2. Sign up / Sign in
3. Create new project or use existing one

### Step 2: Create New Web Service

1. Click **"New +"** → Select **"Web Service"**
2. Connect your GitHub repository (or use Public Git repo)
    - Repository URL: `https://github.com/your-username/YT-Quick-Download.git`
3. Click **"Connect"**

### Step 3: Configure Web Service

- **Name**: `yt-quick-download-api` (or your preferred name)
- **Environment**: `Docker` (required so `yt-dlp` and `ffmpeg` are installed via `server/Dockerfile`)
- **Root Directory**: `server`
- **Plan**: Free (or paid if needed)

### Step 4: Add Environment Variables

Click **"Advanced"** → **"Add Environment Variable"**

Add these variables:

```
PORT=10000
NODE_ENV=production
TRUST_PROXY=1
ALLOWED_ORIGINS=chrome-extension://YOUR_EXTENSION_ID,https://www.youtube.com
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX=30
DOWNLOAD_RATE_LIMIT_MAX=10
API_KEY=your-random-secret
LOG_LEVEL=info
```

⚠️ **Important**: Replace `YOUR_EXTENSION_ID` with your actual Chrome extension ID (see Part 2, Step 1)

### Step 5: Deploy

1. Click **"Create Web Service"**
2. Wait for deployment (should take 2-3 minutes)
3. Once deployed, you'll get a URL like: `https://yt-quick-download-api.onrender.com`
4. Save this URL - you'll need it for the extension

### Step 6: Test Server Deployment

```bash
curl https://yt-quick-download-api.onrender.com/api/health
```

Should return: `{ "status": "ok", "timestamp": "..." }`

---

## PART 2: GET YOUR EXTENSION ID

### Step 1: Load Extension in Chrome

1. Open Chrome → Go to `chrome://extensions/`
2. Enable **"Developer mode"** (top right)
3. Click **"Load unpacked"**
4. Select the `extension/` folder inside your cloned `YT-Quick-Download` repository
5. Your extension appears with an **ID** (e.g., `jkdhalskdjhalsdhajlkshd`)

**Copy this ID** - you need it for CORS configuration

---

## PART 3: UPDATE EXTENSION FOR RENDER

Replace `http://localhost:3000/api` with your Render URL (or run `./deploy-to-render.sh https://yt-quick-download-api.onrender.com`):

### File 1: `extension/utils/constants.js`

```javascript
API_BASE_URL: 'https://yt-quick-download-api.onrender.com/api',
```

### File 2: `extension/utils/storage.js`

```javascript
backendUrl: 'https://yt-quick-download-api.onrender.com/api',
```

### File 3: `extension/popup/popup.html`

```html
<input
    type="text"
    id="backend-url"
    value="https://yt-quick-download-api.onrender.com/api"
    placeholder="https://yt-quick-download-api.onrender.com/api"
/>
```

### File 4: `extension/manifest.json`

```json
"host_permissions": ["*://*.youtube.com/*", "https://yt-quick-download-api.onrender.com/*"],
```

---

## PART 4: UPDATE SERVER CORS CONFIGURATION

Your `.env` on Render should have:

```
ALLOWED_ORIGINS=chrome-extension://jkdhalskdjhalsdhajlkshd,https://www.youtube.com
```

Replace `jkdhalskdjhalsdhajlkshd` with your actual extension ID.

⚠️ **Make sure this matches the environment variable you set on Render!**

---

## PART 5: RELOAD & TEST

### Step 1: Reload Extension

1. Go to `chrome://extensions/`
2. Click the **reload icon** for "YT Quick Download"

### Step 2: Test the Extension

1. Go to any YouTube video
2. You should see the **"YT Download"** button
3. Click it and verify it works

### Step 3: Verify Network Requests

1. Open Chrome DevTools (F12)
2. Go to **Console** tab
3. Look for any network errors
4. Requests should go to `https://yt-quick-download-api.onrender.com/api/...`

---

## QUICK REFERENCE: FILE CHANGES

| File | Old Value | New Value |
| --- | --- | --- |
| `utils/constants.js` | `http://localhost:3000/api` | `https://yt-quick-download-api.onrender.com/api` |
| `utils/storage.js` | `http://localhost:3000/api` | `https://yt-quick-download-api.onrender.com/api` |
| `popup/popup.html` | `http://localhost:3000/api` | `https://yt-quick-download-api.onrender.com/api` |
| `manifest.json` | `http://localhost:3000/*` | `https://yt-quick-download-api.onrender.com/*` |

---

## TROUBLESHOOTING

### 1. CORS Error

**Error**: `Access to XMLHttpRequest blocked by CORS policy`

- ✅ Make sure extension ID is in `ALLOWED_ORIGINS` on Render
- ✅ Extension ID should be `chrome-extension://YOUR_ID`
- ✅ Check .env on Render has the correct value

### 2. Extension Can't Find Server

**Error**: `fetch failed` or `net::ERR_NAME_NOT_RESOLVED`

- ✅ Verify all 5 files have the correct Render URL
- ✅ Check Render URL is correct and matches exactly
- ✅ Reload the extension after making changes

### 3. 503 Error from Render

**Error**: `Service Unavailable`

- ✅ Server might be spinning up (takes 30 seconds on free tier)
- ✅ Wait a few moments and try again
- ✅ Check server logs on Render dashboard

### 4. Rate Limiting Issues

**Error**: `429 Too Many Requests`

- ✅ Default is 30 requests per 60 seconds
- ✅ Increase `RATE_LIMIT_MAX` on Render if needed

---

## OPTIONAL: CUSTOM DOMAIN

If you want a custom domain (e.g., `api.yourdomain.com`):

1. Go to your Render Web Service
2. Click **"Settings"** → **"Custom Domains"**
3. Add your domain
4. Follow DNS setup instructions
5. Update extension files with new domain

---

## KEEP IN MIND

1. **Free Tier Spin-Down**: Render free tier spins down after 15 minutes of inactivity
    - First request after spin-down takes 30 seconds
    - Upgrade to paid tier to avoid this

2. **Environment Variables**: Any changes to `.env` on Render require redeploying

3. **Extension ID Changes**: If you need to reinstall the extension:
    - You'll get a new extension ID
    - Update CORS configuration on Render
    - Update manifest.json

4. **SSL Certificate**: All communication is HTTPS (secure by default on Render)

---

## NEXT STEPS

After deployment:

- ✅ Test with multiple YouTube videos
- ✅ Check browser console for errors
- ✅ Monitor Render logs for server issues
- ✅ Consider upgrading to paid tier for production
