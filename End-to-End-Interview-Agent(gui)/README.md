# Institute AI — Proctored End-to-End Interview & Placement Portal (GUI)

A full-stack, multi-role **AI Placement & Adaptive Technical Interview Platform** built with **FastAPI**, **Google Gemini AI**, **MediaPipe Computer Vision**, **PostgreSQL / SQLite**, and a modular **Vanilla ES-Module Web UI** (no frontend build step required).

---

## Operation Modes (`PORTAL_OPERATION_MODE`)

Control the entire portal behavior from a single environment variable in `.env` (`PORTAL_OPERATION_MODE`):

### 1. Public Automatic AI Mode (`PORTAL_OPERATION_MODE=automatic` — Default for Public Deployment)
Designed for self-serve public cloud deployments where candidates can register and complete end-to-end assessments with **zero manual administrator intervention**:
- **Admin Console Locked & Hidden:** The Administrator login card, switcher, routes, and `/api/admin/*` endpoints are disabled (`HTTP 403`) on public deployments.
- **10 Pre-Seeded Categorized Roles:** Clean startup automatically seeds **10 roles across diverse engineering, AI/ML, cloud, security, and academic tracks**:
  - **4 One-Time Attempt Tracks:** Strictly **1 application/interview per candidate** account.
  - **6 Unlimited Retake Tracks:** Candidates may apply & retake repeatedly while preserving **every past application and scorecard**.
- **Stage-1 Automatic Resume Cutoff (`AUTO_RESUME_MIN_FIT=40`):** Submitting an application triggers AI resume-vs-JD alignment immediately:
  - **`>= 40%` fit:** Auto-approves and generates an instant open interview pass (`APPLICATION_APPROVED` email sent).
  - **`< 40%` fit:** Marks `STAGE1_REJECTED_AUTO` with gap notes and emails `STAGE1_BELOW_CUTOFF` feedback.
- **Automatic Final Scoring & Pass Cutoff (`PASS_SCORE_CUTOFF=65`):** Upon completing (or flagging) the proctored interview:
  - Scores `>= 65%` release immediately as **`Selected`** (passed); scores `< 65%` release as **`Not Selected`**; proctoring terminations release as **`Flagged (Disqualified)`**.
  - Results unlock instantly inside the candidate's portal and dispatch `RESULTS_RELEASED` via email without modifying shared role availability.

### 2. Self-Hosted Manual Administrator Mode (`PORTAL_OPERATION_MODE=manual` — Complete Local Control)
Want full Administrator control to create custom roles, manually approve candidates, schedule timed interview panels, inspect video breach timelines, and run your own completely isolated system?
1. **Download / Clone All Repository Files** (both backend Python code & `frontend/` files).
2. **Initialize `.env`** from `.env.example`, set **`PORTAL_OPERATION_MODE=manual`**, add your own **`GEMINI_API_KEY`**, email credentials, **`DATABASE_URL`** (optional; falls back to SQLite), and your private **`ADMIN_EMAIL`** + **`ADMIN_INITIAL_PASSWORD`**.
3. **Run Both Frontend & Backend Together Locally** (`python server.py` serves FastAPI + `frontend/` on `http://localhost:3000`, keeping your data and admin console 100% separate from any public hosted site).
4. Unlock full **Administrator Console** features: Create custom One-Time or Unlimited roles, filter candidates by Resume Fit %, allocate conflict-free Untimed/Timed slots, review mid-test identity verification holds, scrub clickable breach dots on white-bar video replays, and batch-dispatch hiring results.

---

## Quick Start & Installation

### Prerequisites
- **Python 3.10+**
- **Chrome / Microsoft Edge** (recommended for WebRTC webcam/mic capture, Fullscreen Proctoring, and Web Speech STT/TTS)
- Optional: **PostgreSQL** (automatically falls back to local SQLite `institute_ai_interview.db` if PostgreSQL is offline)
- Optional: **Node.js** (for syntax validation or `npm run dev`)

### Setup & Run
```powershell
cd "End-to-End-Interview-Agent(gui)"
cp .env.example .env        # On Windows PowerShell: Copy-Item .env.example .env
pip install -r requirements.txt
python server.py
```
Open **`http://localhost:3000`** (or the custom `PORT` in `.env`).

