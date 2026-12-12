<div align="center">

# End-to-End Interview Agent

**Full-Stack Proctored Adaptive Technical Interview & Assessment Platform**

[![Portal CI](https://github.com/Kothapally-Anjan-Reddy/End-to-End-Interview-Agent/actions/workflows/ci.yml/badge.svg)](https://github.com/Kothapally-Anjan-Reddy/End-to-End-Interview-Agent/actions/workflows/ci.yml)
![Python](https://img.shields.io/badge/Python-3.11%2B-3776AB?logo=python&logoColor=white)
![FastAPI](https://img.shields.io/badge/FastAPI-Backend-009688?logo=fastapi&logoColor=white)
![Gemini AI](https://img.shields.io/badge/Google%20Gemini-AI%20Agent-4285F4?logo=googlegemini&logoColor=white)
![MediaPipe](https://img.shields.io/badge/MediaPipe-Vision%20Proctor-00B8D9?logo=opencv&logoColor=white)
![PostgreSQL](https://img.shields.io/badge/Neon-PostgreSQL-4169E1?logo=postgresql&logoColor=white)
![Docker](https://img.shields.io/badge/Docker-Render%20Ready-2496ED?logo=docker&logoColor=white)

A zero-build, single-origin web platform combining **resume-to-JD matching**, **biometric webcam proctoring**, **conversational Gemini voice interviews**, **live coding evaluation**, and **automated scorecards** backed by **Neon PostgreSQL**.

</div>

---

## ✨ Key Capabilities

- 🎯 **Smart Resume Screening (`40%` Stage-1 Gate):** Parses PDF, DOCX, and TXT resumes, extracts academic & project details automatically, and evaluates competency alignment against each track's requirements.
- 🎙️ **Adaptive Voice Interviewer (`10:00` Cap / `1:45` Per Turn):** Runs contextual follow-up questioning powered by Google Gemini with automatic multi-key quota fallback (`GEMINI_API_KEY` -> `_2` -> `_3`).
- 💻 **Built-In Coding & Execution Stage:** Interactive editor with starter harnesses, execution feedback, and full keystroke/timeline capture alongside technical interviews.
- 📸 **Vision & Fair Proctoring:** MediaPipe face + object detection verifies candidate identity pre-exam (`50%` gate) and continuously during interviews (`40%` pose-tolerant live match), enforcing a `1:00` continuous absence/obstruction timer and `5`-strike tab/fullscreen guard.
- 🔐 **Production Security & Performance:** Signed HMAC-SHA256 `HttpOnly` session cookies, sliding-window `HTTP 429` rate limiting, strict CSP headers, HTTPS HSTS, and GZip response compression.
- 📧 **Transactional Emails:** Supports Brevo HTTPS API (port `443`, ideal for cloud free tiers), SMTP, Gmail App Passwords, or automatic local HTML previews in `email_logs/`.

---

## 🏗️ Architecture Overview

```mermaid
flowchart LR
    Browser["Browser SPA (Vanilla ESM)"] -->|HTTPS + HttpOnly Cookie| API["FastAPI Server (server.py)"]
    API -->|Prompting, STT, Scoring| Gemini["Google Gemini AI Pool"]
    API -->|Face & Object Proctor| Vision["MediaPipe + OpenCV"]
    API -->|State, Videos, Tables| DB[("Neon PostgreSQL / SQLite")]
    API -->|Verification & Results| Mail["Brevo API / SMTP / Preview"]
```

---

## 🗄️ Database & Storage Layout

| Store | Location / Schema | Purpose |
| :--- | :--- | :--- |
| **Primary Cloud DB** | **Neon PostgreSQL** (`DATABASE_URL` in `.env`, SSL enforced, `ThreadedConnectionPool`) | Canonical portal snapshot in `portal_kv_store` synced with `admin_accounts`, `candidates`, `roles`, and `applications` defined in [`schema.sql`](./schema.sql). |
| **Video Recordings** | `interview_videos` table (PostgreSQL `BYTEA` / SQLite `BLOB`) | Persists recorded interview WebM streams within `MAX_STORAGE_MB` (`1024 MB` default cap). |
| **Offline Fallback DB** | `end_to_end_interview_agent.db` | Auto-created in the project root whenever `DATABASE_URL` is blank or PostgreSQL is unreachable. |
| **Local Runtime Logs** | `api_logs/`, `email_logs/`, `identity_logs/`, `schedule_logs/`, `interview_traces/` | Gitignored audit trails, email previews, proctoring checks, and turn reasoning traces. |

> **Free Neon Cloud DB:** Create a free PostgreSQL database at [neon.tech](https://neon.tech), paste the `?sslmode=require` connection string into `DATABASE_URL`, and boot the server — all tables and seed roles initialize automatically.

---

## ⚙️ Operation Modes (`PORTAL_OPERATION_MODE`)

| Mode | Best For | Behavior |
| :--- | :--- | :--- |
| **`automatic`** *(default)* | Public cloud hosting | Self-serve candidate signup, inbox verification, `40%` Stage-1 fit gate, instant open interview passes, and `65%` final **Selected** cutoff. Admin UI and `/api/admin/*` routes are locked (`HTTP 403`). |
| **`manual`** | Local recruiter / admin drives | Unlocks the Administrator Console, custom role creation, candidate shortlisting, conflict-free timed/untimed scheduling, violation replay, and batch email results via local `.env` admin credentials. |

### Pre-Seeded Evaluation Tracks (`10` Roles)

- **One-Time Attempt Tracks (`4`):** Software Development Engineer (SDE), Backend & Distributed Systems Engineer, Applied AI & ML Engineer, Full-Stack Web Developer.
- **Unlimited Practice Retakes (`6`):** DSA Practice, Python & FastAPI Track, DevOps & Cloud Security Track, Database & SQL Systems Track, Generative AI & Agentic Systems, CS Fundamentals (OS, DBMS & Networks).

---

## 🚀 Quick Start (Copyable Commands)

### Clone & Setup Environment (Windows PowerShell)

```powershell
git clone https://github.com/Kothapally-Anjan-Reddy/End-to-End-Interview-Agent.git
cd End-to-End-Interview-Agent
Copy-Item .env.example .env
pip install -r requirements.txt
python server.py
```

### Clone & Setup Environment (macOS / Linux)

```bash
git clone https://github.com/Kothapally-Anjan-Reddy/End-to-End-Interview-Agent.git
cd End-to-End-Interview-Agent
cp .env.example .env
pip install -r requirements.txt
python3 server.py
```

Open **`http://localhost:3000`** in Chrome or Microsoft Edge.

### Optional Dev & Verification Commands

Run backend and static frontend separately (routed cleanly via [`frontend/js/runtime-config.js`](./frontend/js/runtime-config.js)):

```bash
npm run backend
npm run frontend
```

Validate Python compilation and frontend ES module syntax:

```bash
python -m py_compile server.py models/schemas.py src/config.py src/security.py src/database.py src/vision_proctor.py
for f in frontend/js/*.js; do node --input-type=module --check < "$f"; done
```

Build and run with Docker locally:

```bash
docker build -t end-to-end-interview-agent .
docker run -p 3000:3000 --env-file .env end-to-end-interview-agent
```

---

## 🔐 Essential Configuration ([`.env.example`](./.env.example))

```dotenv
PORTAL_OPERATION_MODE=automatic
AUTO_RESUME_MIN_FIT=40
PASS_SCORE_CUTOFF=65

DATABASE_URL=postgresql://USER:PASSWORD@ep-xxxx.region.aws.neon.tech/neondb?sslmode=require
GEMINI_API_KEY=your_primary_gemini_api_key
GEMINI_MODEL_NAME=gemini-2.5-flash

PORTAL_SESSION_SECRET=replace_with_long_random_secret
PORTAL_PUBLIC_URL=http://localhost:3000
GOOGLE_CLIENT_ID=
BREVO_API_KEY=
SMTP_SENDER_EMAIL=
```

| Variable | Purpose |
| :--- | :--- |
| `PORTAL_OPERATION_MODE` | `automatic` (self-serve cloud pipeline) or `manual` (unlocks local admin dashboard using `ADMIN_EMAIL` / `ADMIN_INITIAL_PASSWORD`). |
| `AUTO_RESUME_MIN_FIT` / `PASS_SCORE_CUTOFF` | Stage-1 minimum resume fit (`40%`) and final combined pass score (`65%`). |
| `GEMINI_API_KEY` / `_2` / `_3` | Primary Gemini API key with optional automatic key fallback on quota limits. |
| `PORTAL_PUBLIC_URL` & `CORS_ALLOWED_ORIGINS` | Public origin for verification links and optional cross-origin frontend allowlist. |
| `FACE_MATCH_GATE_MIN_PCT` / `FACE_MATCH_EXAM_MIN_PCT` | Identity verification thresholds (`50.0%` gate, `40.0%` live exam tolerance). |

---

## ☁️ Cloud Deployment (Render & Custom Domains)

- **Render Blueprint (Single-Origin Docker):** Connect this repository in **Render -> New + -> Blueprint**; [`render.yaml`](./render.yaml) builds [`Dockerfile`](./Dockerfile) in Singapore (`region: singapore` collocated with Neon `ap-southeast-1`), sets `/api/health` checks, and prompts only for your secret environment variables.
- **Email on Render Free:** Classic SMTP ports (`25`/`465`/`587`) are blocked on Render Free web services, so use `BREVO_API_KEY` + `SMTP_SENDER_EMAIL` (HTTPS port `443`) for live inbox emails.
- **Custom Domain (`*.is-a.dev`) & OAuth:** Point your domain `CNAME` to `<your-service>.onrender.com`, verify it under Render **Custom Domains** for free HTTPS SSL, and add `https://<your-domain>` to Google Cloud Console **Authorized JavaScript origins** if enabling Google Sign-In.
- **Automated CI:** Every push and PR to `main` is verified via [`.github/workflows/ci.yml`](./.github/workflows/ci.yml).

---

## 📁 Project Structure

```text
End-to-End-Interview-Agent/
├── server.py               # FastAPI server, middleware, API routes, static serving
├── models/                 # Pydantic request schemas & bundled MediaPipe TFLite models
├── src/                    # Config, Neon/SQLite persistence, security, vision proctor, Gemini client, email
├── frontend/               # Vanilla ESM views, partials, modular JS, and CSS themes
├── cli version/            # Standalone terminal workflow implementation
├── .github/workflows/      # Portal CI pipeline (compile, ESM syntax, smoke suite)
├── Dockerfile              # Non-root production container
├── render.yaml             # Render Blueprint manifest
├── schema.sql              # Relational PostgreSQL schema
├── requirements.txt        # Python runtime dependencies
└── package.json            # Dev & utility scripts
```

---

## 👨‍💻 Built By

Engineered by **Kothapally Anjan Reddy**  
[GitHub Repository](https://github.com/Kothapally-Anjan-Reddy/End-to-End-Interview-Agent)
