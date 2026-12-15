# LOAD TRACK — Toll-Plaza Vehicle Overload & Modification Enforcement System

**LOAD TRACK** is a full-stack web application designed for toll plazas to detect vehicle weight overloads and structural modifications using OpenCV + EasyOCR license plate recognition, multi-parameter sensor evaluation against RTO-certified Gross Vehicle Weight (GVW) and dimensions, automated penalty challans, SMS alerts, and an authenticated RTO Officer mobile enforcement portal.

---

## Tech Stack

- **Backend**: Python 3.12 + Flask (REST API + static file server)
- **WSGI Production Server**: Gunicorn (Linux/PaaS) / Waitress (Windows)
- **Database**: SQLAlchemy ORM (Persistent SQLite or PostgreSQL via `DATABASE_URL`)
- **OCR / Computer Vision**: OpenCV + EasyOCR (multi-variant preprocessing + position-aware Indian plate validation)
- **Frontend**: Plain HTML5 + CSS3 + Vanilla JavaScript (responsive desktop/tablet/mobile UI)
- **SMS Integration**: Twilio Python SDK (with automatic simulated console fallback when credentials are omitted)

---

## Project Structure

```text
LOAD TRACK/
├── Procfile                  # Production Gunicorn process definition
├── render.yaml               # Render.com deployment blueprint with persistent disk
├── README.md                 # Setup, hosting & database guide
├── .gitignore                # Excludes .venv, __pycache__, .env, runtime DB/uploads
├── backend/
│   ├── app.py                # Flask REST API, auth, static frontend server, admin exports
│   ├── wsgi.py               # WSGI production entrypoint (Gunicorn / Waitress)
│   ├── models.py             # SQLAlchemy schema (Vehicle, Scan, Challan, Officer, OfficerNotification)
│   ├── ocr.py                # OpenCV preprocessing + EasyOCR plate recognition engine
│   ├── classifier.py         # GVW load classification helper
│   ├── composite_score.py    # 6-parameter composite deviation scoring & classification
│   ├── challan_engine.py     # Offense escalation, fine calculation & SMS trigger
│   ├── sms.py                # Twilio SDK integration & simulated fallback
│   ├── seed_data.py          # Initial dataset seeder (18 trucks, 4 RTO officers, 5 demo scans)
│   ├── requirements.txt      # Cross-platform Python dependencies
│   ├── .env.example          # Environment variable template (no real secrets)
│   ├── sensors/              # Auxiliary sensor simulation modules (axles, LiDAR, IR height, clearance, CNN)
│   ├── sample_images/        # 18 sample commercial truck license plate images
│   └── uploads/              # Persistent uploaded image storage
└── frontend/
    ├── config.js             # Configurable API base URL for same-origin or split hosting
    ├── index.html            # Responsive 4-tab Toll Operator & Enforcement Dashboard
    ├── style.css             # Industrial highway UI + mobile/tablet breakpoints
    ├── app.js                # Frontend API client & interactive UI logic
    └── rto-app/              # Mobile-first RTO Officer Inspection Portal
        ├── index.html
        ├── rto.css
        └── rto.js
```

---

## Local Setup & Execution

### 1. Create Virtual Environment & Install Dependencies
```bash
cd "LOAD TRACK"
python -m venv .venv
# Windows PowerShell:
.\.venv\Scripts\Activate.ps1
# Linux / macOS:
# source .venv/bin/activate

pip install -r backend/requirements.txt
```

### 2. Configure Environment Variables
Copy `backend/.env.example` to `backend/.env` and set `SECRET_KEY` and `ADMIN_PASSWORD`:
```bash
cp backend/.env.example backend/.env
```
For local development without HTTPS, set `SESSION_COOKIE_SECURE=false`.

### 3. Seed the Database (Initial Dataset)
Run once to create `backend/loadtrack.db` and populate the 18 vehicles, 4 RTO officers, and 5 initial demo scans:
```bash
python backend/seed_data.py
```
> Seeded demo RTO officer accounts use badge IDs `RTO-MH04-101`, `RTO-MH07-102`, `RTO-MH12-103`, `RTO-PB10-104` (password set by `SEED_OFFICER_PASSWORD`, defaulting to `password123` for local demo setup).

### 4. Run the Server
**Development / Local run:**
```bash
python backend/app.py
```
**Production-style WSGI run (Windows):**
```bash
python backend/wsgi.py
```
**Production WSGI run (Linux/macOS):**
```bash
gunicorn --chdir backend --bind 0.0.0.0:5000 --workers 1 --threads 4 --timeout 120 wsgi:app
```

Open:
- Main Dashboard: `http://localhost:5000/`
- RTO Officer App: `http://localhost:5000/rto-app/`
- Admin Live Scan Log: `http://localhost:5000/admin`

---

## Production Hosting Guide