> **Fast Split Local Mode (Independent Frontend & Backend Control):**
> To restart or stop `server.py` cleanly without interrupting the frontend:
> - Terminal 1 (Backend API on `:3000`): `npm run backend` *(or `python server.py`)*
> - Terminal 2 (Static Frontend on `:5173`): `npm run frontend` *(auto-routes `/api/*` requests to `http://localhost:3000` via `runtime-config.js`)*
> - Hot reload when editing Python files: `npm run dev` *(or set `UVICORN_RELOAD=true` in `.env`)*.

---

## External Database Setup (Recommended for Deployment)

| Database Provider | Free Storage Limit | Idle / Pause Behavior | Notes |
| :--- | :--- | :--- | :--- |
| **Neon (PostgreSQL) — Recommended** | **1 GB per project** (`100` CU-hrs/mo) | Scales to zero after 5 min idle; **no 7-day freeze** | Fast wake-up (`_run_pg` auto-reconnects transparently); set `MAX_STORAGE_MB=1024`. |
| **Supabase (PostgreSQL)** | **500 MB database** (+ 1 GB file bucket) | Free projects **pause after 1 week** of inactivity | Works seamlessly with `schema.sql`; set `MAX_STORAGE_MB=500`. |
| **Local SQLite (Default Offline)** | Local disk (`institute_ai_interview.db`) | Always ready (`< 5 ms` boot) | Leave `DATABASE_URL=` blank in `.env` during local development. |

