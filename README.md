# Institute AI — End-to-End Interview & Placement Portal

A full-stack, proctored **AI Placement & Adaptive Technical Interview Platform** powered by **FastAPI**, **Google Gemini AI**, **MediaPipe Computer Vision**, **Neon PostgreSQL / SQLite**, and modular **Vanilla ES Modules** (zero frontend build step required).

---

## Database & Storage Architecture

| Store | Location / Schema | Purpose |
| :--- | :--- | :--- |
| **Primary Cloud DB** | **Neon PostgreSQL** (`DATABASE_URL` in `.env`, SSL enforced, `ThreadedConnectionPool`) | Canonical JSON snapshot in `portal_kv_store` + normalized relational tables (`candidates`, `roles`, `applications`, `admin_accounts`) defined in [`schema.sql`](./schema.sql). |
| **Video Recordings** | `interview_videos` table (PostgreSQL `BYTEA` / SQLite `BLOB`) | Stores recorded interview WebM streams (`MAX_STORAGE_MB=1024` default cap). |
| **Offline Fallback DB** | [`institute_ai_interview.db`](./institute_ai_interview.db) (project root) | Automatically used when `DATABASE_URL` is blank or PostgreSQL is unreachable. |
| **Runtime Artifacts** | `email_logs/`, `identity_logs/`, `schedule_logs/`, `interview_traces/`, `api_logs/`, `media_recordings/` | Gitignored local outbox previews, proctoring verification logs, and session reasoning traces. |

> To connect Neon PostgreSQL: create a free database at [neon.tech](https://neon.tech), paste the connection string into `DATABASE_URL`, and start `server.py`—all tables and initial roles auto-initialize on boot.

---

## Operation Modes (`PORTAL_OPERATION_MODE`)

| Mode | Best For | Behavior |
| :--- | :--- | :--- |
| `automatic` *(default)* | Public cloud deployment | Self-serve candidate signup, email verification, `40%` Stage-1 resume cutoff, instant open interview passes, and `65%` final pass cutoff. Admin UI and `/api/admin/*` endpoints are locked (`HTTP 403`). Auto-seeds **10 roles** (`4` One-Time + `6` Unlimited retakes). |
| `manual` | Self-hosted admin drives | Unlocks Administrator Console, custom role creation, candidate shortlisting, conflict-free timed/untimed scheduling, violation timeline replay, and manual batch result dispatch. Run locally with private `ADMIN_EMAIL` & `ADMIN_INITIAL_PASSWORD` in `.env`. |

---

## Quick Start

```powershell
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
pip install -r requirements.txt
python server.py
```

Open **`http://localhost:3000`** in Chrome or Microsoft Edge.

> **Independent Frontend/Backend Dev:** Run `npm run backend` (`:3000`) and `npm run frontend` (`:5173`, routed via [`frontend/js/runtime-config.js`](./frontend/js/runtime-config.js)).

---

## Essential `.env` Configuration

| Variable | Default / Example | Purpose |
| :--- | :--- | :--- |
| `PORTAL_OPERATION_MODE` | `automatic` | `automatic` (self-serve AI pipeline) or `manual` (admin-controlled workflow). |
| `AUTO_RESUME_MIN_FIT` | `40` | Stage-1 minimum resume-to-JD match % required in `automatic` mode. |
| `PASS_SCORE_CUTOFF` | `65` | Combined final score % threshold to mark **Selected**. |
| `DATABASE_URL` | `postgresql://...sslmode=require` | Neon / PostgreSQL URL (leave empty for local SQLite). |
| `GEMINI_API_KEY` | *(required for live AI)* | Gemini key for resume analysis, live interview turns, audio STT, and scoring (`GEMINI_API_KEY_2`/`_3` optional fallbacks). |
| `GEMINI_MODEL_NAME` | `gemini-2.5-flash` | Active Gemini model identifier. |
| `ADMIN_EMAIL` / `ADMIN_INITIAL_PASSWORD` | `admin@institute.edu.in` | Admin bootstrap credentials when `PORTAL_OPERATION_MODE=manual`. |
| `PORTAL_PUBLIC_URL` | `http://localhost:3000` | Public origin used in email verification links and CORS allowlist. |
| `CORS_ALLOWED_ORIGINS` | *(optional CSV)* | Extra allowed frontend origins if hosted separately from the backend. |
| `PORTAL_SESSION_SECRET` | *(optional)* | Secret for signed HMAC-SHA256 `HttpOnly` session cookies. |
| `GOOGLE_CLIENT_ID` | *(optional)* | Enables Google Identity Services login (authorize your origin in Google Cloud Console). |
| `BREVO_API_KEY` / `SMTP_*` / `GMAIL_*` | *(optional)* | Transactional email transport; falls back to `email_logs/` previews when unset. |
| `FACE_MATCH_GATE_MIN_PCT` / `FACE_MATCH_EXAM_MIN_PCT` | `50.0` / `40.0` | Pre-interview identity gate vs mid-interview pose-tolerant face match thresholds. |

---

## Deployment & Proctoring Notes

- **Single-Origin Cloud Hosting (`render.yaml` / `Dockerfile`):** Deploy directly from this repository on **Render Blueprint** (`render.yaml`, Singapore region collocated with Neon `ap-southeast-1`) or any Docker host (`Dockerfile` for Render, Railway, Koyeb, or Hugging Face Spaces). Add `DATABASE_URL`, `GEMINI_API_KEY`, `PORTAL_SESSION_SECRET`, `PORTAL_PUBLIC_URL`, and optional email / `GOOGLE_CLIENT_ID` environment variables.
- **Custom Domain (`*.is-a.dev`) & CI:** Map your `is-a.dev` `CNAME` directly to your Render hostname (e.g. `<app>.onrender.com`), verify SSL in Render **Custom Domains**, and authorize `https://<your-domain>` in Google Cloud Console if using Google Sign-In. Every push to `main` is verified automatically via [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).
- **Security & Fair Proctoring:** Protected by signed `HttpOnly` cookies, GZip compression, HSTS on HTTPS, sliding-window rate limits (`HTTP 429`), strict CSP headers, soft alignment recovery during live exams, a continuous `1:00` absence/obstruction/multi-face/phone timer, and a `5`-strike fullscreen/tab-switch lockout.

---

## CLI Version

A standalone terminal workflow is kept in [`cli version/`](./cli%20version/) (`cli version/main.py`) with its own `README.md`, `requirements.txt`, and unit tests.
