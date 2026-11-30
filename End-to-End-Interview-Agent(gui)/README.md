# Institute AI — Proctored End-to-End Interview & Placement Portal (GUI)

A full-stack, multi-role **AI Placement & Adaptive Technical Interview Platform** built with **FastAPI**, **Google Gemini AI**, **MediaPipe Computer Vision**, **PostgreSQL / SQLite**, and a modular **Vanilla ES-Module Web UI** (no frontend build step required).

---

## 1. Quick Start & Dependencies

### Prerequisites
- **Python 3.10+**
- **Chrome / Microsoft Edge** (recommended for WebRTC webcam/microphone capture, Fullscreen Proctoring, and Web Speech STT/TTS)
- Optional: **PostgreSQL** (automatically falls back to local SQLite `institute_ai_interview.db` if PostgreSQL is not running)
- Optional: **Node.js** (only needed if running `npm run nodemon` or syntax checks; the web UI runs natively as browser ES modules)

### Install & Run
```powershell
cd "End-to-End-Interview-Agent(gui)"
cp .env.example .env        # On Windows PowerShell: Copy-Item .env.example .env
pip install -r requirements.txt
python server.py
```
Then open: **`http://localhost:3000`** (or the custom `PORT` configured in `.env`).

> Notice: `package.json` also provides `npm start` (`python server.py`) and `npm run dev` (`uvicorn` hot-reload). Static CSS/JS files are served directly by FastAPI with zero Node bundling required.

---

## 2. Environment Keys & Configuration (`.env`)

Copy `.env.example` to `.env` and initialize the following keys before running the full pipeline:

### A. AI Interview & Resume Scoring (Required for Live LLM Mode)
| Key | Purpose | Notes |
| :--- | :--- | :--- |
| `GEMINI_API_KEY` | Primary Google Gemini API key | Powers JD/Resume alignment, dynamic interview follow-ups, audio transcription, coding review, and final rubric scoring. |
| `GEMINI_API_KEY_2`, `GEMINI_API_KEY_3` | Optional fallback Gemini keys | Automatically rotated by `src/gemini_client.py` on quota/rate limits (`HTTP 429/401/403`). |
| `GEMINI_MODEL_NAME` | Gemini model ID | Example: `gemini-2.5-flash` (see `.env.example`). |

### B. Database & Server Settings
| Key | Default / Format | Purpose |
| :--- | :--- | :--- |
| `DATABASE_URL` | `postgresql://postgres:postgres@localhost:5432/institute_ai_interview` | Auto-creates schema from `schema.sql` on startup; falls back seamlessly to local `institute_ai_interview.db` SQLite if offline. |
| `PORT` | `3000` | Port bound by `server.py` (`http://localhost:3000`). |
| `PORTAL_PUBLIC_URL` | `http://localhost:3000` | Fallback base link placed inside transactional emails when request origin isn't passed. |
| `MAX_STORAGE_MB` | `1024` | Media + state storage cap enforced before video uploads. |
| `STORAGE_WARN_THRESHOLD_PCT` | `80` | Admin storage alert threshold percentage. |

### C. Administrator Bootstrap & Google OAuth
| Key | Default / Notes | Purpose |
| :--- | :--- | :--- |
| `ADMIN_EMAIL` | `admin@institute.edu.in` | Initial Administrator login email. |
| `ADMIN_INITIAL_PASSWORD` | `Admin@2026` | Bootstrap Administrator password (stored as PBKDF2-SHA256 hash once changed in Security Settings). |
| `GOOGLE_CLIENT_ID` | Optional (`*.apps.googleusercontent.com`) | Enables the official Google Identity Services popup on **Continue with Google**. |

### D. Automated Email Delivery (Anti-Bot Verification + Lifecycle Emails)
Set **one** of these providers in `.env` (or leave empty to inspect HTML previews locally inside `email_logs/` and the in-app Email Inbox):