### How to Connect Neon PostgreSQL in 3 Steps
1. Create a free project on [Neon](https://neon.tech) and copy your **Connection string** (`postgresql://user:password@ep-....neon.tech/neondb?sslmode=require`).
2. Paste it into `.env` (or your Render/Railway environment variables) as `DATABASE_URL=...`.
3. Boot `python server.py` — tables (`schema.sql` + `portal_kv_store` + `interview_videos`) auto-initialize automatically and seed the 10 roles on first boot.

---

## Environment Keys & Configuration (`.env`)

Copy `.env.example` to `.env` and initialize these keys:

### A. Operation Mode & Screening Cutoffs
| Key | Default | Purpose |
| :--- | :--- | :--- |
| `PORTAL_OPERATION_MODE` | `automatic` | `automatic` (self-serve public AI flow, admin locked) or `manual` (full self-hosted admin approval & selection console). |
| `AUTO_RESUME_MIN_FIT` | `40` | Stage-1 minimum resume-to-role match % required to auto-unlock the interview in `automatic` mode. |
| `PASS_SCORE_CUTOFF` | `65` | Combined final score % threshold (`0–100`) required to earn **Selected / Passed** status. |

### B. AI Interview & Resume Scoring
| Key | Purpose | Notes |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Primary Google Gemini API key | Powers JD/Resume alignment, dynamic interview follow-ups, audio transcription, coding review, and rubric evaluation. |
| `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3` | Optional fallback keys | Rotated automatically by `src/gemini_client.py` on rate/quota errors (`HTTP 429/401/403`). |
| `GEMINI_MODEL_NAME` | Gemini model ID | Default `gemini-2.5-flash` (see `.env.example`). |

### C. Database, Server & Storage
| Key | Default / Format | Purpose |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/institute_ai_interview` | Auto-creates schema from `schema.sql`; seamlessly uses SQLite (`institute_ai_interview.db`) when PostgreSQL is unavailable. |
| `PORT` | `3000` | Port bound by `server.py`. |
| `PORTAL_PUBLIC_URL` | `http://localhost:3000` | Public base URL embedded in email verification links and notification CTAs. |
| `MAX_STORAGE_MB` | `1024` | Media + state storage budget enforced before video uploads. |
| `STORAGE_WARN_THRESHOLD_PCT` | `80` | Admin storage warning bar threshold. |

### D. Administrator Credentials & Google OAuth
| Key | Default / Notes | Purpose |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | `admin@institute.edu.in` | Initial Admin login email when `PORTAL_OPERATION_MODE=manual`. |
| `ADMIN_INITIAL_PASSWORD` | `Admin@2026` | Initial Admin password (hashed via PBKDF2-SHA256 in state). |
| `GOOGLE_CLIENT_ID` | Optional (`*.apps.googleusercontent.com`) | Enables Google Identity Services on **Continue with Google**. |

### E. Transactional Email Delivery
Configure **one** provider in `.env` (otherwise previews save locally to `email_logs/` and the in-app **Email Inbox**):
- **Brevo HTTP API (Recommended):** `EMAIL_PROVIDER=auto` (or `brevo_api`), `BREVO_API_KEY=...`, `SMTP_SENDER_EMAIL=...`, `EMAIL_BRAND_NAME=...`
- **SMTP Relay:** `EMAIL_PROVIDER=smtp`, `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`, `SMTP_USERNAME=...`, `SMTP_PASSWORD=...`, `SMTP_SENDER_EMAIL=...`
- **Gmail SMTP:** `EMAIL_PROVIDER=gmail`, `GMAIL_SENDER_EMAIL=...`, `GMAIL_APP_PASSWORD=<16-char Google App Password>`

---

## Candidate Proctoring & Scoring Rules
Candidates see clear instructions inside **Open Roles**, the **Interview Studio**, and **Onboarding Step 2**:
- **Stage-1 Fit Cutoff (`40%`):** Resume & skills alignment `>= 40%` unlocks the interview in automatic mode.
- **One-Time vs Unlimited Tracks:** Clearly badged on every role card (`One-Time Attempt` locks after 1 application; `Unlimited` permits retakes while saving every attempt separately).
- **Camera Turn-Away / Blocked Lens (`1:00` Continuous Timer):** Leaving the camera frame, turning away, covering the lens, multiple faces, or phone detection starts a continuous 60-second timer that auto-submits the attempt as flagged if uninterrupted.
- **Fullscreen & Tab-Switch Strikes (`5` Strikes Lockout):** Leaving fullscreen or switching browser tabs/windows issues a strike (`5` strikes = immediate flagged disqualification).
- **Passing Cutoff (`65%` Combined Score):** Final score `>= 65%` earns **Selected**; `< 65%` earns **Not Selected**.

---

## Deploying Split Frontend + Python Backend
1. Host `server.py` + `models/*.tflite` + `requirements.txt` on a Python container host (**Render**, **Railway**, **Koyeb**, or **Hugging Face Spaces**) with `PORTAL_OPERATION_MODE=automatic`, your **Neon** `DATABASE_URL`, and `GEMINI_API_KEY` + email secrets.
2. Either let FastAPI serve `frontend/` from the same origin, OR deploy `frontend/` to **Cloudflare Pages / Vercel / Netlify** for sub-100ms static CDN delivery and set `window.PORTAL_API_BASE` inside [`frontend/js/runtime-config.js`](./frontend/js/runtime-config.js) to your backend HTTPS URL.
3. For manual recruiter-controlled drives, keep a local copy configured with `PORTAL_OPERATION_MODE=manual` so public visitors never see or access Administrator tools.

---

## Architecture Modules
- **Backend (`Python` / `FastAPI`):** [`server.py`](./server.py), [`models/schemas.py`](./models/schemas.py), [`src/config.py`](./src/config.py), [`src/database.py`](./src/database.py), [`src/gemini_client.py`](./src/gemini_client.py), [`src/vision_proctor.py`](./src/vision_proctor.py), [`src/stage1_2_pipeline.py`](./src/stage1_2_pipeline.py), [`src/email_service.py`](./src/email_service.py).
- **Frontend (`Vanilla ES Modules`):** [`frontend/index.html`](./frontend/index.html), partials (`auth.html`, `candidate.html`, `admin.html`, `modals.html`), modular CSS (`tokens.css`, `base.css`, `auth.css`, `portal.css`, `studio.css`, `modals.css`), and ES modules (`main.js`, `router.js`, `state.js`, `api.js`, `auth.js`, `candidate.js`, `interview.js`, `admin.js`, `utils.js`, `config.js`, `runtime-config.js`).