### Why InfinityFree Cannot Run the Backend
**InfinityFree** only provides static file hosting and PHP/MySQL shared hosting. It does **not** support Python WSGI processes (`gunicorn`/`waitress`), persistent background servers, OpenCV, or PyTorch/EasyOCR.
- You **can** host the static `frontend/` folder on InfinityFree (or Vercel / Netlify / Cloudflare Pages), **only if** the Python Flask `backend/` is hosted on a Python-compatible provider and `frontend/config.js` points to the backend URL.
- Recommended full-stack Python hosting providers:
  1. **Render** (`render.yaml` included): Supports Python + Gunicorn, managed PostgreSQL, and Persistent Disks (`/var/data`) for SQLite, uploads, and cached EasyOCR weights. Choose a plan with >= 2 GB RAM for PyTorch/EasyOCR.
  2. **Railway** or **Fly.io**: Docker/Nixpacks Python hosting with persistent volumes and managed PostgreSQL.
  3. **VPS (Ubuntu + Nginx + Gunicorn + systemd)**: Full control over CPU/RAM and local disk persistence.

### Single-Origin Deployment (Recommended — e.g., Render via `render.yaml`)
1. Push the clean repository (without `.env`, `.venv`, or `__pycache__`) to GitHub.
2. Create a new Blueprint / Web Service on Render using `render.yaml` (attaches a 2 GB persistent disk at `/var/data`).
3. Set environment variables in the Render dashboard:
   - `FLASK_ENV=production`
   - `FLASK_DEBUG=false`
   - `SECRET_KEY` (auto-generated or 64-char random hex)
   - `ADMIN_PASSWORD` (strong password for `/admin`)
   - `DATA_DIR=/var/data`
   - `UPLOAD_FOLDER=/var/data/uploads`
   - `EASYOCR_MODULE_PATH=/var/data/easyocr`
   - `SESSION_COOKIE_SECURE=true`
   - `AUTO_SEED=true` (seeds only if DB is empty; safe across restarts)
   - Optional: `TWILIO_SID`, `TWILIO_AUTH_TOKEN`, `TWILIO_FROM_NUMBER`
4. Verify deployment via `GET https://<your-domain>/api/health`.

### Split Frontend + Backend Hosting (Optional)
If hosting `frontend/` separately on **Vercel / Netlify / Cloudflare Pages / InfinityFree**:
1. Deploy `backend/` on Render/Railway/VPS and set `CORS_ORIGINS=https://your-frontend-domain.com` and `SESSION_COOKIE_SAMESITE=None`, `SESSION_COOKIE_SECURE=true`.
2. Edit `frontend/config.js`:
   ```javascript
   window.LOADTRACK_API_BASE = 'https://your-backend-domain.onrender.com';
   ```
3. Upload/deploy the `frontend/` directory to your static host.

---

## Database Deployment Instructions

- **Option A — Persistent SQLite (Included `render.yaml` setup)**:
  - Set `DATA_DIR=/var/data` (mounted persistent volume) and leave `DATABASE_URL` empty.
  - SQLite file is persisted at `/var/data/loadtrack.db` and survives restarts/redeploys.
- **Option B — Managed PostgreSQL (Recommended for multi-worker scaling)**:
  - Provision PostgreSQL on Render/Railway/Supabase and set `DATABASE_URL=postgresql://user:pass@host:5432/dbname`.
  - Run `python backend/seed_data.py` once (or set `AUTO_SEED=true` on initial deploy) to create tables and seed the 18 vehicles and 4 officers.
  - Note: Uploaded plate images still require a persistent disk (`UPLOAD_FOLDER=/var/data/uploads`).

---

## REST API Endpoints

| Endpoint | Method | Auth | Description |
| :--- | :--- | :--- | :--- |
| `/api/health` | `GET` | Public | Database & service health check |
| `/api/scan` | `POST` | Public | Image upload / sample + weighbridge weight -> OCR, vehicle match, 6-D sensor scoring, challan & SMS |
| `/api/scans` | `GET` | Public | List recent scans |
| `/api/scan/<id>/recheck` | `POST` | Public | Flag scan for RTO manual inspection |
| `/api/vehicles` | `GET` / `POST` | Public | List/search registered vehicles or register a new vehicle |
| `/api/vehicles/<plate>` | `GET` / `PUT` | Public | Fetch vehicle dossier or update vehicle specs |
| `/api/challans` | `GET` | Public | List challans (optional `?status=`) |
| `/api/challans/<id>/verify` | `POST` | Public | Verify challan from Enforcement Registry |
| `/api/officer/login` | `POST` | Public | Authenticate RTO Officer (cookie + signed Bearer token) |
| `/api/officer/me` | `GET` | Officer | Fetch authenticated officer profile |
| `/api/officer/logout` | `POST` | Public | End officer session |
| `/api/officer/notifications` | `GET` | Officer | Fetch notifications for authenticated officer |
| `/api/officer/notifications/<id>/read` | `POST` | Officer | Mark notification read |
| `/api/officer/inspections/<id>` | `GET` | Officer | Fetch inspection dossier & comparison images |
| `/api/officer/inspections/<id>/verify` | `POST` | Officer | Confirm violation & verify challan |
| `/api/officer/inspections/<id>/dismiss` | `POST` | Officer | Dismiss false positive & revert violation count |
| `/api/officer/history` | `GET` | Officer | Fetch officer's processed inspections |
| `/api/stats` | `GET` | Public | UTC-aligned daily scan, overload, challan & seizure stats |
| `/admin` | `GET`/`POST` | Admin | Live scan log + `.xlsx`/`.csv` export |
