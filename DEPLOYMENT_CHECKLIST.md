# Render Deployment Checklist

## ✅ Pre-Deployment

- [ ] Node >= 18.0.0 installed locally
- [ ] Git repository ready with all code
- [ ] GitHub account created (to connect Render)
- [ ] Server code in `/server` folder with `package.json`
- [ ] All dependencies in `server/package.json` are correct
- [ ] Local testing done: `npm start` works in server folder

---

## ✅ Render Setup

### 1. Create & Deploy Server

- [ ] Create Render account at render.com
- [ ] Connect GitHub repository
- [ ] Create new "Web Service"
- [ ] Set build command: `npm install`
- [ ] Set start command: `npm start`
- [ ] Note the Render URL (example: `https://yt-quick-download-api.onrender.com`)

### 2. Configure Environment Variables

- [ ] Add `PORT=10000`
- [ ] Add `NODE_ENV=production`
- [ ] Add `TRUST_PROXY=1`
- [ ] Add `ALLOWED_ORIGINS=chrome-extension://TEMP,https://www.youtube.com`
- [ ] Add `RATE_LIMIT_WINDOW_MS=60000`
- [ ] Add `RATE_LIMIT_MAX=30`
- [ ] Add `DOWNLOAD_RATE_LIMIT_MAX=10`
- [ ] Add `API_KEY=<strong-random-secret>` (recommended for public Render instances)
- [ ] Add `LOG_LEVEL=info`

### 3. Test Server

- [ ] Wait for deployment to complete (2-3 minutes)
- [ ] Test health endpoint: `curl https://YOUR_RENDER_URL/api/health`
- [ ] Should see: `{ "status": "ok" }`

---

## ✅ Get Extension ID

- [ ] Open Chrome → `chrome://extensions/`
- [ ] Enable "Developer mode"
- [ ] Click "Load unpacked"
- [ ] Select `extension` folder
- [ ] Copy the Extension ID (long alphanumeric string)

---

## ✅ Update Render CORS

- [ ] Go back to Render dashboard
- [ ] Edit environment variable: `ALLOWED_ORIGINS`
- [ ] Change to: `chrome-extension://YOUR_EXTENSION_ID,https://youtube.com`
- [ ] Replace `YOUR_EXTENSION_ID` with actual ID
- [ ] Save and redeploy

---

## ✅ Update Extension Files

### File 1: `extension/utils/constants.js`

- [ ] Update `API_BASE_URL` to your Render URL
- [ ] Example: `API_BASE_URL: 'https://yt-quick-download-api.onrender.com/api'`

### File 2: `extension/utils/storage.js`

- [ ] Update `backendUrl` default to your Render URL
- [ ] Example: `backendUrl: 'https://yt-quick-download-api.onrender.com/api'`

### File 3: `extension/popup/popup.html`

- [ ] Update `value` and `placeholder` on `#backend-url`
- [ ] Example: `value="https://yt-quick-download-api.onrender.com/api"`

### File 4: `extension/manifest.json`

- [ ] Update `host_permissions`
- [ ] Change: `"http://localhost:3000/*"` → `"https://yt-quick-download-api.onrender.com/*"`

---

## ✅ Quick Update (Using Script)

- [ ] Make `deploy-to-render.sh` executable: `chmod +x deploy-to-render.sh`
- [ ] Run: `./deploy-to-render.sh https://your-render-url.onrender.com`
- [ ] Script updates the extension config files and `manifest.json` automatically

---

## ✅ Final Testing

### In Chrome

- [ ] Go to `chrome://extensions/`
- [ ] Click reload icon on "YT Quick Download"
- [ ] Go to any YouTube video
- [ ] Click the "YT Download" button
- [ ] Should show download options

### Check Console for Errors

- [ ] Press F12 to open DevTools
- [ ] Go to Console tab
- [ ] No red errors should appear
- [ ] Requests should go to Render URL

### Test API Calls

```bash
# Test health endpoint
curl https://YOUR_RENDER_URL/api/health

# Test formats endpoint (replace VIDEO_ID)
curl https://YOUR_RENDER_URL/api/video/formats/VIDEO_ID
```

---

## ✅ Troubleshooting

### If Download Button Doesn't Work

- [ ] Check if extension reloaded properly
- [ ] Clear extension storage: Go to `chrome://extensions/` → Details → Storage → Clear
- [ ] Reload the YouTube page

### If CORS Error Appears

- [ ] Verify extension ID matches in Render environment variable
- [ ] Make sure format is: `chrome-extension://ID`
- [ ] Redeploy Render after changing ALLOWED_ORIGINS

### If Server Shows 503

- [ ] Free tier Render spins down after 15 min inactivity
- [ ] First request takes 30 seconds to wake up
- [ ] Wait and try again

### If URLs Don't Update

- [ ] Make sure file paths are correct
- [ ] Use absolute paths when editing
- [ ] Verify you edited the right lines

---

## ✅ Production Ready

- [ ] All files updated with Render URL
- [ ] Extension works on YouTube
- [ ] CORS properly configured
- [ ] Error handling working
- [ ] Server logs look good

---

## 💡 Optional: Upgrade to Paid Tier

Benefits of upgrading from Free:

- No spin-down after 15 minutes
- Always-on uptime
- Better performance
- Custom domain support

To upgrade: Go to Render dashboard → Web Service → Settings → Change Plan

---

## 📚 Additional Resources

- Render Docs: https://render.com/docs
- Chrome Extension CORS: https://developer.chrome.com/docs/extensions/mv3/
- YouTube DL: https://github.com/yt-dlp/yt-dlp
