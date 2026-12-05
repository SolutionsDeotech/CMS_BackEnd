# Deotech CMS — Hostinger Cloud Startup Deployment Guide

This guide covers deploying **CMS_BackEnd** (Node.js + Express ES Modules) and **CMS-Frontend** (React + Vite SPA) separately on **Hostinger Cloud Startup**, while keeping the existing **Render** deployment and **MongoDB Atlas** database intact.

---

## 1. Prerequisites & Compatibility Summary

- **Node.js Version**: Select **Node.js 20 LTS** or **Node.js 22 LTS** in Hostinger hPanel (`engines.node >= 20.0.0` is configured in both `package.json` files).
- **MongoDB Atlas**:
  - Do **not** create a new database; reuse your existing `MONGODB_URI`.
  - In **MongoDB Atlas → Network Access**, add your Hostinger Cloud Startup server's outbound IP address (or `0.0.0.0/0` if your Hostinger plan uses dynamic outbound IPs).
- **Render Compatibility**:
  - `CMS-Frontend/public/_redirects` and all existing Render fallback URLs remain untouched so Render continues working without changes.

---

## 2. Backend Deployment (`CMS_BackEnd` — Hostinger Managed Node.js)

### A. Create the Node.js Web App in Hostinger hPanel
1. Open **hPanel → Websites → Add Website** (or select your API subdomain, e.g. `api.yourdomain.com`) and choose **Node.js Web App**.
2. Set:
   - **Node.js version**: `22.x` (or `20.x`)
   - **Application root**: path containing `CMS_BackEnd`
   - **Entrypoint / Start command**: `npm start` (`node server.js`)
   - **Build command**: `npm run build` (or `npm install --omit=dev`)
3. **Important (`sharp` native dependency)**:
   - Never upload your Windows `node_modules` folder. Let Hostinger run `npm install` on Linux so `sharp` installs Linux x64 binaries.

### B. Configure Environment Variables
Use `CMS_BackEnd/.env.hostinger.example` as your template in **hPanel → Environment Variables**:
- **Do NOT hardcode `PORT`** if Hostinger injects it automatically (`server.js` uses `process.env.PORT || 5000`).
- Set `NODE_ENV=production` and `STRICT_DB=true`.
- Set `FRONTEND_URL` to your Hostinger frontend origin(s) (comma-separated, e.g. `https://yourdomain.com,https://www.yourdomain.com`).
- Set `PUBLIC_FRONTEND_URL=https://yourdomain.com` and `BACKEND_URL=https://api.yourdomain.com`.
- Copy your existing production `MONGODB_URI`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CRON_SECRET`, `CMS_WEBHOOK_SECRET`, and `BREVO_API_KEY` values securely in hPanel (never commit `.env`).
- **Email**: Prefer Brevo HTTPS REST API (`BREVO_API_KEY`) over raw SMTP ports in case managed hosting restricts outbound SMTP.

### C. Persistent Disk Storage for `uploads/` (CRITICAL — `hbuilds` Architecture)
Hostinger Managed Node.js Web Apps deploy into immutable versioned folders (`/home/{username}/domains/{domain}/hbuilds/versions/{build-id}/nodejs/`) and swap the `hbuilds/current` symlink on every redeploy.
- **Files stored inside `hbuilds/current/nodejs/uploads/` will NOT survive redeployments.**
- The backend now reads `UPLOAD_PATH` via `getUploadsRoot()` (`src/utils/uploadPath.js`) and runs a non-destructive write probe (`verifyUploadsStorage()`) on startup, logging a warning if the resolved path is inside `hbuilds/` or not writable.

**Required verification before going live on Hostinger:**
1. Set `UPLOAD_PATH` in Hostinger hPanel to an absolute path **outside** `hbuilds/` (e.g. `/home/{username}/domains/{domain}/uploads`).
2. Start the Node.js app and check startup logs for `[Upload Storage] Verified writable directory: ...` with **no** `hbuilds/` warning.
3. **Deployment Gate**: If the managed Node.js sandbox cannot write outside `hbuilds/` or persistence across a test redeploy cannot be verified, **do not deploy to production** until an external S3-compatible object storage provider (AWS S3, Cloudflare R2, or Backblaze B2) is configured.
4. Never delete or overwrite existing `uploads/` files during migration.

### D. Scheduled Posts & Webhook Retries (Background Daemons + Cron)
- `server.js` keeps both in-process 30-second intervals (`startWebhookRetryDaemon` and `startScheduledPostDaemon`) active for Render and active Node processes.
- Because managed Node.js processes can sleep or restart when idle, configure **Hostinger Cron Jobs** (every 1–5 minutes) for both internal endpoints:
  ```bash
  # Scheduled post publisher
  curl -s -X POST "https://api.yourdomain.com/api/v1/internal/scheduled/run" \
    -H "X-Cron-Key: YOUR_CRON_SECRET"

  # Pending webhook delivery retries
  curl -s -X POST "https://api.yourdomain.com/api/v1/internal/webhooks/retry" \
    -H "X-Cron-Key: YOUR_CRON_SECRET"
  ```
  Both endpoints are protected by `verifyCronSecret` (`crypto.timingSafeEqual`) and use atomic MongoDB lease locks to prevent duplicate execution.

### E. Verify Backend
- Health check: `GET https://api.yourdomain.com/api/v1/health` → should return `"status": "healthy"` and `"persistence": "mongodb"`.
- Swagger docs: `https://api.yourdomain.com/api-docs`.

---

## 3. Frontend Deployment (`CMS-Frontend` — Static Hosting)

### A. Build with Production API URL
Vite embeds `VITE_*` variables at **build time**. Set `VITE_API_URL` to your Hostinger backend API URL before building:

```bash
cd CMS-Frontend
npm ci
VITE_API_URL=https://api.yourdomain.com/api/v1 npm run build
```
*(On Windows PowerShell: `$env:VITE_API_URL="https://api.yourdomain.com/api/v1"; npm run build`)*

This generates `CMS-Frontend/dist/` including `dist/.htaccess` (copied from `public/.htaccess`).

### B. Upload `dist/` to Hostinger
1. Upload the **contents** of `CMS-Frontend/dist/` into your frontend domain's `public_html/` directory (via File Manager, FTP/SFTP, or Git deploy).
2. Confirm `.htaccess` is present inside `public_html/` (enable "Show hidden files" in Hostinger File Manager to verify).

### C. Verify Frontend
1. Open `https://yourdomain.com` and check browser DevTools → Network: API calls should go to `https://api.yourdomain.com/api/v1/...` with `200 OK` and no CORS errors.
2. Refresh a deep SPA route directly (e.g., `https://yourdomain.com/login` or `https://yourdomain.com/dashboard`) → should load `index.html` without a `404`.
3. Verify uploaded media images/videos/PDFs load from `https://api.yourdomain.com/uploads/...`.