1. **Brevo Transactional HTTP API (Recommended — 300 free emails/day over HTTPS):**
   - `EMAIL_PROVIDER=auto` (or `brevo_api`)
   - `BREVO_API_KEY=xkeysib-...`
   - `SMTP_SENDER_EMAIL=your_verified_sender@domain.com`
   - `EMAIL_BRAND_NAME=Institute AI Placement Team`
2. **SMTP Relay (Brevo `smtp-relay.brevo.com:587` / Mailjet / SMTP2GO):**
   - `EMAIL_PROVIDER=smtp`
   - `SMTP_HOST=smtp-relay.brevo.com`, `SMTP_PORT=587`
   - `SMTP_USERNAME=...`, `SMTP_PASSWORD=...`, `SMTP_SENDER_EMAIL=...`
   - *Tip:* If using a `@gmail.com` address as `SMTP_SENDER_EMAIL` over an external SMTP relay, verify that sender inside Brevo Senders **and** check Spam/Promotions—or use Gmail App Password below for direct Google-signed Primary Inbox placement.
3. **Gmail SMTP:**
   - `EMAIL_PROVIDER=gmail`
   - `GMAIL_SENDER_EMAIL=youraddress@gmail.com`
   - `GMAIL_APP_PASSWORD=<16-char Google App Password>`

---

## 3. Default Logins & Access Credentials

- **Administrator Console:**
  - Switch top toggle on the Sign-In card to **Administrator**
  - **Email:** `admin@institute.edu.in` *(or your `.env` `ADMIN_EMAIL`)*
  - **Password:** `Admin@2026` *(or your `.env` `ADMIN_INITIAL_PASSWORD` until updated)*
- **Candidate Accounts:**
  - Click **Candidate → Sign Up** (Full Name, Email Address, Password ≥ 6 chars) or **Continue with Google**.
  - **Mandatory Email Ownership Gate:** New registrations cannot log in until verified. Clicking **Verify Email & Activate Account** in the verification email opens a clean white-screen confirmation popup (`Welcome, <Name>!`) and automatically redirects back to your logged-in workspace in **5 seconds**.

---

## 4. How to Simulate the Complete End-to-End Pipeline

Follow these steps locally (or across two browser windows — one **Administrator** window and one **Candidate** window — which sync live via `BroadcastChannel` + backend API):

1. **Publish a Hiring Role (Admin):**
   - Sign in as **Administrator** → **Create Role**.
   - Enter Role Title, Category, Skills, Difficulty Track (`Beginner`, `Medium`, or `Advanced`), internal target question count, optional Coding Challenge, and choose **Untimed** or **Timed Window**.
2. **Register, Verify Email & Apply (Candidate):**
   - In a second window/incognito tab, sign up as a **Candidate** with a real reachable email (or use the local verification preview button if running in Outbox mode without mail creds).
   - Click the verification link in your email → observe the white-screen welcome popup → wait 5 seconds for automatic redirect into the portal.
   - Go to **Open Roles**, preview a role card, click **Apply**, upload a PDF/DOCX/TXT resume (parsed via `pypdf` / `python-docx`), capture/upload a clear webcam face photo (used for live biometric matching), and submit.
   - Backend runs **Stage-1 AI Resume vs JD Alignment** and dispatches an `APPLICATION_SUBMITTED` email.
3. **Filter Queue & Allocate Assessment Slots (Admin):**
   - Open **Verification**.
   - Use the **Role** and **Queue Filter** dropdowns (`All Actionable`, `First-Time Pending`, `Identity Re-Verification`, `Approved & Passes`).
   - Drag the **Min Fit %** slider (e.g., `50%` → `75%`) to filter cards dynamically on screen.
   - Click **Approve Pass** individually, or select **Untimed** / **Timed Slots** and click **Approve Qualifying** / **Set Timed Slots...** (conflict-free scheduler enforces max 15 interviews/day and emails confirmation tickets).
4. **Biometric Onboarding, Voice Interview & Coding Assessment (Candidate):**
   - Open **My Applications** or **Interview Studio** → click **Launch Interview**.
   - Complete the 4-slide calibration & live webcam **MediaPipe BlazeFace + EfficientDet** verification check (if identity fails or faces mismatch mid-test, the candidate is routed back to **Identity Re-Verification** and notified via email so Admin can grant a new attempt).
   - Answer Gemini's spoken technical & follow-up questions in locked Fullscreen (10:00 cap); complete the live **Coding IDE** step (records keystroke replay frames).
   - Unified webcam + audio `.webm` video and milestone/violation timestamps (`atSec`) upload automatically to PostgreSQL/SQLite.
5. **Close Applications, Inspect White-Bar Video Replay & Dispatch Selection Emails (Admin):**
   - Open **Running Roles** → click **End Applications** (`End Now (Await Results)` closes new applications immediately with zero 3-day restriction).
   - Go to **Results & Selection** (`Reports`), pick a role from the dropdown (or click its role block):
     - Adjust the **Min Score** bar (default `80%`) and check candidates to mark **`Selected`**.
     - Click any student row to open their detail popup: inspect tab switches, proctoring counters, coding replay, and the **white-control-bar interview video player** featuring clickable **red breach dots**, **green milestone dots**, `Next Breach →`, and instant silence/cleanup on clicking **Done**.
     - Click **Send Selected & Consoling Results** to mark selected vs non-selected applicants, finalize the cycle into **Completed Drives**, and dispatch tailored congratulatory offers and empathetic firm-style rejection emails automatically.

---

## 5. Architecture Highlights

- **Backend Entry & Modules:** [`server.py`](./server.py), [`models/schemas.py`](./models/schemas.py), [`src/database.py`](./src/database.py), [`src/gemini_client.py`](./src/gemini_client.py), [`src/vision_proctor.py`](./src/vision_proctor.py), [`src/stage1_2_pipeline.py`](./src/stage1_2_pipeline.py), [`src/email_service.py`](./src/email_service.py).
- **Modular Frontend:** [`frontend/index.html`](./frontend/index.html), partials (`auth.html`, `candidate.html`, `admin.html`, `modals.html`), CSS (`tokens.css`, `base.css`, `auth.css`, `portal.css`, `studio.css`, `modals.css`), and ES modules (`main.js`, `router.js`, `state.js`, `api.js`, `auth.js`, `candidate.js`, `interview.js`, `admin.js`, `utils.js`, `config.js`, `runtime-config.js`).

---

## 6. Cloud Deployment & Automation Roadmap (Zero Laptop Server Needed)

To run this publicly without leaving your local machine running or manually approving every application:

1. **Containerized Cloud Backend + Persistent DB & Media:**
   - Package `server.py` + `models/*.tflite` into a lightweight **Docker** image deployed on **Render**, **Railway**, **Koyeb**, or **Hugging Face Spaces**.
   - Connect `DATABASE_URL` to free managed **PostgreSQL** (**Neon** or **Supabase**), and upload `.webm` interview videos to **Supabase Storage / Cloudflare R2 / S3** instead of local container disk so restarts never wipe recordings.
   - Optionally split `frontend/` onto **Vercel / Netlify / Cloudflare Pages** using `frontend/js/runtime-config.js` (`API_BASE_URL` pointing to your cloud FastAPI URL).
2. **Self-Service "Auto-Pilot" Role Mode (Remove Manual Admin Bottleneck):**
   - Seed evergreen Open Roles on startup (`src/database.py`) if empty (e.g., *Software Engineer — DSA & System Design*, *Backend API Engineer*, *ML Engineer*).
   - Add an `autoApproveThreshold` flag per role (e.g. `>= 60%` Stage-1 AI Resume Match) that automatically calls `auto_schedule_shortlisted_candidates` right upon application submission, letting any visitor register, verify email, apply, get auto-approved, complete the proctored AI interview, and receive their official evaluation email **without waiting for a human Admin**.
   - Keep Admin Mode (`#/admin`) purely for **Recruiter Governance**: publishing custom campus/company drives, reviewing mid-test identity re-verification holds, inspecting breach markers in video replays, and finalizing batch hiring decisions.
