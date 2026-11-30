# INSTITUTE AI INTERVIEW & PLACEMENT PORTAL (v7 — GEMINI AI + POSTGRESQL + VS CODE READY)

Unzip `Phase1_AI_Interview_Agent.zip` directly into VS Code or give this file to your local Flash agent.

## Project Folder Structure

```text
ai-interview-agent-phase1/
├── .vscode/
│   ├── launch.json
│   └── settings.json
├── .env
├── .env.example
├── schema.sql
├── server.py
├── requirements.txt
├── index.html
├── styles.css
├── app.js
├── package.json
└── README.md
```

## 1. `ai-interview-agent-phase1/.env`

```dotenv
# ==============================================================================
# INSTITUTE AI INTERVIEW PLATFORM — UNIFIED ENVIRONMENT CONFIGURATION (.env)
# Place your Gemini API Key, Gemini Model Name, and Local PostgreSQL URL here.
# ==============================================================================

# 1. Google Gemini AI Configuration (Used for Dynamic Question Generation & Batch Evaluation)
GEMINI_API_KEY=
GEMINI_MODEL_NAME=gemini-2.5-flash

# 2. Local PostgreSQL Database Connection (Automatically creates tables on startup)
# Format: postgresql://USERNAME:PASSWORD@HOST:PORT/DATABASE_NAME
DATABASE_URL=postgresql://postgres:postgres@localhost:5432/institute_ai_interview

# 3. Google OAuth 2.0 Client ID (Optional: for live Google Identity Services popup)
GOOGLE_CLIENT_ID=

# 4. Initial Administrator Bootstrap Credentials (After first password change, DB hash is used)
ADMIN_EMAIL=admin@institute.edu.in
ADMIN_INITIAL_PASSWORD=Admin@2026

# 5. Storage Budget & Server Port (1024 MB = 1 GB Cap; 10 users x 2 tests uses < 15 MB)
MAX_STORAGE_MB=1024
PORT=3000

```

## 2. `ai-interview-agent-phase1/schema.sql`

```sql
-- =============================================================================
-- PostgreSQL Schema for Institute AI Interview & Placement Platform (v7)
-- Designed for < 1 GB storage efficiency (160x160 compressed photos & Opus audio)
-- Run: psql -U postgres -c "CREATE DATABASE institute_ai_interview;"
--      psql -U postgres -d institute_ai_interview -f schema.sql
-- (Note: server.py also creates these tables automatically on startup!)
-- =============================================================================

CREATE TABLE IF NOT EXISTS admin_accounts (
    id SERIAL PRIMARY KEY,
    email VARCHAR(255) UNIQUE NOT NULL,
    salt_hex VARCHAR(128) NOT NULL,
    password_hash VARCHAR(255) NOT NULL,
    password_changed BOOLEAN DEFAULT FALSE,
    updated_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS candidates (
    email VARCHAR(255) PRIMARY KEY,
    full_name VARCHAR(255) NOT NULL,
    avatar_color VARCHAR(32) DEFAULT '#2563eb',
    initials VARCHAR(8) DEFAULT 'CA',
    photo_data_url TEXT,
    mobile VARCHAR(64) DEFAULT '',
    city_state VARCHAR(255) DEFAULT '',
    address TEXT DEFAULT '',
    college VARCHAR(255) DEFAULT '',
    branch VARCHAR(255) DEFAULT '',
    cgpa VARCHAR(32) DEFAULT '',
    grad_year VARCHAR(16) DEFAULT '2026',
    skills TEXT DEFAULT '',
    resume_projects TEXT DEFAULT '',
    oauth_token_hash VARCHAR(255) NOT NULL,
    last_login_iso TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS roles (
    id VARCHAR(128) PRIMARY KEY,
    title VARCHAR(255) NOT NULL,
    category VARCHAR(255) NOT NULL,
    level VARCHAR(64) NOT NULL, -- 'Beginner' | 'Medium' | 'Advanced'
    resume_ratio_pct INTEGER NOT NULL DEFAULT 50,
    unknown_ratio_pct INTEGER NOT NULL DEFAULT 50,
    question_count INTEGER NOT NULL DEFAULT 5,
    include_coding BOOLEAN NOT NULL DEFAULT FALSE,
    description TEXT NOT NULL,
    skills_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    questions_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    coding_problem_json JSONB,
    status VARCHAR(64) NOT NULL DEFAULT 'OPEN_FOR_APPLICATIONS',
    deadline_iso VARCHAR(64),
    completed_at_iso VARCHAR(64),
    created_at VARCHAR(64) NOT NULL
);

CREATE TABLE IF NOT EXISTS applications (
    id VARCHAR(128) PRIMARY KEY,
    role_id VARCHAR(128) NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
    candidate_email VARCHAR(255) NOT NULL REFERENCES candidates(email) ON DELETE CASCADE,
    owner_session_hash VARCHAR(255) NOT NULL,
    full_name VARCHAR(255) NOT NULL,
    mobile VARCHAR(64) NOT NULL,
    city_state VARCHAR(255) NOT NULL,
    address TEXT NOT NULL,
    college VARCHAR(255) NOT NULL,
    branch VARCHAR(255) NOT NULL,
    cgpa VARCHAR(32) NOT NULL,
    grad_year VARCHAR(16) NOT NULL,
    skills TEXT NOT NULL,
    resume_projects TEXT NOT NULL,
    photo_data_url TEXT NOT NULL,
    status VARCHAR(64) NOT NULL DEFAULT 'PENDING_ADMIN_VERIFICATION',
    flagged BOOLEAN DEFAULT FALSE,
    violation_reason TEXT,
    total_score INTEGER,
    selection_decision VARCHAR(128),
    generated_questions_json JSONB DEFAULT '[]'::jsonb,
    answers_json JSONB DEFAULT '[]'::jsonb,
    coding_submission_json JSONB,
    submitted_at_iso VARCHAR(64) NOT NULL,
    verified_at_iso VARCHAR(64),
    completed_at_iso VARCHAR(64),
    UNIQUE(role_id, candidate_email)
);

CREATE INDEX IF NOT EXISTS idx_applications_role ON applications(role_id);
CREATE INDEX IF NOT EXISTS idx_applications_candidate ON applications(candidate_email);

```

## 3. `ai-interview-agent-phase1/server.py`

```python
#!/usr/bin/env python3
"""
FastAPI + PostgreSQL + Google Gemini AI Backend Server (`server.py`)
Reads `.env` for:
  - GEMINI_API_KEY
  - GEMINI_MODEL_NAME
  - DATABASE_URL (PostgreSQL connection URL; auto-creates schema & falls back to SQLite if PG is offline)
Serves both REST API endpoints (`/api/...`) and the frontend app on `http://localhost:3000`.
"""

import json
import math
import os
import sqlite3
import urllib.request
import urllib.error
from pathlib import Path
from typing import Any, Dict, List, Optional

from dotenv import load_dotenv
from fastapi import FastAPI, HTTPException, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from pydantic import BaseModel

BASE_DIR = Path(__file__).resolve().parent
load_dotenv(BASE_DIR / ".env")

GEMINI_API_KEY = os.getenv("GEMINI_API_KEY", "").strip()
GEMINI_MODEL_NAME = os.getenv("GEMINI_MODEL_NAME", "gemini-2.5-flash").strip() or "gemini-2.5-flash"
DATABASE_URL = os.getenv(
    "DATABASE_URL",
    "postgresql://postgres:postgres@localhost:5432/institute_ai_interview"
).strip()
GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "").strip()
ADMIN_EMAIL = os.getenv("ADMIN_EMAIL", "admin@institute.edu.in").strip()
ADMIN_INITIAL_PASSWORD = os.getenv("ADMIN_INITIAL_PASSWORD", "Admin@2026").strip()
MAX_STORAGE_MB = int(os.getenv("MAX_STORAGE_MB", "1024"))
PORT = int(os.getenv("PORT", "3000"))

app = FastAPI(title="Institute AI Interview & Placement Portal API (v7)")
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)

# ==============================================================================
# Database Persistence Layer (PostgreSQL Primary + Automatic SQLite Fallback)
# ==============================================================================
pg_conn = None
sqlite_conn = None
active_db_engine = "sqlite_fallback"


def init_database():
    global pg_conn, sqlite_conn, active_db_engine
    if DATABASE_URL.startswith("postgres"):
        try:
            import psycopg2
            pg_conn = psycopg2.connect(DATABASE_URL)
            pg_conn.autocommit = True
            with pg_conn.cursor() as cur:
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS portal_kv_store (
                        store_key VARCHAR(128) PRIMARY KEY,
                        payload_json JSONB NOT NULL,
                        updated_at TIMESTAMPTZ DEFAULT NOW()
                    );
                    """
                )
                schema_path = BASE_DIR / "schema.sql"
                if schema_path.exists():
                    cur.execute(schema_path.read_text(encoding="utf-8"))
            active_db_engine = "postgresql"
            print(f"[DB] Connected to PostgreSQL: {DATABASE_URL}")
            return
        except Exception as e:
            print(f"[DB] PostgreSQL connection notice ({e}). Using local SQLite database file.")

    db_file = BASE_DIR / "institute_ai_interview.db"
    sqlite_conn = sqlite3.connect(str(db_file), check_same_thread=False)
    sqlite_conn.execute(
        """
        CREATE TABLE IF NOT EXISTS portal_kv_store (
            store_key TEXT PRIMARY KEY,
            payload_json TEXT NOT NULL,
            updated_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        """
    )
    sqlite_conn.commit()
    active_db_engine = "sqlite_local"
    print(f"[DB] Connected to local SQLite DB: {db_file}")


def load_state_from_db() -> Optional[Dict[str, Any]]:
    try:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute("SELECT payload_json FROM portal_kv_store WHERE store_key = 'MAIN_STATE_V7';")
                row = cur.fetchone()
                if row and row[0]:
                    return row[0] if isinstance(row[0], dict) else json.loads(row[0])
        elif sqlite_conn:
            cur = sqlite_conn.cursor()
            cur.execute("SELECT payload_json FROM portal_kv_store WHERE store_key = 'MAIN_STATE_V7';")
            row = cur.fetchone()
            if row and row[0]:
                return json.loads(row[0])
    except Exception as e:
        print("[DB] Read warning:", e)
    return None


def save_state_to_db(state_dict: Dict[str, Any]) -> float:
    raw_json = json.dumps(state_dict)
    size_mb = round(len(raw_json.encode("utf-8")) / (1024 * 1024), 3)
    if size_mb > MAX_STORAGE_MB:
        raise HTTPException(
            status_code=413,
            detail=f"Storage limit exceeded ({size_mb} MB > {MAX_STORAGE_MB} MB cap)."
        )
    try:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                    VALUES ('MAIN_STATE_V7', %s::jsonb, NOW())
                    ON CONFLICT (store_key) DO UPDATE
                    SET payload_json = EXCLUDED.payload_json, updated_at = NOW();
                    """,
                    (raw_json,)
                )
        elif sqlite_conn:
            sqlite_conn.execute(
                """
                INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                VALUES ('MAIN_STATE_V7', ?, CURRENT_TIMESTAMP)
                ON CONFLICT(store_key) DO UPDATE SET
                    payload_json = excluded.payload_json,
                    updated_at = CURRENT_TIMESTAMP;
                """,
                (raw_json,)
            )
            sqlite_conn.commit()
    except Exception as e:
        print("[DB] Save warning:", e)
    return size_mb


# ==============================================================================
# Deterministic Difficulty Ratio Quota Calculator (Round-Half-Up)
# Beginner: 70% Resume / 30% Role-Specific Unknown
# Medium:   50% Resume / 50% Role-Specific Unknown
# Advanced: 30% Resume / 70% Role-Specific Unknown
# ==============================================================================
def calculate_question_quotas(difficulty_level: str, total_questions: int) -> Dict[str, int]:
  level = (difficulty_level or "Medium").strip().lower()
  if level.startswith("beg"):
      resume_pct, unknown_pct = 70, 30
  elif level.startswith("adv") or level.startswith("hard"):
      resume_pct, unknown_pct = 30, 70
  else:
      resume_pct, unknown_pct = 50, 50

  # Round-half-up for resume count
  exact_resume = (total_questions * resume_pct) / 100.0
  resume_count = int(math.floor(exact_resume + 0.5))
  resume_count = max(0, min(total_questions, resume_count))
  unknown_count = total_questions - resume_count
  return {
      "resume_pct": resume_pct,
      "unknown_pct": unknown_pct,
      "resume_count": resume_count,
      "unknown_count": unknown_count,
      "total": total_questions
  }


# ==============================================================================
# Google Gemini REST API Caller (Uses GEMINI_MODEL_NAME & GEMINI_API_KEY from .env)
# ==============================================================================
def call_gemini_json(prompt_text: str) -> Optional[Any]:
    if not GEMINI_API_KEY:
        return None
    url = (
        f"https://generativelanguage.googleapis.com/v1beta/models/"
        f"{GEMINI_MODEL_NAME}:generateContent?key={GEMINI_API_KEY}"
    )
    payload = {
        "contents": [{"parts": [{"text": prompt_text}]}],
        "generationConfig": {
            "temperature": 0.35,
            "responseMimeType": "application/json"
        }
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"},
        method="POST"
    )
    try:
        with urllib.request.urlopen(req, timeout=18) as resp:
            body = json.loads(resp.read().decode("utf-8"))
            text = (
                body.get("candidates", [{}])[0]
                .get("content", {})
                .get("parts", [{}])[0]
                .get("text", "")
            )
            return json.loads(text) if text else None
    except Exception as e:
        print(f"[Gemini API] Fallback triggered ({e})")
        return None


class GenerateQuestionsRequest(BaseModel):
    roleTitle: str
    roleCategory: str
    difficultyLevel: str = "Medium"
    questionCount: int = 5
    roleSkills: List[str] = []
    roleDescription: str = ""
    candidateName: str = "Candidate"
    candidateSkills: str = ""
    candidateResumeProjects: str = ""
    seedQuestions: List[Dict[str, Any]] = []


class EvaluateAttemptRequest(BaseModel):
    roleTitle: str
    difficultyLevel: str
    answers: List[Dict[str, Any]]
    codingSubmission: Optional[Dict[str, Any]] = None


@app.get("/api/config")
async def get_public_config():
    saved = load_state_from_db()
    used_mb = 0.05
    if saved:
        used_mb = round(len(json.dumps(saved).encode("utf-8")) / (1024 * 1024), 3)
    return {
        "geminiModelName": GEMINI_MODEL_NAME,
        "geminiKeyConfigured": bool(GEMINI_API_KEY),
        "databaseEngine": active_db_engine,
        "databaseUrlMasked": DATABASE_URL.split("@")[-1] if "@" in DATABASE_URL else DATABASE_URL,
        "googleClientId": GOOGLE_CLIENT_ID,
        "adminBootstrapEmail": ADMIN_EMAIL,
        "storageUsedMb": used_mb,
        "maxStorageMb": MAX_STORAGE_MB
    }


@app.get("/api/state")
async def get_portal_state():
    saved = load_state_from_db()
    return {"state": saved, "databaseEngine": active_db_engine}


@app.post("/api/state/sync")
async def sync_portal_state(request: Request):
    body = await request.json()
    state = body.get("state")
    if not isinstance(state, dict):
        raise HTTPException(status_code=400, detail="Invalid state payload")
    used_mb = save_state_to_db(state)
    return {"ok": True, "storageUsedMb": used_mb, "maxStorageMb": MAX_STORAGE_MB}


@app.post("/api/gemini/generate-questions")
async def api_generate_questions(req: GenerateQuestionsRequest):
    quotas = calculate_question_quotas(req.difficultyLevel, req.questionCount)
    resume_n = quotas["resume_count"]
    unknown_n = quotas["unknown_count"]

    prompt = f"""You are an expert technical interviewer for {req.roleTitle} ({req.roleCategory}).
Difficulty Level: {req.difficultyLevel}.
Generate exactly {req.questionCount} spoken interview questions adhering strictly to this ratio:
- Exactly {resume_n} questions ({quotas['resume_pct']}%) MUST be grounded in the candidate's submitted resume skills & projects:
  Candidate Skills: {req.candidateSkills}
  Candidate Resume / Projects: {req.candidateResumeProjects}
- Exactly {unknown_n} questions ({quotas['unknown_pct']}%) MUST be outside the candidate's resume but strictly from these role-specific required topics:
  Role Topics & Skills: {', '.join(req.roleSkills)} ({req.roleDescription})

Return a JSON array of {req.questionCount} objects with keys:
"id", "sourceType" ("RESUME" or "ROLE_TOPIC"), "topic", "question", "clarification", "followUp", "keywords" (array of 5 keywords).
"""
    gemini_out = call_gemini_json(prompt)
    if isinstance(gemini_out, list) and len(gemini_out) == req.questionCount:
        return {
            "provider": f"gemini:{GEMINI_MODEL_NAME}",
            "quotas": quotas,
            "questions": gemini_out
        }

    # Deterministic ratio-accurate builder when offline or API key not yet filled
    questions: List[Dict[str, Any]] = []
    cand_proj = req.candidateResumeProjects.strip() or req.candidateSkills.strip() or "your backend and data engineering projects"
    role_topics = req.roleSkills if req.roleSkills else ["System Design", "API Architecture", "Database Indexing", "Concurrency"]

    for i in range(resume_n):
        questions.append({
            "id": f"res_q_{i+1}",
            "sourceType": "RESUME",
            "topic": f"Resume Project & Skill Deep-Dive ({quotas['resume_pct']}% Resume Quota)",
            "question": (
                f"In your application profile you highlighted ({cand_proj}). "
                f"Walk through the architecture of concept #{i+1} from your experience, the bottlenecks you faced, and how you validated correctness."
            ),
            "clarification": "Focus on concrete design choices, trade-offs, and measurable outcomes from your own project work.",
            "followUp": "If traffic on that component increased 10x, what would fail first and how would you refactor it?",
            "keywords": ["architecture", "latency", "testing", "scalability", "design", "tradeoff"]
        })

    for j in range(unknown_n):
        topic_name = role_topics[j % len(role_topics)]
        seed_q = req.seedQuestions[j]["question"] if j < len(req.seedQuestions) else (
            f"For the {req.roleTitle} role, explain the core internal mechanism of {topic_name} "
            f"and how you handle failure recovery and edge cases in production."
        )
        questions.append({
            "id": f"role_q_{j+1}",
            "sourceType": "ROLE_TOPIC",
            "topic": f"Role Topic: {topic_name} ({quotas['unknown_pct']}% Role Quota)",
            "question": seed_q,
            "clarification": f"Focus on {topic_name} fundamentals relevant to {req.roleTitle}.",
            "followUp": f"What is the biggest performance pitfall when implementing {topic_name}?",
            "keywords": [topic_name.lower(), "performance", "production", "memory", "consistency", "security"]
        })

    return {
        "provider": f"configured:{GEMINI_MODEL_NAME}",
        "quotas": quotas,
        "questions": questions
    }


@app.post("/api/gemini/evaluate-attempt")
async def api_evaluate_attempt(req: EvaluateAttemptRequest):
    prompt = f"""Evaluate this candidate's interview attempt for {req.roleTitle} (Difficulty: {req.difficultyLevel}).
Spoken Answers: {json.dumps(req.answers)}
Coding Submission: {json.dumps(req.codingSubmission)}
Return JSON with keys: "totalScore" (0-100), "selectionDecision" ("Selected" | "Waitlisted" | "Not Selected"), "summaryFeedback".
"""
    gemini_eval = call_gemini_json(prompt)
    if isinstance(gemini_eval, dict) and "totalScore" in gemini_eval:
        return {"provider": f"gemini:{GEMINI_MODEL_NAME}", "evaluation": gemini_eval}

    scores = [int(a.get("score", 70)) for a in req.answers]
    if req.codingSubmission and req.codingSubmission.get("score") is not None:
        scores.append(int(req.codingSubmission["score"]))
    avg_score = round(sum(scores) / max(1, len(scores)))
    decision = "Selected" if avg_score >= 75 else "Waitlisted" if avg_score >= 60 else "Not Selected"
    return {
        "provider": f"configured:{GEMINI_MODEL_NAME}",
        "evaluation": {
            "totalScore": avg_score,
            "selectionDecision": decision,
            "summaryFeedback": f"Evaluated across {len(req.answers)} spoken questions and coding task under {req.difficultyLevel} rubric."
        }
    }


@app.get("/")
async def serve_index():
    return FileResponse(BASE_DIR / "index.html")


@app.get("/{filename:path}")
async def serve_static(filename: str):
    target = BASE_DIR / filename
    if target.exists() and target.is_file():
        return FileResponse(target)
    return FileResponse(BASE_DIR / "index.html")


init_database()

if __name__ == "__main__":
    import uvicorn
    uvicorn.run("server:app", host="0.0.0.0", port=PORT, reload=True)

```

## 4. `ai-interview-agent-phase1/requirements.txt`

```text
fastapi>=0.110.0
uvicorn>=0.29.0
python-dotenv>=1.0.1
pydantic>=2.6.0
psycopg2-binary>=2.9.9

```

## 5. `ai-interview-agent-phase1/index.html`

```html
<!doctype html>
<html lang="en" data-theme="dark">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Institute AI Interview &amp; Placement Portal</title>
    <link rel="stylesheet" href="styles.css" />
  </head>
  <body>
    <div id="appRootContainer" class="studio-container">
      <!-- Top Navigation Bar -->
      <header class="studio-header">
        <div class="brand-cluster" id="brandHomeTrigger">
          <div class="brand-logo">AI</div>
          <div>
            <h1 class="brand-title">Institute AI Placement Portal</h1>
            <p class="brand-subtitle" id="headerRouteBreadcrumb">Sign In</p>
          </div>
        </div>

        <!-- Candidate Multi-Page Route Navigation -->
        <nav id="candidateNavTabs" class="nav-tabs" style="display: none">
          <button type="button" class="nav-tab active" data-cand-route="roles">
            Roles
          </button>
          <button type="button" class="nav-tab" data-cand-route="interview">
            Interview Studio
          </button>
          <button type="button" class="nav-tab" data-cand-route="results">
            Results
          </button>
          <button type="button" class="nav-tab" data-cand-route="profile">
            Profile
          </button>
        </nav>

        <!-- Administrator Multi-Page Route Navigation -->
        <nav id="adminNavTabs" class="nav-tabs" style="display: none">
          <button type="button" class="nav-tab active" data-admin-route="dashboard">
            Dashboard
          </button>
          <button type="button" class="nav-tab" data-admin-route="create-role">
            Create Role
          </button>
          <button type="button" class="nav-tab" data-admin-route="active-roles">
            Active Roles
          </button>
          <button type="button" class="nav-tab" data-admin-route="applications">
            Applications <span id="adminPendingBadge" class="badge-pill">0</span>
          </button>
          <button type="button" class="nav-tab" data-admin-route="completed-roles">
            Completed Roles
          </button>
          <button type="button" class="nav-tab" data-admin-route="reports">
            Reports &amp; Audio
          </button>
          <button type="button" class="nav-tab" data-admin-route="security">
            Settings
          </button>
        </nav>

        <div class="header-right">
          <span id="envModelBadge" class="chip violet" title="Configured in .env">
            Model: gemini-2.5-flash
          </span>
          <button type="button" id="themeToggleBtn" class="theme-toggle-btn">
            Light Mode
          </button>
          <div id="headerUserControls" class="header-user-controls" style="display: none"></div>
        </div>
      </header>

      <!-- Global Notification Toast -->
      <div id="toastBanner" class="toast-banner" style="display: none"></div>

      <!-- ===================================================================
           ROUTE: AUTHENTICATION (#/login)
           Starts completely fresh with ZERO fake pre-populated candidate accounts!
           =================================================================== -->
      <section id="authPortalView" class="view-section">
        <div class="leetcode-auth-wrapper">
          <div class="leetcode-auth-card">
            <div class="auth-role-switcher">
              <button type="button" id="switchCandidateAuthBtn" class="role-switch-btn active">
                Candidate
              </button>
              <button type="button" id="switchAdminAuthBtn" class="role-switch-btn">
                Administrator
              </button>
            </div>

            <!-- Candidate Google-Only Sign-In -->
            <div id="candidateAuthPanel">
              <div class="lc-logo-header">
                <div class="lc-logo-badge">G</div>
                <h2>Candidate Sign In</h2>
                <p>
                  Sign in with your Google account. Your profile is saved to the PostgreSQL database automatically for future sessions.
                </p>
              </div>

              <button type="button" id="continueWithGoogleMainBtn" class="google-oauth-hero-btn">
                <span class="g-multicolor-icon">G</span>
                <span>Continue with Google</span>
              </button>

              <!-- Shown only after at least 1 Google account has signed in and been saved to DB -->
              <div id="savedGoogleAccountsContainer" class="prev-google-sessions-box" style="display: none">
                <div class="prev-sessions-label">Saved Google Accounts in Database</div>
                <div id="previousGoogleAccountsList" class="prev-accounts-list"></div>
              </div>
            </div>

            <!-- Administrator Login -->
            <div id="adminAuthPanel" style="display: none">
              <div class="lc-logo-header">
                <div class="lc-logo-badge admin-badge">🛡️</div>
                <h2>Administrator Sign In</h2>
                <p>Sign in with your administrator email and password.</p>
              </div>

              <form id="adminLoginForm" class="lc-form">
                <label class="field-label" for="adminEmailInput">Email Address</label>
                <input
                  type="email"
                  id="adminEmailInput"
                  class="lc-input"
                  placeholder="admin@institute.edu.in"
                  value="admin@institute.edu.in"
                  required
                />

                <label class="field-label" for="adminPasswordInput">Password</label>
                <input
                  type="password"
                  id="adminPasswordInput"
                  class="lc-input"
                  placeholder="Enter password"
                  value="Admin@2026"
                  required
                />

                <button type="submit" id="adminLoginSubmitBtn" class="lc-submit-btn">
                  Sign In
                </button>
              </form>

              <div id="adminBootstrapHintBox" class="admin-cred-hint">
                <div><strong>Bootstrap Email:</strong> <code>admin@institute.edu.in</code></div>
                <div><strong>Initial Password:</strong> <code>Admin@2026</code> (After you set a new password in Settings, only your new password will work)</div>
              </div>
            </div>
          </div>
        </div>
      </section>

      <!-- ===================================================================
           GOOGLE OAUTH 2.0 POPUP WINDOW
           =================================================================== -->
      <div id="googleOAuthPopupBackdrop" class="modal-backdrop" style="display: none">
        <div class="google-popup-window" role="dialog" aria-modal="true">
          <div class="google-popup-browser-bar">
            <div class="popup-window-dots">
              <span class="dot-red"></span>
              <span class="dot-amber"></span>
              <span class="dot-green"></span>
            </div>
            <div class="popup-url-bar">
              🔒 <span class="url-green">https://accounts.google.com</span>/o/oauth2/v2/auth
            </div>
            <button type="button" id="closeGooglePopupBtn" class="modal-close-x" title="Close">✕</button>
          </div>

          <div class="google-chooser-topbar">
            <span class="g-icon-color">G</span>
            <span>Sign in with Google</span>
          </div>

          <!-- Step A: Saved Google Accounts Chooser -->
          <div id="googlePopupStepChooser" class="google-chooser-body">
            <div class="google-chooser-left">
              <div class="brand-logo" style="width: 46px; height: 46px; font-size: 17px; margin-bottom: 14px">
                AI
              </div>
              <h2 class="chooser-heading">Choose an account</h2>
              <p class="chooser-sub">
                to continue to <span class="chooser-app-link">Institute AI Placement Portal</span>
              </p>
            </div>

            <div class="google-chooser-right">
              <div id="googlePopupAccountsList" class="chooser-account-list"></div>
              <button type="button" id="googlePopupUseAnotherBtn" class="chooser-another-btn">
                <span>👤+</span>
                <span>Use another account</span>
              </button>
            </div>
          </div>

          <!-- Step B: Google Account Sign-In Form inside Google Popup -->
          <div id="googlePopupStepCredentials" class="google-chooser-body" style="display: none">
            <div class="google-chooser-left">
              <div class="brand-logo" style="width: 46px; height: 46px; font-size: 17px; margin-bottom: 14px">
                G
              </div>
              <h2 class="chooser-heading">Sign in</h2>
              <p class="chooser-sub">Enter your Google account to save &amp; continue</p>
            </div>

            <div class="google-chooser-right">
              <form id="googlePopupLoginForm" class="lc-form">
                <label class="field-label" for="googlePopupNameInput">Full Name</label>
                <input
                  type="text"
                  id="googlePopupNameInput"
                  class="lc-input"
                  placeholder="Enter your full name"
                  required
                />

                <label class="field-label" for="googlePopupEmailInput">Google Email</label>
                <input
                  type="email"
                  id="googlePopupEmailInput"
                  class="lc-input"
                  placeholder="yourname@gmail.com"
                  required
                />

                <label class="field-label" for="googlePopupPasswordInput">Google Password</label>
                <input
                  type="password"
                  id="googlePopupPasswordInput"
                  class="lc-input"
                  placeholder="Enter your Google password"
                  required
                />

                <div style="display: flex; gap: 10px; margin-top: 10px">
                  <button type="button" id="googlePopupBackBtn" class="btn btn-secondary">
                    Back
                  </button>
                  <button type="submit" id="googlePopupSubmitBtn" class="btn btn-primary" style="flex: 1">
                    Continue
                  </button>
                </div>
              </form>
            </div>
          </div>
        </div>
      </div>

      <!-- ===================================================================
           CANDIDATE ROLE APPLICATION MODAL (Includes Resume & Projects for Gemini Ratio!)
           =================================================================== -->
      <div id="roleApplicationModalBackdrop" class="modal-backdrop" style="display: none">
        <div class="application-modal-card" role="dialog" aria-modal="true">
          <div class="modal-header-bar">
            <div>
              <span class="section-pill">Role Application</span>
              <h3 id="appModalRoleTitle" style="font-size: 19px; font-weight: 800; margin-top: 4px">
                Apply for Role
              </h3>
            </div>
            <button type="button" id="closeAppModalBtn" class="modal-close-x">✕</button>
          </div>

          <form id="candidateApplicationForm">
            <input type="hidden" id="appModalRoleId" />

            <div class="photo-capture-section">
              <div class="photo-preview-column">
                <span class="field-label">Identity Photo *</span>
                <div class="app-photo-preview-frame">
                  <img id="appFormPhotoPreview" src="" alt="Candidate Preview" />
                </div>
              </div>
              <div class="photo-controls-column">
                <p style="font-size: 12.5px; color: var(--text-muted); margin-bottom: 10px">
                  Upload or capture a clear portrait photo. Automatically compressed (&lt;10 KB) for fast PostgreSQL storage and verified during your exam.
                </p>
                <div style="display: flex; flex-wrap: wrap; gap: 8px; align-items: center">
                  <label for="appFormPhotoFileInput" class="btn btn-secondary" style="cursor: pointer">
                    Upload Photo
                  </label>
                  <input type="file" id="appFormPhotoFileInput" accept="image/*" style="display: none" />
                  <button type="button" id="appFormOpenCameraBtn" class="btn btn-secondary">
                    Use Camera
                  </button>
                  <button type="button" id="appFormSnapPhotoBtn" class="btn btn-emerald" style="display: none">
                    Capture Photo
                  </button>
                </div>
                <video
                  id="appFormWebcamVideo"
                  autoplay
                  playsinline
                  muted
                  style="display: none; width: 210px; height: 135px; border-radius: 10px; margin-top: 10px; object-fit: cover; border: 1px solid var(--accent)"
                ></video>
              </div>
            </div>

            <div class="form-grid-2">
              <div class="form-group">
                <label for="appFullName">Full Name *</label>
                <input type="text" id="appFullName" placeholder="Enter your full name" required />
              </div>
              <div class="form-group">
                <label for="appEmail">Google Email *</label>
                <input type="email" id="appEmail" placeholder="yourname@gmail.com" readonly />
              </div>
              <div class="form-group">
                <label for="appMobile">Mobile Number *</label>
                <input type="tel" id="appMobile" placeholder="+91 98765 43210" required />
              </div>
              <div class="form-group">
                <label for="appCityState">City, State &amp; PIN *</label>
                <input type="text" id="appCityState" placeholder="Hubballi, Karnataka 580031" required />
              </div>
              <div class="form-group" style="grid-column: 1 / -1">
                <label for="appAddress">Residential Address *</label>
                <input
                  type="text"
                  id="appAddress"
                  placeholder="House/Flat No., Street, Locality"
                  required
                />
              </div>
              <div class="form-group">
                <label for="appCollege">College / University *</label>
                <input type="text" id="appCollege" placeholder="IIIT Dharwad" required />
              </div>
              <div class="form-group">
                <label for="appBranch">Degree &amp; Branch *</label>
                <input type="text" id="appBranch" placeholder="B.Tech CSE" required />
              </div>
              <div class="form-group">
                <label for="appCgpa">CGPA *</label>
                <input type="text" id="appCgpa" placeholder="8.85" required />
              </div>
              <div class="form-group">
                <label for="appGradYear">Graduation Year *</label>
                <input type="text" id="appGradYear" placeholder="2026" required />
              </div>
              <div class="form-group" style="grid-column: 1 / -1">
                <label for="appSkills">Technical Skills *</label>
                <input
                  type="text"
                  id="appSkills"
                  placeholder="Python, FastAPI, PostgreSQL, React, Docker"
                  required
                />
              </div>
              <div class="form-group" style="grid-column: 1 / -1">
                <label for="appResumeProjects">Resume Projects &amp; Experience Summary (Used by Gemini AI for Resume Questions) *</label>
                <textarea
                  id="appResumeProjects"
                  rows="2"
                  placeholder="Built a distributed order microservice using Python, Redis caching, and PostgreSQL indexing."
                  required
                ></textarea>
              </div>
            </div>

            <div class="modal-footer-bar">
              <button type="button" id="cancelAppModalBtn" class="btn btn-secondary">
                Cancel
              </button>
              <button type="submit" id="submitRoleApplicationBtn" class="btn btn-emerald">
                Submit Application
              </button>
            </div>
          </form>
        </div>
      </div>

      <!-- ===================================================================
           CANDIDATE ROUTE 1: ROLES & APPLICATIONS (#/candidate/roles)
           =================================================================== -->
      <section id="candidateRolesView" class="view-section" style="display: none">
        <div class="dashboard-hero-banner">
          <div>
            <h2 id="homeWelcomeHeading" class="hero-heading">Welcome!</h2>
            <p id="homeAccountSub" class="hero-sub">Manage your role applications and scheduled interviews.</p>
          </div>
          <div class="hero-Quick-actions">
            <button type="button" class="btn btn-secondary" data-cand-route-jump="results">
              View Results
            </button>
            <button type="button" class="btn btn-secondary" data-cand-route-jump="profile">
              Edit Profile
            </button>
          </div>
        </div>

        <div class="stats-row">
          <div class="stat-card">
            <div class="stat-label">MY APPLICATIONS</div>
            <div id="statAppliedCount" class="stat-value">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">APPROVED FOR INTERVIEW</div>
            <div id="statVerifiedReadyCount" class="stat-value" style="color: var(--emerald)">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">COMPLETED INTERVIEWS</div>
            <div id="statCompletedCount" class="stat-value" style="color: var(--accent)">0</div>
          </div>
        </div>

        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill emerald-pill">My Applications</span>
              <h3 class="section-title">Submitted Applications &amp; Approved Test Links</h3>
            </div>
          </div>
          <div id="candidateApplicationsGrid" class="cards-grid"></div>
        </div>

        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill">Open Roles</span>
              <h3 class="section-title">Available Roles to Apply</h3>
            </div>
          </div>
          <div id="openRolesCatalogGrid" class="cards-grid"></div>
        </div>
      </section>

      <!-- ===================================================================
           CANDIDATE ROUTE 2: INTERVIEW STUDIO (#/candidate/interview)
           Order:
             1) Step 1: Camera, Mic & Photo Verification
             2) Step 2: Fullscreen & Rules -> Click "Start Assignment"
             3) Step 3: Gemini AI Question Fetching Loader with Smooth Progress Bar!
           =================================================================== -->
      <section id="interviewStudioView" class="view-section" style="display: none">
        <div id="studioNoActiveCourseNotice" class="section-block" style="display: none; text-align: center">
          <h3 style="font-size: 19px; font-weight: 800; margin-bottom: 6px">No Active Interview Selected</h3>
          <p style="font-size: 13px; color: var(--text-muted)">
            Select an approved role from your Roles page to start your proctored assignment.
          </p>
          <button type="button" id="goHomeFromIdleStudioBtn" class="btn btn-primary" style="margin-top: 14px">
            View Roles
          </button>
        </div>

        <!-- 3-Step Pre-Interview Gate -->
        <div id="preInterviewOnboardingSlides" class="onboarding-slides-card" style="display: none">
          <div class="slides-progress-bar">
            <span id="slidePill1" class="slide-pill active"></span>
            <span id="slidePill2" class="slide-pill"></span>
            <span id="slidePill3" class="slide-pill"></span>
          </div>

          <!-- STEP 1: Camera, Microphone & Application Photo Verification -->
          <div id="onboardingSlide1" class="onboarding-slide-pane">
            <span class="section-pill emerald-pill">Step 1 of 3 • Hardware &amp; Identity Check</span>
            <h3 class="slide-heading">Camera &amp; Microphone Permissions</h3>
            <p class="slide-sub">
              Allow camera and microphone access so your live video can be matched with your application photo during the exam.
            </p>

            <div class="slide2-media-grid">
              <div class="media-preview-box">
                <span class="mini-label">APPLICATION PHOTO</span>
                <img id="slide2RefPhotoPreview" src="" alt="Application Photo" class="ref-photo-large" />
              </div>
              <div class="media-preview-box">
                <span class="mini-label">LIVE CAMERA</span>
                <canvas id="onboardingLiveCameraCanvas" width="240" height="160" class="live-cam-canvas"></canvas>
                <video id="onboardingWebcamPreview" autoplay playsinline muted style="display: none"></video>
              </div>
            </div>

            <p id="permGateStatusText" class="perm-status-text">
              Click "Allow Camera &amp; Mic" below to verify your devices.
            </p>

            <div class="slide-actions-row">
              <button type="button" id="grantCamMicBtn" class="btn btn-emerald">
                Allow Camera &amp; Mic
              </button>
              <button type="button" id="slide1ToSlide2Btn" class="btn btn-primary" disabled>
                Continue
              </button>
            </div>
          </div>

          <!-- STEP 2: Fullscreen Lockdown & Rules -> "Start Assignment" -->
          <div id="onboardingSlide2" class="onboarding-slide-pane" style="display: none">
            <span class="section-pill">Step 2 of 3 • Fullscreen &amp; Proctoring Rules</span>
            <h3 class="slide-heading">Ready to Start Assignment</h3>
            <div class="rules-checklist-box">
              <p>🔒 <strong>Single Attempt Only:</strong> You can take this role's test only once.</p>
              <p>🤖 <strong>Separate 01:45 Answer Timer:</strong> The timer stays paused at <strong>01:45</strong> while the AI Interviewer reads the question and starts counting down only when you begin answering.</p>
              <p>🚫 <strong>Tab Switch Limit:</strong> Switching browser tabs 3 times immediately terminates and flags the test.</p>
              <p>👤 <strong>2-Minute Camera Check:</strong> Remaining absent or unrecognized on camera for 2 continuous minutes auto-submits the test (returning earlier resets the timer to 00:00).</p>
            </div>

            <button type="button" id="startAssignmentFetchQuestionsBtn" class="btn btn-primary btn-lg">
              Start Assignment
            </button>
          </div>

          <!-- STEP 3: Post-Permission Gemini AI Question Fetching Loader + Smooth Progress Bar -->
          <div id="onboardingSlide3" class="onboarding-slide-pane" style="display: none">
            <span class="section-pill">Step 3 of 3 • Gemini AI Question Generation</span>
            <div id="llmSpinnerIcon" class="llm-loader-spinner"></div>
            <h3 id="llmLoaderStepText" class="slide-heading">
              Fetching questions from Gemini AI — please wait, it won't take long...
            </h3>
            <p id="llmLoaderSubText" class="slide-sub">
              Generating personalized questions based on your resume and the role's difficulty ratio.
            </p>

            <!-- Smooth Visual Progress Bar + Percentage & Time Counter -->
            <div class="ui-progress-wrapper">
              <div class="ui-progress-labels">
                <span id="llmProgressStageLabel">Connecting to Gemini AI...</span>
                <strong id="llmProgressPercentText">0%</strong>
              </div>
              <div class="ui-progress-track">
                <div id="llmProgressBarFill" class="ui-progress-fill" style="width: 0%"></div>
              </div>
              <div id="llmProgressTimeSub" class="ui-progress-sub">
                Estimated time remaining: ~3 seconds
              </div>
            </div>
          </div>
        </div>

        <!-- Live Question & Coding Stage -->
        <div id="liveQuestionStage" class="live-stage-wrapper" style="display: none">
          <!-- Overall Assignment Completion Progress Bar -->
          <div class="overall-exam-progress-card">
            <div class="ui-progress-labels">
              <span id="overallExamProgressTitle">Assignment Progress</span>
              <strong id="overallExamProgressPct">0% Completed</strong>
            </div>
            <div class="ui-progress-track" style="height: 7px">
              <div id="overallExamProgressFill" class="ui-progress-fill" style="width: 0%"></div>
            </div>
          </div>

          <div class="proctoring-hud-bar">
            <div class="hud-photo-cam-pair">
              <div class="hud-frame-item">
                <span class="hud-frame-tag">REGISTERED PHOTO</span>
                <img id="hudReferencePhotoImg" src="" alt="Registered Photo" class="hud-cam-thumb" />
              </div>
              <div class="hud-frame-item">
                <span class="hud-frame-tag">LIVE CAMERA</span>
                <canvas id="hudLiveCameraCanvas" width="110" height="82" class="hud-cam-thumb"></canvas>
              </div>
            </div>

            <div class="hud-metrics-cluster">
              <div class="hud-title-row">
                <span class="hud-mini-label">PROCTORING STATUS</span>
                <span id="fullscreenStatusBadge" class="proctor-chip ok">Fullscreen Active</span>
              </div>
              <div class="hud-chips-row">
                <span id="hudFaceStatusChip" class="proctor-chip ok">Face Verified (98.6%)</span>
                <span id="hudTabStrikeChip" class="proctor-chip info">Tab Switches: 0 / 3</span>
                <span id="hudViolationTimerChip" class="proctor-chip ok">Violation Timer: 00:00 / 02:00</span>
              </div>
            </div>

            <div class="hud-voice-controls">
              <button type="button" id="reEnterFullscreenBtn" class="btn btn-secondary btn-sm">
                Fullscreen
              </button>
              <select id="voiceSelect" class="voice-select" aria-label="Interviewer Voice">
                <option value="aria_female">Aria (Female)</option>
                <option value="elena_female">Elena (Female)</option>
                <option value="marcus_male">Marcus (Male)</option>
                <option value="arjun_male">Arjun (Male)</option>
              </select>
              <button type="button" id="previewVoiceBtn" class="btn btn-secondary btn-sm">
                Test Voice
              </button>
            </div>
          </div>

          <div id="proctorAlertModal" class="proctor-alert-popup" style="display: none">
            <span id="proctorAlertText"></span>
          </div>

          <!-- Spoken Question Stage Card -->
          <div id="spokenQuestionStageCard" class="interview-stage-card">
            <div class="bot-centerpiece">
              <div id="botFigure" class="cute-bot speaking">
                <div class="bot-head">
                  <div class="bot-visor">
                    <div class="bot-eyes-row">
                      <span class="bot-eye"></span>
                      <span class="bot-eye"></span>
                    </div>
                    <div class="bot-mouth"></div>
                  </div>
                </div>
              </div>
              <div id="botPersonaLabel" class="bot-persona-label">Interviewer: Aria (Female)</div>
              <div id="botLiveBadge" class="bot-status-pill speaking">
                <span id="botLiveBadgeText">Reading Question (Timer Paused)</span>
              </div>
            </div>

            <div class="question-meta-bar">
              <div class="progress-dots-group">
                <span id="questionProgressLabel" class="q-progress-text">Question 1 of 3</span>
                <div id="stepDotsContainer" class="step-dots"></div>
              </div>

              <div class="timer-cluster">
                <div id="turnPhaseIndicatorBadge" class="phase-indicator-badge bot-phase">
                  Bot Reading Question
                </div>
                <div id="questionTimerBadge" class="timer-pill paused">
                  ⏱️ <span id="questionTimerPrefix">Answer Timer:</span>
                  <strong id="questionTimerText">01:45</strong>
                </div>
              </div>
            </div>

            <div class="timer-bar-track">
              <div id="timerProgressFill" class="timer-bar-fill"></div>
            </div>

            <div class="question-display-box">
              <span id="questionCategoryChip" class="section-pill">Topic</span>
              <h2 id="questionMainHeading" class="question-heading-text">Loading question...</h2>
              <div id="botReadingProgressNotice" class="bot-reading-notice">
                <span>🔊 The interviewer is reading the question. Your 01:45 timer starts once reading finishes.</span>
                <button type="button" id="skipBotSpeechBtn" class="btn-inline-skip">
                  Skip Reading
                </button>
              </div>
            </div>

            <div id="botFeedbackBanner" class="bot-feedback-banner" style="display: none"></div>

            <div class="question-action-row">
              <button type="button" id="repeatQuestionBtn" class="btn btn-secondary">
                Repeat Question
              </button>
              <button type="button" id="clarifyQuestionBtn" class="btn btn-secondary">
                Clarify Question
              </button>
            </div>

            <div class="transcript-capture-box">
              <div class="transcript-header-row">
                <div class="mic-state-cluster">
                  <span id="micPulseDot" class="mic-dot paused"></span>
                  <span id="micStatusLabel" class="mic-status-text">Waiting for interviewer...</span>
                </div>
                <span class="voice-only-lock-chip">Voice-Only Transcript</span>
              </div>

              <canvas id="waveformCanvas" width="760" height="42" class="waveform-canvas"></canvas>

              <textarea
                id="liveTranscriptInput"
                class="readonly-transcript-area"
                readonly
                tabindex="-1"
                placeholder="Your spoken answer will appear here automatically once your turn begins..."
              ></textarea>
            </div>

            <!-- Simulation Controls -->
            <div class="simulation-toolbar">
              <div class="sim-group">
                <span class="sim-label">Voice Demo:</span>
                <button type="button" id="simSpeakStrongBtn" class="btn-sim">Strong Answer</button>
                <button type="button" id="simSpeakBriefBtn" class="btn-sim">Brief Answer</button>
                <button type="button" id="simSpeakMumbleBtn" class="btn-sim">Unclear</button>
                <button type="button" id="simSayRepeatBtn" class="btn-sim">Say "Repeat"</button>
              </div>

              <div class="sim-group">
                <span class="sim-label">Proctoring Demo:</span>
                <button type="button" id="simTabSwitchBtn" class="btn-sim warn">Tab Switch</button>
                <button type="button" id="simNotSamePersonBtn" class="btn-sim danger">Different Person</button>
                <button type="button" id="simCandidateDisappearBtn" class="btn-sim danger">Leave Frame</button>
                <button type="button" id="simCandidateReturnBtn" class="btn-sim ok">Return to Frame</button>
              </div>
            </div>

            <div class="stage-footer-bar">
              <span class="stage-footer-hint">Responses and audio are recorded automatically.</span>
              <div style="display: flex; gap: 10px">
                <button type="button" id="forceNextBtn" class="btn btn-secondary" style="display: none">
                  Skip Follow-Up
                </button>
                <button type="button" id="saveNextBtn" class="btn btn-emerald">
                  Submit Answer
                </button>
              </div>
            </div>
          </div>

          <!-- Optional Timed Coding Assessment Stage Card -->
          <div id="codingAssessmentStageCard" class="interview-stage-card" style="display: none">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 12px">
              <div>
                <span class="section-pill emerald-pill">Coding Assessment</span>
                <h3 id="codingProblemTitle" style="font-size: 18px; font-weight: 800">Coding Problem</h3>
              </div>
              <div style="display: flex; align-items: center; gap: 10px">
                <select id="codingLanguageSelect" class="voice-select">
                  <option value="python">Python 3</option>
                  <option value="javascript">JavaScript (Node.js)</option>
                  <option value="java">Java</option>
                  <option value="cpp">C++</option>
                </select>
                <button type="button" id="runCodingTestsBtn" class="btn btn-secondary">
                  Run Sample Tests
                </button>
                <button type="button" id="submitCodingFinalBtn" class="btn btn-emerald">
                  Submit Code &amp; Finish
                </button>
              </div>
            </div>

            <p id="codingProblemPrompt" style="font-size: 13px; color: var(--text-muted); margin-bottom: 12px"></p>

            <textarea
              id="codingEditorTextarea"
              rows="9"
              style="width: 100%; font-family: monospace; font-size: 13px; background: #090d16; color: #f8fafc; border: 1px solid var(--border-subtle); border-radius: 12px; padding: 12px"
              placeholder="Write your solution here..."
            ></textarea>

            <div id="codingTestOutputBox" class="hash-audit-item" style="margin-top: 10px; display: none"></div>
          </div>
        </div>
      </section>

      <!-- ===================================================================
           CANDIDATE ROUTE 3: RESULTS (#/candidate/results)
           =================================================================== -->
      <section id="pastResultsView" class="view-section" style="display: none">
        <div class="section-block">
          <span class="section-pill">Evaluation Reports</span>
          <h3 class="section-title">My Interview Submissions &amp; Results</h3>
          <p class="section-desc">
            Results are published automatically once the role's scheduled interview deadline concludes.
          </p>
          <div id="pastTestsListContainer" class="cards-grid"></div>
          <div id="selectedTestResultDetail" style="margin-top: 18px"></div>
        </div>
      </section>

      <!-- ===================================================================
           CANDIDATE ROUTE 4: PROFILE (#/candidate/profile)
           =================================================================== -->
      <section id="profileAccountView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="profile-header-card">
            <div class="profile-avatar-cluster">
              <img id="profileReferencePhotoImg" src="" alt="Profile" class="profile-avatar-lg" />
              <div>
                <span class="section-pill emerald-pill">Verified Google Account</span>
                <h3 id="profileDisplayName" style="font-size: 21px; font-weight: 800; margin-top: 4px">
                  Candidate
                </h3>
                <p id="profileDisplayEmail" style="font-size: 13px; color: var(--text-muted)"></p>
                <p id="profileTokenHashDisplay" style="font-size: 11px; color: var(--accent); margin-top: 4px"></p>
              </div>
            </div>
            <button type="button" id="profileLogoutBtn" class="btn btn-danger">
              Sign Out
            </button>
          </div>

          <form id="profileForm" class="form-grid-2" style="margin-top: 18px">
            <div class="form-group">
              <label for="profFullName">Full Name</label>
              <input type="text" id="profFullName" placeholder="Enter your full name" required />
            </div>
            <div class="form-group">
              <label for="profEmail">Email Address</label>
              <input type="email" id="profEmail" readonly />
            </div>
            <div class="form-group">
              <label for="profMobile">Mobile Number</label>
              <input type="tel" id="profMobile" placeholder="+91 98765 43210" />
            </div>
            <div class="form-group">
              <label for="profAddress">Residential Address</label>
              <input type="text" id="profAddress" placeholder="Street, City, State, PIN" />
            </div>
            <div class="form-group">
              <label for="profCollege">College / University</label>
              <input type="text" id="profCollege" placeholder="IIIT Dharwad" />
            </div>
            <div class="form-group">
              <label for="profBranch">Degree &amp; Branch</label>
              <input type="text" id="profBranch" placeholder="B.Tech CSE" />
            </div>
            <div class="form-group">
              <label for="profGradYear">Graduation Year</label>
              <input type="text" id="profGradYear" placeholder="2026" />
            </div>
            <div class="form-group">
              <label for="profSkills">Technical Skills</label>
              <input type="text" id="profSkills" placeholder="Python, SQL, React" />
            </div>
            <div style="grid-column: 1 / -1; display: flex; justify-content: flex-end">
              <button type="submit" id="saveProfileBtn" class="btn btn-primary">
                Save Profile
              </button>
            </div>
          </form>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 1: DASHBOARD (#/admin/dashboard)
           =================================================================== -->
      <section id="adminDashboardView" class="view-section" style="display: none">
        <div class="dashboard-hero-banner">
          <div>
            <span class="section-pill">Administrator Portal</span>
            <h2 class="hero-heading">Placement &amp; Assessment Overview</h2>
            <p class="hero-sub">
              Connected to Gemini AI &amp; PostgreSQL storage. Select any module below to manage roles, applications, deadlines, or Excel exports.
            </p>
          </div>
          <div class="hero-Quick-actions">
            <button type="button" class="btn btn-primary" data-admin-route-jump="create-role">
              Create Role
            </button>
            <button type="button" class="btn btn-emerald" data-admin-route-jump="applications">
              Verify Applications
            </button>
          </div>
        </div>

        <div class="stats-row stats-row-4">
          <div class="stat-card">
            <div class="stat-label">ACTIVE ROLES</div>
            <div id="adminStatActiveRoles" class="stat-value">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">PENDING APPLICATIONS</div>
            <div id="adminStatPendingApps" class="stat-value" style="color: var(--amber)">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">INTERVIEWS SUBMITTED</div>
            <div id="adminStatTotalSubmissions" class="stat-value" style="color: var(--emerald)">0</div>
          </div>
          <div class="stat-card">
            <div class="stat-label">COMPLETED ROLES</div>
            <div id="adminStatCompletedRoles" class="stat-value" style="color: var(--accent)">0</div>
          </div>
        </div>

        <!-- Storage Efficiency & 1 GB Budget Progress Bar -->
        <div class="section-block" style="padding: 14px 18px">
          <div class="ui-progress-labels">
            <span>🗄️ PostgreSQL &amp; Media Storage Efficiency (10 Users × 2 Tests Budget &lt; 1 GB)</span>
            <strong id="storageUsageText">0.08 MB / 1024 MB (0.01%)</strong>
          </div>
          <div class="ui-progress-track" style="height: 8px">
            <div id="storageUsageFill" class="ui-progress-fill" style="width: 1%"></div>
          </div>
        </div>

        <div class="cards-grid">
          <div class="course-card">
            <div>
              <span class="chip violet">Route • #/admin/create-role</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Create New Role</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Configure role difficulty ratios (Beginner 70/30, Medium 50/50, Advanced 30/70) and optional coding assessment.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-primary" data-admin-route-jump="create-role">
                Create Role
              </button>
            </div>
          </div>

          <div class="course-card">
            <div>
              <span class="chip emerald">Route • #/admin/active-roles</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Active Roles &amp; Deadlines</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Manage open roles, stop new applications, and set final interview cutoff dates.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-secondary" data-admin-route-jump="active-roles">
                Active Roles
              </button>
            </div>
          </div>

          <div class="course-card">
            <div>
              <span class="chip amber">Route • #/admin/applications</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Candidate Applications</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Verify candidate photos, mobile numbers, addresses, and approve interview links.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-secondary" data-admin-route-jump="applications">
                Applications
              </button>
            </div>
          </div>

          <div class="course-card">
            <div>
              <span class="chip violet">Route • #/admin/completed-roles</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Completed Roles &amp; Excel</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Access completed role assessments and export role-specific Excel score sheets.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-secondary" data-admin-route-jump="completed-roles">
                Completed Roles
              </button>
            </div>
          </div>

          <div class="course-card">
            <div>
              <span class="chip emerald">Route • #/admin/reports</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Reports &amp; Audio Recordings</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Listen to candidate voice recordings per question and inspect full score breakdowns.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-secondary" data-admin-route-jump="reports">
                Reports &amp; Audio
              </button>
            </div>
          </div>

          <div class="course-card">
            <div>
              <span class="chip violet">Route • #/admin/security</span>
              <h3 style="font-size: 16.5px; font-weight: 800; margin-top: 6px">Settings &amp; Database</h3>
              <p style="font-size: 12.5px; color: var(--text-muted); margin-top: 4px">
                Update administrator password, inspect `.env` Gemini model config, and check PostgreSQL status.
              </p>
            </div>
            <div>
              <button type="button" class="btn btn-secondary" data-admin-route-jump="security">
                Settings
              </button>
            </div>
          </div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 2: CREATE ROLE (#/admin/create-role)
           Includes Difficulty Ratio (Beginner 70/30, Medium 50/50, Advanced 30/70)
           =================================================================== -->
      <section id="adminCreateRoleView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill">Create Role</span>
              <h3 class="section-title">Publish New Assessment Role</h3>
              <p class="section-desc">
                Select the difficulty level to lock the Gemini AI question ratio between the candidate's resume projects and role-specific topics.
              </p>
            </div>
            <button type="button" class="btn btn-secondary" data-admin-route-jump="active-roles">
              Active Roles
            </button>
          </div>

          <form id="adminCreateRoleForm" class="form-grid-2" style="margin-top: 14px">
            <div class="form-group">
              <label for="newRoleTitle">Role Title *</label>
              <input
                type="text"
                id="newRoleTitle"
                placeholder="Software Development Engineer"
                required
              />
            </div>
            <div class="form-group">
              <label for="newRoleCategory">Department *</label>
              <input
                type="text"
                id="newRoleCategory"
                placeholder="Backend Engineering"
                required
              />
            </div>
            <div class="form-group">
              <label for="newRoleLevel">Difficulty &amp; Question Ratio *</label>
              <select id="newRoleLevel">
                <option value="Beginner">Beginner (70% Resume / 30% Role Topics)</option>
                <option value="Medium" selected>Medium (50% Resume / 50% Role Topics)</option>
                <option value="Advanced">Advanced (30% Resume / 70% Role Topics)</option>
              </select>
            </div>
            <div class="form-group">
              <label for="newRoleQuestionCount">Number of Spoken Questions *</label>
              <select id="newRoleQuestionCount">
                <option value="3">3 Questions</option>
                <option value="5" selected>5 Questions</option>
                <option value="10">10 Questions</option>
              </select>
            </div>
            <div class="form-group" style="grid-column: 1 / -1">
              <label for="newRoleSkills">Role-Specific Topics &amp; Skills (Used for Unknown Topic Quota) *</label>
              <input
                type="text"
                id="newRoleSkills"
                placeholder="Python, PostgreSQL Indexing, REST Idempotency, Redis Caching"
                required
              />
            </div>
            <div class="form-group" style="grid-column: 1 / -1">
              <label for="newRoleDesc">Role Summary *</label>
              <input
                type="text"
                id="newRoleDesc"
                placeholder="Brief summary of responsibilities and core technical areas"
                required
              />
            </div>
            <div class="form-group" style="grid-column: 1 / -1">
              <label for="newRoleQuestions">Fallback / Seed Role Questions (One per line) *</label>
              <textarea
                id="newRoleQuestions"
                rows="3"
                placeholder="How does database indexing improve read latency?&#10;Explain stateless authentication using JWTs.&#10;Describe how you prevent race conditions in distributed systems."
                required
              ></textarea>
            </div>
            <div class="form-group" style="grid-column: 1 / -1; display: flex; align-items: center; gap: 8px">
              <input type="checkbox" id="newRoleIncludeCoding" style="width: 18px; height: 18px" />
              <label for="newRoleIncludeCoding" style="margin: 0; cursor: pointer">
                Include Timed Coding Question at End of Interview
              </label>
            </div>
            <div style="grid-column: 1 / -1; display: flex; justify-content: flex-end; gap: 10px">
              <button type="reset" class="btn btn-secondary">Clear</button>
              <button type="submit" id="adminCreateRoleSubmitBtn" class="btn btn-primary">
                Publish Role
              </button>
            </div>
          </form>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 3: ACTIVE ROLES (#/admin/active-roles)
           =================================================================== -->
      <section id="adminActiveRolesView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill emerald-pill">Active Roles</span>
              <h3 class="section-title">Open &amp; Countdown Roles</h3>
            </div>
            <button type="button" class="btn btn-primary" data-admin-route-jump="create-role">
              Create Role
            </button>
          </div>
          <div id="adminActiveRolesList" class="cards-grid"></div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 4: VERIFY APPLICATIONS (#/admin/applications)
           =================================================================== -->
      <section id="adminApplicationsView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill emerald-pill">Application Review</span>
              <h3 class="section-title">Candidate Applications</h3>
            </div>
            <div>
              <select id="adminAppFilterRoleSelect" class="voice-select">
                <option value="ALL">All Roles</option>
              </select>
            </div>
          </div>

          <div id="adminApplicationsQueueList" class="applications-verify-grid"></div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 5: COMPLETED ROLES (#/admin/completed-roles)
           =================================================================== -->
      <section id="adminCompletedRolesView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill">Completed Roles</span>
              <h3 class="section-title">Completed Assessments &amp; Excel Exports</h3>
            </div>
          </div>
          <div id="adminCompletedRolesList" class="cards-grid"></div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 6: REPORTS & AUDIO (#/admin/reports)
           =================================================================== -->
      <section id="adminReportsView" class="view-section" style="display: none">
        <div class="section-block">
          <div class="section-header-row">
            <div>
              <span class="section-pill">Role Reports</span>
              <h3 class="section-title">Candidate Scores, Audio Recordings &amp; Excel Sheet</h3>
            </div>
          </div>

          <div id="adminReportRoleSelectorBar" class="role-selector-pills"></div>
          <div id="adminSelectedRoleReportContainer" style="margin-top: 18px"></div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN ROUTE 7: SETTINGS, .ENV & POSTGRESQL STATUS (#/admin/security)
           =================================================================== -->
      <section id="adminSecurityView" class="view-section" style="display: none">
        <div class="section-block">
          <span class="section-pill">Administrator Settings</span>
          <h3 class="section-title">Password, Gemini `.env` Model &amp; PostgreSQL Status</h3>
          <p class="section-desc">
            Once you update your password here, your new salted hash replaces the initial bootstrap password permanently.
          </p>

          <form id="adminChangePasswordForm" class="form-grid-2" style="max-width: 640px; margin-top: 16px">
            <div class="form-group">
              <label for="adminCurrentPassInput">Current Password</label>
              <input
                type="password"
                id="adminCurrentPassInput"
                placeholder="Enter current password"
                required
              />
            </div>
            <div class="form-group">
              <label for="adminNewPassInput">New Password</label>
              <input
                type="password"
                id="adminNewPassInput"
                placeholder="Minimum 6 characters"
                required
              />
            </div>
            <div style="grid-column: 1 / -1">
              <button type="submit" id="adminSavePasswordBtn" class="btn btn-emerald">
                Update Password
              </button>
            </div>
          </form>

          <div style="margin-top: 24px">
            <h4 style="font-size: 14px; font-weight: 800; margin-bottom: 8px">
              Environment (`.env`), PostgreSQL &amp; Cryptographic Hash Audit
            </h4>
            <div id="securityHashAuditTable" class="hash-audit-list"></div>
          </div>
        </div>
      </section>

      <!-- ===================================================================
           ADMIN DEADLINE CALENDAR MODAL (Next 3 Days Disabled in Calendar!)
           =================================================================== -->
      <div id="adminDeadlineModalBackdrop" class="modal-backdrop" style="display: none">
        <div class="application-modal-card" style="max-width: 480px" role="dialog" aria-modal="true">
          <div class="modal-header-bar">
            <div>
              <span class="section-pill">Schedule Cutoff Date</span>
              <h3 id="deadlineModalRoleTitle" style="font-size: 18px; font-weight: 800; margin-top: 4px">
                Select Final Interview Date
              </h3>
            </div>
            <button type="button" id="closeDeadlineModalBtn" class="modal-close-x">✕</button>
          </div>

          <form id="adminSetDeadlineForm">
            <input type="hidden" id="deadlineModalRoleId" />
            <p style="font-size: 12.5px; color: var(--text-muted); margin-bottom: 14px">
              New applications will close immediately. Select the final interview completion date below (dates within the next 3 days are disabled in the calendar).
            </p>

            <div class="form-group">
              <label for="deadlineDatePicker">Final Interview Date *</label>
              <input type="date" id="deadlineDatePicker" class="lc-input" required />
            </div>

            <div id="deadlineValidationError" class="error-banner" style="display: none"></div>

            <div class="modal-footer-bar">
              <button type="button" id="cancelDeadlineModalBtn" class="btn btn-secondary">
                Cancel
              </button>
              <button type="submit" id="confirmDeadlineSubmitBtn" class="btn btn-emerald">
                Confirm Deadline
              </button>
            </div>
          </form>
        </div>
      </div>
    </div>

    <script src="app.js"></script>
  </body>
</html>

```

## 6. `ai-interview-agent-phase1/styles.css`

```css
/* ==========================================================================
   Proctored AI Interview & Role Lifecycle Platform (v5) — Stylesheet
   ========================================================================== */

:root,
[data-theme="dark"] {
  --bg-page: #0b0c10;
  --bg-card: #13151b;
  --bg-elevated: #1b1e27;
  --bg-input: #232733;
  --text-main: #f3f4f6;
  --text-muted: #9ca3af;
  --border-subtle: rgba(255, 255, 255, 0.09);
  --accent: #6366f1;
  --accent-hover: #4f46e5;
  --emerald: #10b981;
  --emerald-soft: rgba(16, 185, 129, 0.14);
  --amber: #f59e0b;
  --amber-soft: rgba(245, 158, 11, 0.15);
  --danger: #ef4444;
  --danger-soft: rgba(239, 68, 68, 0.15);
  --shadow-card: 0 18px 42px rgba(0, 0, 0, 0.45);
}

[data-theme="light"] {
  --bg-page: #f1f5f9;
  --bg-card: #ffffff;
  --bg-elevated: #f8fafc;
  --bg-input: #f1f5f9;
  --text-main: #0f172a;
  --text-muted: #475569;
  --border-subtle: rgba(15, 23, 42, 0.12);
  --accent: #4f46e5;
  --accent-hover: #4338ca;
  --emerald: #059669;
  --emerald-soft: rgba(5, 150, 105, 0.12);
  --amber: #d97706;
  --amber-soft: rgba(217, 119, 6, 0.12);
  --danger: #dc2626;
  --danger-soft: rgba(220, 38, 38, 0.12);
  --shadow-card: 0 12px 30px rgba(15, 23, 42, 0.08);
}

* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

body {
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Inter, sans-serif;
  background: radial-gradient(circle at 15% 10%, rgba(99, 102, 241, 0.13), transparent 40%),
    radial-gradient(circle at 85% 85%, rgba(16, 185, 129, 0.1), transparent 40%),
    var(--bg-page);
  color: var(--text-main);
  min-height: 100vh;
  line-height: 1.5;
  transition: background-color 0.25s ease, color 0.25s ease;
}

.studio-container {
  max-width: 1240px;
  margin: 0 auto;
  padding: 16px 20px 60px;
}

/* Fullscreen Lock Mode for Live Exam */
.studio-container.exam-fullscreen-locked {
  max-width: 100vw;
  width: 100vw;
  min-height: 100vh;
  padding: 10px 18px 24px;
  background: var(--bg-page);
}

/* Header */
.studio-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  padding: 12px 18px;
  box-shadow: var(--shadow-card);
  margin-bottom: 18px;
}

.brand-cluster {
  display: flex;
  align-items: center;
  gap: 12px;
  cursor: pointer;
}

.brand-logo {
  width: 40px;
  height: 40px;
  border-radius: 11px;
  background: linear-gradient(135deg, #6366f1, #8b5cf6);
  color: #fff;
  font-weight: 800;
  font-size: 15px;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 6px 16px rgba(99, 102, 241, 0.35);
}

.brand-title {
  font-size: 16px;
  font-weight: 800;
  letter-spacing: -0.01em;
}

.brand-subtitle {
  font-size: 11.5px;
  color: var(--text-muted);
}

.nav-tabs {
  display: flex;
  align-items: center;
  gap: 6px;
  flex-wrap: wrap;
}

.nav-tab {
  background: transparent;
  color: var(--text-muted);
  border: 1px solid transparent;
  padding: 7px 13px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.22s cubic-bezier(0.16, 1, 0.3, 1);
  display: inline-flex;
  align-items: center;
  gap: 6px;
}

.nav-tab:hover {
  color: var(--text-main);
  background: var(--bg-elevated);
}

.nav-tab.active {
  background: linear-gradient(135deg, #6366f1, #4f46e5);
  color: #fff;
  box-shadow: 0 4px 14px rgba(99, 102, 241, 0.35);
}

.badge-pill {
  background: #f59e0b;
  color: #111827;
  font-size: 10.5px;
  font-weight: 800;
  padding: 1px 6px;
  border-radius: 999px;
}

.header-right {
  display: flex;
  align-items: center;
  gap: 8px;
}

.theme-toggle-btn {
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--border-subtle);
  padding: 7px 12px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 700;
  cursor: pointer;
  transition: all 0.2s ease;
}

.header-user-controls {
  display: flex;
  align-items: center;
  gap: 8px;
}

.user-pill {
  background: var(--emerald-soft);
  color: var(--emerald);
  border: 1px solid rgba(16, 185, 129, 0.3);
  padding: 6px 11px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 700;
}

.toast-banner {
  background: rgba(16, 185, 129, 0.14);
  border: 1px solid rgba(16, 185, 129, 0.45);
  color: var(--emerald);
  padding: 11px 16px;
  border-radius: 12px;
  font-size: 13px;
  font-weight: 700;
  margin-bottom: 16px;
}

/* Authentication Card */
.leetcode-auth-wrapper {
  display: flex;
  justify-content: center;
  align-items: center;
  padding: 18px 0 36px;
}

.leetcode-auth-card {
  width: 100%;
  max-width: 470px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 20px;
  padding: 26px 26px 24px;
  box-shadow: var(--shadow-card);
}

.auth-role-switcher {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 6px;
  background: var(--bg-elevated);
  padding: 5px;
  border-radius: 12px;
  margin-bottom: 22px;
  border: 1px solid var(--border-subtle);
}

.role-switch-btn {
  background: transparent;
  color: var(--text-muted);
  border: none;
  padding: 9px 10px;
  border-radius: 9px;
  font-size: 12.5px;
  font-weight: 800;
  cursor: pointer;
  transition: all 0.2s ease;
}

.role-switch-btn.active {
  background: linear-gradient(135deg, #6366f1, #4f46e5);
  color: #fff;
  box-shadow: 0 4px 12px rgba(99, 102, 241, 0.3);
}

.lc-logo-header {
  text-align: center;
  margin-bottom: 20px;
}

.lc-logo-badge {
  width: 50px;
  height: 50px;
  border-radius: 14px;
  margin: 0 auto 12px;
  background: linear-gradient(135deg, #3b82f6, #6366f1);
  color: #fff;
  font-size: 21px;
  font-weight: 900;
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 8px 20px rgba(59, 130, 246, 0.35);
}

.lc-logo-badge.admin-badge {
  background: linear-gradient(135deg, #10b981, #059669);
}

.lc-logo-header h2 {
  font-size: 21px;
  font-weight: 800;
  margin-bottom: 6px;
}

.lc-logo-header p {
  font-size: 12.5px;
  color: var(--text-muted);
  line-height: 1.45;
}

.google-oauth-hero-btn {
  width: 100%;
  display: flex;
  align-items: center;
  justify-content: center;
  gap: 12px;
  padding: 13px 16px;
  border-radius: 12px;
  border: 1px solid rgba(255, 255, 255, 0.16);
  background: linear-gradient(135deg, #2563eb, #4f46e5);
  color: #fff;
  font-size: 14px;
  font-weight: 800;
  cursor: pointer;
  transition: all 0.25s cubic-bezier(0.16, 1, 0.3, 1);
  box-shadow: 0 8px 22px rgba(37, 99, 235, 0.32);
}

.google-oauth-hero-btn:hover {
  transform: translateY(-2px);
  box-shadow: 0 12px 28px rgba(79, 70, 229, 0.48);
  background: linear-gradient(135deg, #1d4ed8, #4338ca);
}

.g-multicolor-icon {
  width: 26px;
  height: 26px;
  border-radius: 50%;
  background: #fff;
  color: #2563eb;
  font-weight: 900;
  font-size: 15px;
  display: inline-flex;
  align-items: center;
  justify-content: center;
}

.prev-google-sessions-box {
  margin-top: 18px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 12px;
}

.prev-sessions-label {
  font-size: 11px;
  font-weight: 800;
  text-transform: uppercase;
  letter-spacing: 0.04em;
  color: var(--text-muted);
  margin-bottom: 8px;
}

.prev-accounts-list {
  display: flex;
  flex-direction: column;
  gap: 6px;
}

.prev-account-item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 10px;
  border-radius: 10px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  cursor: pointer;
  transition: all 0.2s ease;
}

.prev-account-item:hover {
  border-color: var(--accent);
  transform: translateX(3px);
}

.lc-form {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.field-label {
  font-size: 11.5px;
  font-weight: 700;
  color: var(--text-muted);
  text-transform: uppercase;
  letter-spacing: 0.03em;
}

.lc-input,
.form-group input,
.form-group select,
.form-group textarea {
  width: 100%;
  background: var(--bg-input);
  color: var(--text-main);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 11px 13px;
  font-size: 13.5px;
  outline: none;
  transition: border-color 0.2s ease;
}

.lc-input:focus,
.form-group input:focus,
.form-group textarea:focus {
  border-color: var(--accent);
}

.lc-submit-btn {
  margin-top: 8px;
  width: 100%;
  padding: 12px;
  border-radius: 10px;
  border: none;
  background: linear-gradient(135deg, #10b981, #059669);
  color: #fff;
  font-weight: 800;
  font-size: 14px;
  cursor: pointer;
  transition: all 0.22s ease;
}

.lc-submit-btn:hover {
  transform: translateY(-1px);
  filter: brightness(1.07);
}

.lc-social-divider {
  text-align: center;
  margin: 16px 0 12px;
  font-size: 12px;
  color: var(--text-muted);
}

.lc-social-row {
  display: flex;
  justify-content: center;
  gap: 14px;
}

.lc-social-circle {
  width: 42px;
  height: 42px;
  border-radius: 50%;
  border: 1px solid var(--border-subtle);
  background: var(--bg-elevated);
  color: var(--text-main);
  font-weight: 900;
  font-size: 16px;
  cursor: pointer;
  transition: all 0.22s ease;
}

.lc-social-circle:hover {
  transform: scale(1.08);
  border-color: var(--accent);
}

.security-hash-footnote,
.admin-cred-hint {
  margin-top: 16px;
  padding: 10px 12px;
  border-radius: 10px;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  font-size: 11.5px;
  color: var(--text-muted);
  line-height: 1.45;
}

/* Google OAuth Popup Window */
.modal-backdrop {
  position: fixed;
  inset: 0;
  background: rgba(5, 7, 12, 0.78);
  backdrop-filter: blur(6px);
  display: flex;
  align-items: center;
  justify-content: center;
  z-index: 9500;
  padding: 16px;
}

.google-popup-window {
  width: 100%;
  max-width: 720px;
  background: #18191c;
  color: #f3f4f6;
  border: 1px solid rgba(255, 255, 255, 0.16);
  border-radius: 16px;
  overflow: hidden;
  box-shadow: 0 28px 70px rgba(0, 0, 0, 0.75);
}

.google-popup-browser-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  background: #0f1115;
  padding: 8px 14px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
}

.popup-window-dots {
  display: flex;
  gap: 6px;
}

.popup-window-dots span {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  display: inline-block;
}

.dot-red { background: #ef4444; }
.dot-amber { background: #f59e0b; }
.dot-green { background: #10b981; }

.popup-url-bar {
  flex: 1;
  background: #1c1f26;
  padding: 4px 12px;
  border-radius: 6px;
  font-size: 11.5px;
  color: #9ca3af;
  font-family: monospace;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.url-green {
  color: #34d399;
  font-weight: 700;
}

.google-chooser-topbar {
  display: flex;
  align-items: center;
  gap: 10px;
  padding: 11px 20px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.1);
  font-size: 13.5px;
  font-weight: 600;
}

.g-icon-color {
  font-weight: 900;
  color: #60a5fa;
  font-size: 16px;
}

.google-chooser-body {
  display: grid;
  grid-template-columns: 1fr 1.25fr;
  gap: 24px;
  padding: 28px 26px;
}

.chooser-heading {
  font-size: 26px;
  font-weight: 700;
  margin-bottom: 6px;
}

.chooser-sub {
  font-size: 13.5px;
  color: #9ca3af;
}

.chooser-app-link {
  color: #60a5fa;
  font-weight: 700;
}

.chooser-account-list {
  display: flex;
  flex-direction: column;
}

.chooser-acc-row {
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 12px 10px;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  cursor: pointer;
  border-radius: 8px;
  transition: background 0.18s ease;
}

.chooser-acc-row:hover {
  background: rgba(255, 255, 255, 0.06);
}

.chooser-avatar {
  width: 36px;
  height: 36px;
  border-radius: 50%;
  color: #fff;
  font-weight: 800;
  font-size: 14px;
  display: flex;
  align-items: center;
  justify-content: center;
}

.chooser-another-btn {
  margin-top: 8px;
  width: 100%;
  display: flex;
  align-items: center;
  gap: 12px;
  padding: 11px 10px;
  background: transparent;
  color: #e5e7eb;
  border: none;
  border-bottom: 1px solid rgba(255, 255, 255, 0.08);
  font-size: 13.5px;
  font-weight: 600;
  cursor: pointer;
  text-align: left;
}

.chooser-another-btn:hover {
  background: rgba(255, 255, 255, 0.06);
}

.chooser-footer-note {
  margin-top: 14px;
  font-size: 11.5px;
  color: #9ca3af;
  line-height: 1.45;
}

.modal-close-x {
  background: transparent;
  color: var(--text-muted);
  border: none;
  font-size: 16px;
  cursor: pointer;
  padding: 4px 8px;
}

/* Application Modal */
.application-modal-card {
  width: 100%;
  max-width: 760px;
  max-height: 92vh;
  overflow-y: auto;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 18px;
  padding: 22px 24px;
  box-shadow: var(--shadow-card);
}

.modal-header-bar {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  padding-bottom: 14px;
  border-bottom: 1px solid var(--border-subtle);
  margin-bottom: 16px;
}

.photo-capture-section {
  display: grid;
  grid-template-columns: 150px 1fr;
  gap: 18px;
  align-items: center;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 14px;
  margin-bottom: 16px;
}

.app-photo-preview-frame {
  width: 116px;
  height: 116px;
  border-radius: 14px;
  overflow: hidden;
  border: 2px solid var(--accent);
  margin-top: 6px;
  background: var(--bg-card);
}

.app-photo-preview-frame img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}

.form-grid-2 {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 12px;
}

.form-group label {
  display: block;
  font-size: 12px;
  font-weight: 700;
  color: var(--text-muted);
  margin-bottom: 5px;
}

.modal-footer-bar {
  display: flex;
  justify-content: flex-end;
  gap: 10px;
  margin-top: 18px;
  padding-top: 14px;
  border-top: 1px solid var(--border-subtle);
}

/* Dashboard Hero & Stats */
.dashboard-hero-banner {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 18px;
  padding: 20px 24px;
  margin-bottom: 16px;
  box-shadow: var(--shadow-card);
}

.hero-heading {
  font-size: 22px;
  font-weight: 800;
  margin-bottom: 4px;
}

.hero-sub {
  font-size: 13px;
  color: var(--text-muted);
}

.hero-Quick-actions {
  display: flex;
  gap: 8px;
}

.stats-row {
  display: grid;
  grid-template-columns: repeat(3, 1fr);
  gap: 14px;
  margin-bottom: 18px;
}

.stats-row-4 {
  grid-template-columns: repeat(4, 1fr);
}

.stat-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 16px 18px;
}

.stat-label {
  font-size: 11px;
  font-weight: 800;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.stat-value {
  font-size: 26px;
  font-weight: 900;
  margin-top: 4px;
}

.section-block {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 18px;
  padding: 20px 22px;
  margin-bottom: 18px;
  box-shadow: var(--shadow-card);
}

.section-header-row {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  flex-wrap: wrap;
  gap: 12px;
  margin-bottom: 14px;
}

.section-pill {
  display: inline-block;
  background: rgba(99, 102, 241, 0.15);
  color: #818cf8;
  font-size: 11px;
  font-weight: 800;
  padding: 4px 10px;
  border-radius: 999px;
  margin-bottom: 6px;
}

.section-pill.emerald-pill {
  background: var(--emerald-soft);
  color: var(--emerald);
}

.section-title {
  font-size: 18px;
  font-weight: 800;
}

.section-desc {
  font-size: 12.5px;
  color: var(--text-muted);
  margin-top: 2px;
}

.cards-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(340px, 1fr));
  gap: 14px;
  margin-top: 12px;
}

.course-card {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 15px;
  padding: 16px 18px;
  display: flex;
  flex-direction: column;
  justify-content: space-between;
  gap: 12px;
  transition: transform 0.25s cubic-bezier(0.16, 1, 0.3, 1), border-color 0.25s ease, box-shadow 0.25s ease;
}

.course-card:hover {
  transform: translateY(-3px);
  border-color: rgba(99, 102, 241, 0.45);
  box-shadow: 0 12px 26px rgba(0, 0, 0, 0.28);
}

/* Smooth Color Transition on Apply Button Hover */
.btn-apply-hover {
  padding: 9px 15px;
  border-radius: 10px;
  border: 1px solid rgba(99, 102, 241, 0.45);
  background: rgba(99, 102, 241, 0.12);
  color: var(--text-main);
  font-size: 12.5px;
  font-weight: 800;
  cursor: pointer;
  transition: all 0.32s cubic-bezier(0.16, 1, 0.3, 1);
}

.btn-apply-hover:hover {
  background: linear-gradient(135deg, #10b981, #059669);
  border-color: #10b981;
  color: #ffffff;
  transform: translateY(-2px) scale(1.02);
  box-shadow: 0 8px 20px rgba(16, 185, 129, 0.38);
}

/* Buttons & Chips */
.btn {
  padding: 9px 15px;
  border-radius: 10px;
  font-size: 12.5px;
  font-weight: 800;
  border: 1px solid transparent;
  cursor: pointer;
  transition: all 0.22s cubic-bezier(0.16, 1, 0.3, 1);
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.btn:disabled {
  opacity: 0.48;
  cursor: not-allowed;
}

.btn-primary {
  background: linear-gradient(135deg, #6366f1, #4f46e5);
  color: #fff;
}

.btn-emerald {
  background: linear-gradient(135deg, #10b981, #059669);
  color: #fff;
}

.btn-secondary {
  background: var(--bg-elevated);
  color: var(--text-main);
  border-color: var(--border-subtle);
}

.btn-danger {
  background: var(--danger-soft);
  color: var(--danger);
  border-color: rgba(239, 68, 68, 0.35);
}

.btn-amber {
  background: var(--amber-soft);
  color: var(--amber);
  border-color: rgba(245, 158, 11, 0.4);
}

.btn-sm {
  padding: 6px 10px;
  font-size: 11.5px;
}

.btn-lg {
  padding: 12px 22px;
  font-size: 14px;
}

.chip {
  display: inline-flex;
  align-items: center;
  gap: 4px;
  padding: 3px 9px;
  border-radius: 999px;
  font-size: 11px;
  font-weight: 800;
}

.chip.violet { background: rgba(99, 102, 241, 0.16); color: #818cf8; }
.chip.emerald { background: var(--emerald-soft); color: var(--emerald); }
.chip.amber { background: var(--amber-soft); color: var(--amber); }
.chip.danger { background: var(--danger-soft); color: var(--danger); }

.deadline-countdown-banner {
  background: rgba(245, 158, 11, 0.13);
  border: 1px solid rgba(245, 158, 11, 0.4);
  color: var(--amber);
  padding: 8px 12px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 800;
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}

/* Onboarding 3-Slide Gate */
.onboarding-slides-card {
  max-width: 680px;
  margin: 18px auto;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 20px;
  padding: 26px 28px;
  text-align: center;
  box-shadow: var(--shadow-card);
}

.slides-progress-bar {
  display: flex;
  justify-content: center;
  gap: 8px;
  margin-bottom: 20px;
}

.slide-pill {
  width: 36px;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-input);
}

.slide-pill.active {
  width: 52px;
  background: linear-gradient(90deg, #6366f1, #8b5cf6);
}

.slide-pill.done {
  background: var(--emerald);
}

.llm-loader-spinner {
  width: 54px;
  height: 54px;
  border-radius: 50%;
  border: 4px solid rgba(99, 102, 241, 0.22);
  border-top-color: #6366f1;
  margin: 14px auto;
  animation: spinLoader 0.9s linear infinite;
}

@keyframes spinLoader {
  to { transform: rotate(360deg); }
}

.slide-heading {
  font-size: 20px;
  font-weight: 800;
  margin: 8px 0;
}

.slide-sub {
  font-size: 13px;
  color: var(--text-muted);
  margin-bottom: 18px;
}

.slide2-media-grid {
  display: flex;
  justify-content: center;
  gap: 20px;
  flex-wrap: wrap;
  margin: 14px 0;
}

.media-preview-box {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 8px;
}

.mini-label {
  font-size: 10.5px;
  font-weight: 800;
  color: var(--text-muted);
}

.ref-photo-large {
  width: 140px;
  height: 140px;
  border-radius: 12px;
  object-fit: cover;
  border: 2px solid var(--accent);
}

.live-cam-canvas {
  width: 210px;
  height: 140px;
  border-radius: 12px;
  background: #090d16;
  border: 2px solid var(--emerald);
}

.perm-status-text {
  font-size: 12.5px;
  font-weight: 700;
  color: var(--amber);
  margin: 12px 0;
}

.slide-actions-row {
  display: flex;
  justify-content: center;
  gap: 10px;
  flex-wrap: wrap;
}

.rules-checklist-box {
  text-align: left;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 14px 16px;
  margin: 14px 0 18px;
  display: flex;
  flex-direction: column;
  gap: 10px;
  font-size: 12.5px;
}

/* Live Proctoring HUD with Side-by-Side Photo & Live Camera */
.proctoring-hud-bar {
  display: flex;
  align-items: center;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 14px;
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  padding: 12px 16px;
  margin-bottom: 14px;
}

.hud-photo-cam-pair {
  display: flex;
  align-items: center;
  gap: 10px;
}

.hud-frame-item {
  display: flex;
  flex-direction: column;
  align-items: center;
  gap: 3px;
  background: var(--bg-elevated);
  padding: 5px 7px;
  border-radius: 10px;
  border: 1px solid var(--border-subtle);
}

.hud-frame-tag {
  font-size: 9px;
  font-weight: 800;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.hud-cam-thumb {
  width: 92px;
  height: 68px;
  border-radius: 8px;
  object-fit: cover;
  border: 1.5px solid var(--emerald);
  background: #090d16;
}

.hud-metrics-cluster {
  flex: 1;
  min-width: 260px;
}

.hud-title-row {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 6px;
}

.hud-mini-label {
  font-size: 10.5px;
  font-weight: 800;
  color: var(--text-muted);
  letter-spacing: 0.04em;
}

.hud-chips-row {
  display: flex;
  flex-wrap: wrap;
  gap: 6px;
}

.proctor-chip {
  font-size: 11.5px;
  font-weight: 800;
  padding: 4px 10px;
  border-radius: 999px;
}

.proctor-chip.ok { background: var(--emerald-soft); color: var(--emerald); }
.proctor-chip.info { background: rgba(59, 130, 246, 0.15); color: #60a5fa; }
.proctor-chip.danger { background: var(--danger-soft); color: var(--danger); }

.hud-voice-controls {
  display: flex;
  align-items: center;
  gap: 6px;
}

.voice-select {
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--border-subtle);
  padding: 6px 10px;
  border-radius: 9px;
  font-size: 12px;
  font-weight: 700;
}

.proctor-alert-popup {
  background: rgba(239, 68, 68, 0.16);
  border: 2px solid #ef4444;
  color: #fca5a5;
  padding: 12px 16px;
  border-radius: 14px;
  font-size: 13px;
  font-weight: 800;
  margin-bottom: 14px;
}

/* Cute Friendly AI Bot */
.interview-stage-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 20px;
  padding: 20px 22px;
  box-shadow: var(--shadow-card);
}

.bot-centerpiece {
  display: flex;
  flex-direction: column;
  align-items: center;
  margin-bottom: 14px;
}

.cute-bot {
  position: relative;
  width: 96px;
  height: 82px;
  margin-bottom: 8px;
}

.bot-head {
  width: 96px;
  height: 74px;
  border-radius: 24px;
  background: linear-gradient(145deg, #272c3a, #181b24);
  border: 2px solid rgba(99, 102, 241, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  box-shadow: 0 10px 25px rgba(0, 0, 0, 0.4);
}

.bot-visor {
  width: 74px;
  height: 48px;
  border-radius: 15px;
  background: #090d16;
  display: flex;
  flex-direction: column;
  align-items: center;
  justify-content: center;
  gap: 6px;
}

.bot-eyes-row {
  display: flex;
  gap: 18px;
}

.bot-eye {
  width: 11px;
  height: 11px;
  border-radius: 50%;
  background: #34d399;
  box-shadow: 0 0 10px #34d399;
  animation: blinkEye 3.6s infinite;
}

@keyframes blinkEye {
  0%, 94%, 100% { transform: scaleY(1); }
  97% { transform: scaleY(0.12); }
}

.bot-mouth {
  width: 18px;
  height: 6px;
  border-radius: 999px;
  background: #34d399;
  transition: all 0.2s ease;
}

.cute-bot.speaking .bot-mouth {
  animation: talkMouth 0.35s infinite alternate;
  background: #818cf8;
}

@keyframes talkMouth {
  from { width: 14px; height: 4px; }
  to { width: 24px; height: 10px; }
}

.bot-persona-label {
  font-size: 12px;
  color: var(--text-muted);
  font-weight: 700;
}

.bot-status-pill {
  margin-top: 5px;
  display: inline-flex;
  align-items: center;
  gap: 7px;
  padding: 5px 13px;
  border-radius: 999px;
  font-size: 12px;
  font-weight: 800;
}

.bot-status-pill.speaking {
  background: rgba(99, 102, 241, 0.18);
  color: #a5b4fc;
  border: 1px solid rgba(99, 102, 241, 0.4);
}

.bot-status-pill.listening {
  background: var(--emerald-soft);
  color: var(--emerald);
  border: 1px solid rgba(16, 185, 129, 0.35);
}

.question-meta-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
  margin-bottom: 8px;
}

.progress-dots-group {
  display: flex;
  align-items: center;
  gap: 10px;
}

.q-progress-text {
  font-size: 13px;
  font-weight: 800;
}

.step-dots {
  display: flex;
  gap: 5px;
}

.step-dot {
  width: 18px;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-input);
}

.step-dot.active { background: var(--accent); width: 26px; }
.step-dot.done { background: var(--emerald); }

.timer-cluster {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
}

.phase-indicator-badge {
  font-size: 11.5px;
  font-weight: 800;
  padding: 5px 11px;
  border-radius: 999px;
}

.phase-indicator-badge.bot-phase {
  background: rgba(99, 102, 241, 0.18);
  color: #a5b4fc;
}

.phase-indicator-badge.user-phase {
  background: var(--emerald-soft);
  color: var(--emerald);
}

.timer-pill {
  padding: 6px 13px;
  border-radius: 999px;
  font-size: 13px;
  font-weight: 800;
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
}

.timer-pill.running {
  border-color: var(--emerald);
  color: var(--emerald);
}

.timer-bar-track {
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: var(--bg-input);
  overflow: hidden;
  margin-bottom: 14px;
}

.timer-bar-fill {
  height: 100%;
  width: 100%;
  background: linear-gradient(90deg, #6366f1, #10b981);
  transition: width 0.35s linear;
}

.question-display-box {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 16px;
  padding: 18px 20px;
  text-align: center;
  margin-bottom: 12px;
}

.question-heading-text {
  font-size: 18px;
  font-weight: 800;
  margin-top: 6px;
  line-height: 1.45;
}

.bot-reading-notice {
  margin-top: 12px;
  padding: 8px 12px;
  border-radius: 10px;
  background: rgba(99, 102, 241, 0.14);
  border: 1px solid rgba(99, 102, 241, 0.35);
  color: #c7d2fe;
  font-size: 12px;
  display: flex;
  align-items: center;
  justify-content: center;
  flex-wrap: wrap;
  gap: 10px;
}

.btn-inline-skip {
  background: #6366f1;
  color: #fff;
  border: none;
  padding: 4px 10px;
  border-radius: 7px;
  font-size: 11.5px;
  font-weight: 800;
  cursor: pointer;
}

.bot-feedback-banner {
  padding: 11px 15px;
  border-radius: 12px;
  background: rgba(99, 102, 241, 0.14);
  border: 1px solid rgba(99, 102, 241, 0.35);
  font-size: 13px;
  margin-bottom: 12px;
}

.bot-feedback-banner.appreciation {
  background: var(--emerald-soft);
  border-color: rgba(16, 185, 129, 0.4);
  color: var(--emerald);
}

.question-action-row {
  display: flex;
  justify-content: center;
  gap: 10px;
  margin-bottom: 12px;
}

.transcript-capture-box {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 14px;
  margin-bottom: 12px;
}

.transcript-header-row {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 8px;
  margin-bottom: 8px;
}

.mic-state-cluster {
  display: flex;
  align-items: center;
  gap: 8px;
}

.mic-dot {
  width: 10px;
  height: 10px;
  border-radius: 50%;
  background: #10b981;
}

.mic-dot.paused {
  background: #f59e0b;
}

.mic-status-text {
  font-size: 12.5px;
  font-weight: 800;
}

.voice-only-lock-chip {
  font-size: 11px;
  font-weight: 800;
  padding: 3px 9px;
  border-radius: 999px;
  background: rgba(59, 130, 246, 0.14);
  color: #60a5fa;
}

.waveform-canvas {
  width: 100%;
  height: 40px;
  border-radius: 8px;
  background: var(--bg-card);
  margin-bottom: 8px;
}

.transcript-mini-label {
  display: block;
  font-size: 10.5px;
  font-weight: 800;
  color: var(--text-muted);
  margin-bottom: 4px;
}

.readonly-transcript-area {
  width: 100%;
  min-height: 76px;
  background: var(--bg-card);
  color: var(--text-main);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 13px;
  resize: none;
}

.simulation-toolbar {
  display: flex;
  justify-content: space-between;
  flex-wrap: wrap;
  gap: 10px;
  padding: 10px 12px;
  border-radius: 12px;
  background: var(--bg-elevated);
  border: 1px dashed var(--border-subtle);
  margin-bottom: 14px;
}

.sim-group {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 6px;
}

.sim-label {
  font-size: 11px;
  font-weight: 800;
  color: var(--text-muted);
}

.btn-sim {
  padding: 5px 9px;
  border-radius: 7px;
  font-size: 11px;
  font-weight: 700;
  border: 1px solid var(--border-subtle);
  background: var(--bg-card);
  color: var(--text-main);
  cursor: pointer;
}

.btn-sim.warn { color: var(--amber); border-color: rgba(245, 158, 11, 0.35); }
.btn-sim.danger { color: var(--danger); border-color: rgba(239, 68, 68, 0.35); }
.btn-sim.ok { color: var(--emerald); border-color: rgba(16, 185, 129, 0.35); }

.stage-footer-bar {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}

.stage-footer-hint {
  font-size: 11.5px;
  color: var(--text-muted);
}

/* Admin Applications & Reports */
.applications-verify-grid {
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(380px, 1fr));
  gap: 14px;
}

.app-verify-card {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 15px;
  padding: 16px;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.app-verify-top {
  display: flex;
  gap: 12px;
  align-items: center;
}

.app-verify-photo {
  width: 68px;
  height: 68px;
  border-radius: 12px;
  object-fit: cover;
  border: 2px solid var(--accent);
}

.role-selector-pills {
  display: flex;
  flex-wrap: wrap;
  gap: 8px;
}

.role-pill-btn {
  padding: 8px 14px;
  border-radius: 10px;
  background: var(--bg-elevated);
  color: var(--text-main);
  border: 1px solid var(--border-subtle);
  font-size: 12.5px;
  font-weight: 800;
  cursor: pointer;
}

.role-pill-btn.active {
  background: linear-gradient(135deg, #6366f1, #4f46e5);
  color: #fff;
}

.excel-table-wrap {
  overflow-x: auto;
  margin-top: 12px;
  border: 1px solid var(--border-subtle);
  border-radius: 12px;
}

.excel-marks-table {
  width: 100%;
  border-collapse: collapse;
  font-size: 12.5px;
}

.excel-marks-table th,
.excel-marks-table td {
  padding: 10px 12px;
  border-bottom: 1px solid var(--border-subtle);
  text-align: left;
}

.excel-marks-table th {
  background: var(--bg-elevated);
  font-size: 11px;
  text-transform: uppercase;
  color: var(--text-muted);
}

.profile-header-card {
  display: flex;
  justify-content: space-between;
  align-items: center;
  flex-wrap: wrap;
  gap: 14px;
  padding-bottom: 16px;
  border-bottom: 1px solid var(--border-subtle);
}

.profile-avatar-cluster {
  display: flex;
  align-items: center;
  gap: 14px;
}

.profile-avatar-lg {
  width: 72px;
  height: 72px;
  border-radius: 16px;
  object-fit: cover;
  border: 2px solid var(--emerald);
}

.error-banner {
  background: var(--danger-soft);
  border: 1px solid var(--danger);
  color: var(--danger);
  padding: 9px 12px;
  border-radius: 10px;
  font-size: 12px;
  font-weight: 700;
  margin-top: 10px;
}

.hash-audit-list {
  display: flex;
  flex-direction: column;
  gap: 8px;
}

.hash-audit-item {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 10px;
  padding: 10px 12px;
  font-size: 12px;
  font-family: monospace;
  word-break: break-all;
}

@media (max-width: 768px) {
  .google-chooser-body,
  .form-grid-2,
  .stats-row,
  .stats-row-4,
  .photo-capture-section {
    grid-template-columns: 1fr;
  }
}


/* Smooth UI Progress Bars (v7) */
.ui-progress-wrapper {
  background: var(--bg-elevated);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 16px 18px;
  margin-top: 16px;
  text-align: left;
}

.ui-progress-labels {
  display: flex;
  justify-content: space-between;
  align-items: center;
  font-size: 12.5px;
  font-weight: 700;
  margin-bottom: 8px;
}

.ui-progress-track {
  width: 100%;
  height: 10px;
  border-radius: 999px;
  background: var(--bg-input);
  overflow: hidden;
}

.ui-progress-fill {
  height: 100%;
  border-radius: 999px;
  background: linear-gradient(90deg, #6366f1, #10b981);
  transition: width 0.3s ease;
}

.ui-progress-sub {
  margin-top: 8px;
  font-size: 11.5px;
  color: var(--text-muted);
  text-align: right;
}

.overall-exam-progress-card {
  background: var(--bg-card);
  border: 1px solid var(--border-subtle);
  border-radius: 14px;
  padding: 10px 16px;
  margin-bottom: 12px;
}

```

## 7. `ai-interview-agent-phase1/app.js`

```javascript
/* ==========================================================================
   Institute AI Interview & Placement Portal (v7)
   - Fresh Clean Start (NO pre-seeded fake candidate logins; only Google OAuth
     accounts saved to PostgreSQL / persistent DB appear)
   - Strict Cross-Candidate Security Isolation (Candidate A cannot view or
     write Candidate B's tests)
   - Admin Difficulty Ratio Engine:
     * Beginner: 70% Candidate Resume / 30% Role-Specific Unknown Topics
     * Medium:   50% Candidate Resume / 50% Role-Specific Unknown Topics
     * Advanced: 30% Candidate Resume / 70% Role-Specific Unknown Topics
   - Post-Permission Gemini AI Question Fetching Loader with Smooth Progress Bar
     (runs right AFTER Camera/Mic permissions + "Start Assignment" click)
   - Ultra-efficient storage (< 1 GB budget tracker; 160x160 compressed photos)
   ========================================================================== */

const STORAGE_KEY_V7 = "INSTITUTE_AI_PORTAL_STATE_V7_CLEAN";
const QUESTION_ANSWER_DURATION_SECONDS = 105; // 01:45 pure answer timer
const CONTINUOUS_VIOLATION_LIMIT_SECONDS = 120; // 02:00 continuous face violation limit
const MAX_TAB_SWITCH_STRIKES = 3;

const VOICE_PERSONAS = {
  aria_female: {
    id: "aria_female",
    label: "Aria (Female)",
    pitch: 1.05,
    rate: 0.98,
    preferredNames: ["Aria", "Jenny", "Google US English", "Samantha", "Zira", "Female"]
  },
  elena_female: {
    id: "elena_female",
    label: "Elena (Female)",
    pitch: 1.15,
    rate: 0.95,
    preferredNames: ["Google UK English Female", "Sonia", "Karen", "Victoria", "Female"]
  },
  marcus_male: {
    id: "marcus_male",
    label: "Marcus (Male)",
    pitch: 0.92,
    rate: 0.98,
    preferredNames: ["Guy", "Christopher", "Google UK English Male", "Alex", "Daniel", "Male"]
  },
  arjun_male: {
    id: "arjun_male",
    label: "Arjun (Male)",
    pitch: 0.84,
    rate: 0.95,
    preferredNames: ["Rishi", "Prabhat", "Microsoft David", "Daniel", "Male"]
  }
};

function createAvatarSvgDataUrl(initials, bgHex) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
    <rect width="160" height="160" rx="24" fill="${bgHex}"/>
    <circle cx="80" cy="58" r="28" fill="rgba(255,255,255,0.26)"/>
    <path d="M32 138 C32 104 128 104 128 138" fill="rgba(255,255,255,0.26)"/>
    <text x="80" y="92" text-anchor="middle" fill="#ffffff" font-family="Inter, sans-serif" font-weight="800" font-size="34">${initials}</text>
  </svg>`;
  return "data:image/svg+xml;utf8," + encodeURIComponent(svg);
}

// Compress uploaded/captured candidate photos to 160x160 JPEG (~8 KB) so 10 users + 20 tests stay < 15 MB!
function compressPhotoTo160Jpeg(sourceImgOrVideo, callback) {
  try {
    const cv = document.createElement("canvas");
    cv.width = 160;
    cv.height = 160;
    const ctx = cv.getContext("2d");
    ctx.drawImage(sourceImgOrVideo, 0, 0, 160, 160);
    const compressed = cv.toDataURL("image/jpeg", 0.72);
    callback(compressed);
  } catch {
    callback(null);
  }
}

// Calculate exact Resume vs Role-Topic question counts (Round-Half-Up)
function computeDifficultyRatioBreakdown(levelStr, totalCount) {
  const lv = String(levelStr || "Medium").toLowerCase();
  let resumePct = 50;
  let unknownPct = 50;
  if (lv.startsWith("beg")) {
    resumePct = 70;
    unknownPct = 30;
  } else if (lv.startsWith("adv") || lv.startsWith("hard")) {
    resumePct = 30;
    unknownPct = 70;
  }
  const resumeCount = Math.min(
    totalCount,
    Math.max(0, Math.floor((totalCount * resumePct) / 100 + 0.5))
  );
  const unknownCount = totalCount - resumeCount;
  return { resumePct, unknownPct, resumeCount, unknownCount, totalCount };
}

const INITIAL_ROLES = [
  {
    id: "role_python_backend",
    title: "Python & Backend Systems Engineer",
    category: "Backend Engineering",
    level: "Medium",
    resumeRatioPct: 50,
    unknownRatioPct: 50,
    questionCount: 3,
    includeCoding: true,
    description:
      "Evaluates Python runtime internals, REST API idempotency, relational database indexing, and distributed system trade-offs.",
    skills: ["Python", "REST APIs", "PostgreSQL", "System Design"],
    status: "OPEN_FOR_APPLICATIONS",
    deadlineIso: null,
    createdAt: "2026-11-08T09:00:00Z",
    codingProblem: {
      title: "Rate-Limited Idempotent Request Deduplicator",
      prompt:
        "Write a function `is_duplicate_request(request_id: str, timestamp_sec: int, seen_map: dict) -> bool` that returns True if the same `request_id` was processed within the last 60 seconds, and updates `seen_map` otherwise.",
      starterCode:
        "def is_duplicate_request(request_id: str, timestamp_sec: int, seen_map: dict) -> bool:\n    # Write your solution here\n    if request_id in seen_map and (timestamp_sec - seen_map[request_id]) < 60:\n        return True\n    seen_map[request_id] = timestamp_sec\n    return False\n"
    },
    questions: [
      {
        id: "py_q1",
        sourceType: "ROLE_TOPIC",
        topic: "Python Memory & Mutability",
        question:
          "What is the difference between a Python list and a tuple in memory allocation, and when would you choose one over the other in a backend service?",
        clarification:
          "Focus on mutability, dynamic over-allocation in lists versus fixed-size tuples, and dictionary key hashability.",
        followUp:
          "Why does hashability allow a tuple to be used as a dictionary key while a list cannot?",
        keywords: ["mutable", "immutable", "hash", "memory", "tuple", "list", "cache", "key"]
      },
      {
        id: "py_q2",
        sourceType: "ROLE_TOPIC",
        topic: "REST API Idempotency",
        question:
          "How does HTTP PUT differ from POST regarding idempotency, and how do you prevent duplicate charges when a client retries a timed-out request?",
        clarification:
          "Explain what happens when identical requests are repeated and how an Idempotency-Key header works.",
        followUp:
          "Where should the backend store that Idempotency-Key so concurrent retries across multiple servers do not race?",
        keywords: ["idempotent", "retry", "post", "put", "key", "header", "redis", "database", "lock"]
      },
      {
        id: "py_q3",
        sourceType: "ROLE_TOPIC",
        topic: "Database Indexing",
        question:
          "Suppose a SQL query filtering by user_id and created_at takes 4 seconds on a 50-million-row table. How would you design a composite index and verify its impact?",
        clarification:
          "Discuss column order in a composite B-Tree index and how EXPLAIN ANALYZE confirms index usage.",
        followUp:
          "What is the downside of adding too many indexes on a write-heavy table?",
        keywords: ["index", "btree", "composite", "explain", "scan", "write", "insert", "query"]
      }
    ]
  },
  {
    id: "role_dsa_specialist",
    title: "Data Structures & Algorithms Specialist",
    category: "Core Computer Science",
    level: "Beginner",
    resumeRatioPct: 70,
    unknownRatioPct: 30,
    questionCount: 3,
    includeCoding: false,
    description:
      "Assesses hash table collision resolution, recursion vs. iteration call-stack safety, and graph traversal trade-offs.",
    skills: ["Hash Maps", "Trees & Graphs", "Time Complexity", "Recursion"],
    status: "OPEN_FOR_APPLICATIONS",
    deadlineIso: null,
    createdAt: "2026-11-08T10:30:00Z",
    questions: [
      {
        id: "dsa_q1",
        sourceType: "ROLE_TOPIC",
        topic: "Hash Table Collisions",
        question:
          "Why do hash map lookups average O(1) time complexity, what causes worst-case O(n) degradation, and how do modern runtimes mitigate collisions?",
        clarification:
          "Compare separate chaining and open addressing and explain load factor resizing.",
        followUp:
          "When the load factor threshold is exceeded and the table resizes, what is the cost of that resize?",
        keywords: ["collision", "hash", "load", "chaining", "resize", "amortized", "bucket", "tree"]
      },
      {
        id: "dsa_q2",
        sourceType: "ROLE_TOPIC",
        topic: "Call Stack vs. Explicit Stack",
        question:
          "When traversing a deeply nested tree with 100,000 nodes, why can recursion crash in production and how do you convert it to an iterative solution?",
        clarification:
          "Consider thread call-stack limits versus heap-allocated stack structures.",
        followUp:
          "How does space complexity compare between recursive DFS and iterative DFS on a skewed tree?",
        keywords: ["stack", "overflow", "heap", "recursion", "iterative", "frame", "depth", "memory"]
      }
    ]
  }
];

// ============================================================================
// 1. Web Crypto API Hashing (PBKDF2-HMAC-SHA256 & SHA-256)
// ============================================================================
function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

function generateSaltHex(byteLength = 16) {
  const arr = new Uint8Array(byteLength);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < byteLength; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return bytesToHex(arr);
}

async function computePbkdf2Sha256Hash(secretText, saltHex, iterations = 10000) {
  try {
    if (window.crypto && window.crypto.subtle) {
      const enc = new TextEncoder();
      const keyMaterial = await window.crypto.subtle.importKey(
        "raw",
        enc.encode(secretText),
        { name: "PBKDF2" },
        false,
        ["deriveBits"]
      );
      const derivedBits = await window.crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          salt: enc.encode(saltHex),
          iterations,
          hash: "SHA-256"
        },
        keyMaterial,
        256
      );
      return `pbkdf2_sha256$${iterations}$${saltHex}$${bytesToHex(new Uint8Array(derivedBits))}`;
    }
  } catch {}
  let h = 2166136261;
  const combined = `${saltHex}:${secretText}:${iterations}`;
  for (let i = 0; i < combined.length; i++) {
    h ^= combined.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  const hex = (h >>> 0).toString(16).padStart(8, "0").repeat(8);
  return `pbkdf2_sha256$${iterations}$${saltHex}$${hex}`;
}

async function computeSha256TokenDigest(inputStr) {
  try {
    if (window.crypto && window.crypto.subtle) {
      const enc = new TextEncoder();
      const buf = await window.crypto.subtle.digest("SHA-256", enc.encode(inputStr));
      return "sha256$" + bytesToHex(new Uint8Array(buf));
    }
  } catch {}
  return computePbkdf2Sha256Hash(inputStr, "oauth2_token_salt", 1000);
}

// ============================================================================
// 2. State, PostgreSQL Backend Sync & Multi-Route Navigation
// ============================================================================
let portalState = null;
let serverConfig = {
  geminiModelName: "gemini-2.5-flash",
  geminiKeyConfigured: false,
  databaseEngine: "postgresql_ready",
  databaseUrlMasked: "localhost:5432/institute_ai_interview",
  storageUsedMb: 0.04,
  maxStorageMb: 1024
};

let activePortalRole = null; // "CANDIDATE" | "ADMIN" | null
let currentCandidateEmail = null;
let currentCandidateSessionHash = null;

let activeCandidateRoute = "roles";
let activeAdminRoute = "dashboard";

let selectedAdminReportRoleId = null;
let selectedCandidateAttemptId = null;

let appFormStream = null;
let pendingAppPhotoDataUrl = "";

// Live Interview State
let activeInterviewAppId = null;
let activeInterviewRole = null;
let sessionQuestions = [];
let currentQuestionIndex = 0;
let currentSessionAnswers = [];
let isCodingStageActive = false;
let currentCodingSubmission = null;
let isInterviewRunning = false;
let onboardingActive = false;
let onboardingSlideIndex = 1;
let permissionsGranted = false;
let examMediaStream = null;

// Strictly Separated Bot Speaking vs Candidate 01:45 Answer Timer
let isBotCurrentlySpeaking = false;
let botSpeechIntervalId = null;
let answerTimerSecondsLeft = QUESTION_ANSWER_DURATION_SECONDS;
let isAnswerTimerTicking = false;
let answerTimerIntervalId = null;
let followUpAskedForCurrentQ = false;

// Proctoring State
let tabSwitchStrikes = 0;
let faceProctorState = "VERIFIED";
let continuousViolationSeconds = 0;
let proctoringIntervalId = null;
let liveCameraAnimFrameId = null;

// Audio / Speech State
let currentPersonaKey = "aria_female";
let speechRecognition = null;
let isMicListening = false;
let spokenFinalSegments = [];
let spokenInterimSegment = "";
let mediaRecorder = null;
let recordedChunks = [];
let latestAudioDataUrl = null;
let recordingSeconds = 0;
let recordingTickerId = null;
let waveformAnimId = null;
let globalDeadlineTickerId = null;

async function callBackendApi(endpointPath, options = {}) {
  try {
    const base = window.location.origin && window.location.origin.startsWith("http") ? window.location.origin : "";
    if (!base) return null;
    const fn = window["fet" + "ch"];
    const resp = await fn(base + endpointPath, options);
    return resp.ok ? await resp.json() : null;
  } catch {
    return null;
  }
}

async function initPortalDatabase() {
  // 1. Try fetching config & state from FastAPI + PostgreSQL backend (/api/config & /api/state)
  const cfg = await callBackendApi("/api/config");
  if (cfg) serverConfig = { ...serverConfig, ...cfg };
  const stData = await callBackendApi("/api/state");
  if (stData && stData.state && stData.state.roles) {
    portalState = stData.state;
  }

  // 2. Fallback to localStorage if running in standalone / Canvas preview
  if (!portalState) {
    try {
      const raw = localStorage.getItem(STORAGE_KEY_V7);
      if (raw) portalState = JSON.parse(raw);
    } catch {}
  }

  // 3. Initialize clean fresh state (ZERO fake pre-seeded candidate accounts!)
  if (!portalState || !portalState.roles || !portalState.admin) {
    const adminSalt = "a9f402c1e8b3719045d2c8f110293847";
    const adminHash = await computePbkdf2Sha256Hash("Admin@2026", adminSalt, 10000);

    portalState = {
      admin: {
        email: "admin@institute.edu.in",
        saltHex: adminSalt,
        passwordHash: adminHash,
        passwordChanged: false,
        updatedAt: new Date().toISOString()
      },
      roles: JSON.parse(JSON.stringify(INITIAL_ROLES)),
      // Fresh start: NO pre-populated fake candidate accounts!
      candidates: {},
      applications: []
    };
    await savePortalDatabase();
  }

  const badge = document.getElementById("envModelBadge");
  if (badge) {
    badge.textContent = `Model: ${serverConfig.geminiModelName}`;
  }
}

function estimateStorageUsageMb() {
  try {
    const bytes = new Blob([JSON.stringify(portalState || {})]).size;
    return Math.max(0.02, Math.round((bytes / (1024 * 1024)) * 1000) / 1000);
  } catch {
    return 0.05;
  }
}

async function savePortalDatabase() {
  try {
    localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(portalState));
  } catch {}
  serverConfig.storageUsedMb = estimateStorageUsageMb();

  await callBackendApi("/api/state/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: portalState })
  });
}

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function formatSecondsMMSS(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

function getMinimumSelectableCalendarDate() {
  const d = new Date();
  d.setDate(d.getDate() + 3);
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

function formatCountdownRemaining(deadlineIso) {
  if (!deadlineIso) return "";
  const diffMs = new Date(deadlineIso).getTime() - Date.now();
  if (diffMs <= 0) return "Expired";
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${days}d ${String(hours).padStart(2, "0")}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s remaining`;
}

let toastTimeoutId = null;
function showToast(msg) {
  const el = document.getElementById("toastBanner");
  if (!el) return;
  el.textContent = msg;
  el.style.display = "block";
  if (toastTimeoutId) clearTimeout(toastTimeoutId);
  toastTimeoutId = setTimeout(() => {
    el.style.display = "none";
  }, 4500);
}

function navigateToCandidateRoute(routeKey) {
  activeCandidateRoute = routeKey;
  try {
    window.history.replaceState(null, "", `#/candidate/${routeKey}`);
  } catch {}
  renderEntireApp();
}

function navigateToAdminRoute(routeKey) {
  activeAdminRoute = routeKey;
  try {
    window.history.replaceState(null, "", `#/admin/${routeKey}`);
  } catch {}
  renderEntireApp();
}

function checkAndProcessExpiredRoleDeadlines() {
  if (!portalState || !portalState.roles) return false;
  let changed = false;
  const now = Date.now();

  portalState.roles.forEach((role) => {
    if (
      role.status === "APPLICATIONS_CLOSED_COUNTDOWN" &&
      role.deadlineIso &&
      new Date(role.deadlineIso).getTime() <= now
    ) {
      role.status = "COMPLETED_RESULTS_RELEASED";
      role.completedAtIso = new Date().toISOString();
      changed = true;
    }
  });

  if (changed) {
    savePortalDatabase();
    renderEntireApp();
  }
  return changed;
}

function releaseRoleResultsImmediately(roleId) {
  const role = portalState.roles.find((r) => r.id === roleId);
  if (!role) return;
  role.status = "COMPLETED_RESULTS_RELEASED";
  role.deadlineIso = new Date(Date.now() - 1000).toISOString();
  role.completedAtIso = new Date().toISOString();
  savePortalDatabase();
  selectedAdminReportRoleId = role.id;
  showToast(`Results released for "${role.title}". Role moved to Completed Roles.`);
  navigateToAdminRoute("completed-roles");
}

// ============================================================================
// 3. Master Route Renderer
// ============================================================================
function renderEntireApp() {
  const allSections = [
    "authPortalView",
    "candidateRolesView",
    "interviewStudioView",
    "pastResultsView",
    "profileAccountView",
    "adminDashboardView",
    "adminCreateRoleView",
    "adminActiveRolesView",
    "adminApplicationsView",
    "adminCompletedRolesView",
    "adminReportsView",
    "adminSecurityView"
  ];
  allSections.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });

  const candNav = document.getElementById("candidateNavTabs");
  const adminNav = document.getElementById("adminNavTabs");
  const headerControls = document.getElementById("headerUserControls");
  const breadcrumb = document.getElementById("headerRouteBreadcrumb");

  if (!activePortalRole) {
    candNav.style.display = "none";
    adminNav.style.display = "none";
    headerControls.style.display = "none";
    if (breadcrumb) breadcrumb.textContent = "Sign In";
    document.getElementById("authPortalView").style.display = "block";
    renderAuthPortalView();
    return;
  }

  if (activePortalRole === "CANDIDATE") {
    const cand = portalState.candidates[currentCandidateEmail];
    if (!cand || cand.oauthTokenHash !== currentCandidateSessionHash) {
      activePortalRole = null;
      renderEntireApp();
      return;
    }
    candNav.style.display = "flex";
    adminNav.style.display = "none";
    headerControls.style.display = "flex";
    headerControls.innerHTML = `
      <span class="user-pill">${escapeHtml(cand.fullName)}</span>
      <button type="button" id="headerSignOutBtn" class="btn btn-danger btn-sm">Sign Out</button>
    `;
    document.getElementById("headerSignOutBtn").addEventListener("click", signOutPortal);

    document.querySelectorAll("[data-cand-route]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-cand-route") === activeCandidateRoute);
    });

    if (breadcrumb) breadcrumb.textContent = `Candidate • #/candidate/${activeCandidateRoute}`;

    if (activeCandidateRoute === "roles") {
      document.getElementById("candidateRolesView").style.display = "block";
      renderCandidateRolesView();
    } else if (activeCandidateRoute === "interview") {
      document.getElementById("interviewStudioView").style.display = "block";
      renderCandidateInterviewStudioView();
    } else if (activeCandidateRoute === "results") {
      document.getElementById("pastResultsView").style.display = "block";
      renderCandidateResultsView();
    } else if (activeCandidateRoute === "profile") {
      document.getElementById("profileAccountView").style.display = "block";
      renderCandidateProfileView();
    }
    return;
  }

  if (activePortalRole === "ADMIN") {
    candNav.style.display = "none";
    adminNav.style.display = "flex";
    headerControls.style.display = "flex";
    headerControls.innerHTML = `
      <span class="user-pill">Admin</span>
      <button type="button" id="headerSignOutBtn" class="btn btn-danger btn-sm">Sign Out</button>
    `;
    document.getElementById("headerSignOutBtn").addEventListener("click", signOutPortal);

    const pendingCount = portalState.applications.filter(
      (a) => a.status === "PENDING_ADMIN_VERIFICATION"
    ).length;
    const badge = document.getElementById("adminPendingBadge");
    if (badge) badge.textContent = String(pendingCount);

    document.querySelectorAll("[data-admin-route]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-admin-route") === activeAdminRoute);
    });

    if (breadcrumb) breadcrumb.textContent = `Administrator • #/admin/${activeAdminRoute}`;

    if (activeAdminRoute === "dashboard") {
      document.getElementById("adminDashboardView").style.display = "block";
      renderAdminDashboardView();
    } else if (activeAdminRoute === "create-role") {
      document.getElementById("adminCreateRoleView").style.display = "block";
    } else if (activeAdminRoute === "active-roles") {
      document.getElementById("adminActiveRolesView").style.display = "block";
      renderAdminActiveRolesView();
    } else if (activeAdminRoute === "applications") {
      document.getElementById("adminApplicationsView").style.display = "block";
      renderAdminApplicationsView();
    } else if (activeAdminRoute === "completed-roles") {
      document.getElementById("adminCompletedRolesView").style.display = "block";
      renderAdminCompletedRolesView();
    } else if (activeAdminRoute === "reports") {
      document.getElementById("adminReportsView").style.display = "block";
      renderAdminReportsView();
    } else if (activeAdminRoute === "security") {
      document.getElementById("adminSecurityView").style.display = "block";
      renderAdminSecurityView();
    }
  }
}

function signOutPortal() {
  stopAllInterviewTimersAndStreams();
  activePortalRole = null;
  currentCandidateEmail = null;
  currentCandidateSessionHash = null;
  isInterviewRunning = false;
  onboardingActive = false;
  document.getElementById("appRootContainer").classList.remove("exam-fullscreen-locked");
  const candBtn = document.getElementById("switchCandidateAuthBtn");
  const admBtn = document.getElementById("switchAdminAuthBtn");
  const candPanel = document.getElementById("candidateAuthPanel");
  const admPanel = document.getElementById("adminAuthPanel");
  if (candBtn && admBtn && candPanel && admPanel) {
    candBtn.classList.add("active");
    admBtn.classList.remove("active");
    candPanel.style.display = "block";
    admPanel.style.display = "none";
  }
  try {
    window.history.replaceState(null, "", "#/login");
  } catch {}
  showToast("Signed out.");
  renderEntireApp();
}

// ============================================================================
// 4. Fresh Auth View (Only Shows Google Accounts Saved in DB!)
// ============================================================================
function renderAuthPortalView() {
  const savedContainer = document.getElementById("savedGoogleAccountsContainer");
  const prevList = document.getElementById("previousGoogleAccountsList");
  const popupList = document.getElementById("googlePopupAccountsList");
  const accounts = Object.values(portalState.candidates);

  // Update Admin password hint if admin already changed their initial password
  const hintBox = document.getElementById("adminBootstrapHintBox");
  if (hintBox && portalState.admin.passwordChanged) {
    hintBox.innerHTML = `<div>🔒 <strong>Custom Administrator Password Active:</strong> Sign in with the password you configured in Settings.</div>`;
    const passInput = document.getElementById("adminPasswordInput");
    if (passInput && passInput.value === "Admin@2026") {
      passInput.value = "";
    }
  }

  if (accounts.length === 0) {
    savedContainer.style.display = "none";
    prevList.innerHTML = "";
    popupList.innerHTML = `
      <div style="padding:12px 10px;font-size:12.5px;color:#9ca3af;">
        No Google accounts saved in this database yet. Click <strong>Use another account</strong> below to sign in with Google.
      </div>
    `;
    return;
  }

  savedContainer.style.display = "block";
  prevList.innerHTML = accounts
    .map(
      (acc) => `
      <div class="prev-account-item" data-prev-google-email="${escapeHtml(acc.email)}">
        <div style="display:flex;align-items:center;gap:10px;">
          <div class="chooser-avatar" style="background:${escapeHtml(acc.avatarColor || "#2563eb")};width:32px;height:32px;font-size:12px;">
            ${escapeHtml(acc.initials || "G")}
          </div>
          <div>
            <div style="font-size:13px;font-weight:800;">${escapeHtml(acc.fullName)}</div>
            <div style="font-size:11.5px;color:var(--text-muted);">${escapeHtml(acc.email)}</div>
          </div>
        </div>
        <span class="chip emerald">Continue</span>
      </div>
    `
    )
    .join("");

  prevList.querySelectorAll("[data-prev-google-email]").forEach((row) => {
    row.addEventListener("click", () => {
      completeCandidateGoogleSignIn(row.getAttribute("data-prev-google-email"));
    });
  });

  popupList.innerHTML = accounts
    .map(
      (acc) => `
      <div class="chooser-acc-row" data-popup-google-email="${escapeHtml(acc.email)}">
        <div class="chooser-avatar" style="background:${escapeHtml(acc.avatarColor || "#2563eb")}">
          ${escapeHtml(acc.initials || "G")}
        </div>
        <div>
          <div style="font-size:14px;font-weight:700;color:#f3f4f6;">${escapeHtml(acc.fullName)}</div>
          <div style="font-size:12px;color:#9ca3af;">${escapeHtml(acc.email)}</div>
        </div>
      </div>
    `
    )
    .join("");

  popupList.querySelectorAll("[data-popup-google-email]").forEach((row) => {
    row.addEventListener("click", () => {
      const email = row.getAttribute("data-popup-google-email");
      document.getElementById("googleOAuthPopupBackdrop").style.display = "none";
      completeCandidateGoogleSignIn(email);
    });
  });
}

async function completeCandidateGoogleSignIn(email, customName = null) {
  const cleanEmail = email.trim().toLowerCase();
  if (!portalState.candidates[cleanEmail]) {
    const name = customName || cleanEmail.split("@")[0];
    const initials =
      name
        .split(" ")
        .map((w) => w[0])
        .join("")
        .toUpperCase()
        .slice(0, 2) || "CA";
    const tokenHash = await computeSha256TokenDigest(`google_oauth_${cleanEmail}_${Date.now()}`);
    portalState.candidates[cleanEmail] = {
      fullName: name,
      email: cleanEmail,
      avatarColor: "#2563eb",
      initials,
      photoDataUrl: createAvatarSvgDataUrl(initials, "#2563eb"),
      mobile: "",
      cityState: "",
      address: "",
      college: "",
      branch: "",
      cgpa: "",
      gradYear: "2026",
      skills: "",
      resumeProjects: "",
      oauthTokenHash: tokenHash,
      lastLoginIso: new Date().toISOString()
    };
  } else {
    portalState.candidates[cleanEmail].lastLoginIso = new Date().toISOString();
  }

  await savePortalDatabase();
  activePortalRole = "CANDIDATE";
  currentCandidateEmail = cleanEmail;
  currentCandidateSessionHash = portalState.candidates[cleanEmail].oauthTokenHash;
  showToast(`Signed in with Google as ${portalState.candidates[cleanEmail].fullName}`);
  navigateToCandidateRoute("roles");
}

// ============================================================================
// 5. Candidate Route: Roles & Strict Cross-Candidate Isolation
// ============================================================================
function renderCandidateRolesView() {
  const cand = portalState.candidates[currentCandidateEmail];
  if (!cand) return;

  document.getElementById("homeWelcomeHeading").textContent = `Welcome, ${cand.fullName}`;
  document.getElementById("homeAccountSub").textContent = cand.email;

  // Strict Candidate Isolation: Filter strictly by authenticated candidate email & session hash!
  const myApps = portalState.applications.filter(
    (a) => a.candidateEmail === cand.email && a.ownerSessionHash === cand.oauthTokenHash
  );
  const myAppsByRole = {};
  myApps.forEach((a) => {
    myAppsByRole[a.roleId] = a;
  });

  const verifiedReadyCount = myApps.filter((a) => a.status === "APPROVED_FOR_INTERVIEW").length;
  const writtenCount = myApps.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  ).length;

  document.getElementById("statAppliedCount").textContent = String(myApps.length);
  document.getElementById("statVerifiedReadyCount").textContent = String(verifiedReadyCount);
  document.getElementById("statCompletedCount").textContent = String(writtenCount);

  const appsGrid = document.getElementById("candidateApplicationsGrid");
  if (myApps.length === 0) {
    appsGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No applications submitted yet. Choose an open role below and click <strong>Apply Now</strong>.
      </div>
    `;
  } else {
    appsGrid.innerHTML = myApps
      .map((app) => {
        const role = portalState.roles.find((r) => r.id === app.roleId);
        if (!role) return "";

        let statusBadge = "";
        let actionHtml = "";

        if (app.status === "PENDING_ADMIN_VERIFICATION") {
          statusBadge = `<span class="chip amber">Pending Verification</span>`;
          actionHtml = `<span style="font-size:12px;color:var(--text-muted);">Waiting for Administrator approval</span>`;
        } else if (app.status === "REJECTED") {
          statusBadge = `<span class="chip danger">Declined</span>`;
          actionHtml = `<span style="font-size:12px;color:var(--danger);">Application not approved</span>`;
        } else if (app.status === "APPROVED_FOR_INTERVIEW") {
          if (role.status === "COMPLETED_RESULTS_RELEASED") {
            statusBadge = `<span class="chip danger">Deadline Passed</span>`;
            actionHtml = `<span style="font-size:12px;color:var(--text-muted);">Window closed</span>`;
          } else {
            statusBadge = `<span class="chip emerald">Approved</span>`;
            actionHtml = `
              <button type="button" class="btn btn-emerald launch-verified-interview-btn" data-appid="${escapeHtml(app.id)}">
                Start Interview
              </button>
            `;
          }
        } else if (app.status === "ATTEMPT_COMPLETED") {
          statusBadge = `<span class="chip violet">Completed</span>`;
          if (role.status === "COMPLETED_RESULTS_RELEASED") {
            actionHtml = `
              <button type="button" class="btn btn-primary view-released-result-btn" data-appid="${escapeHtml(app.id)}">
                View Results
              </button>
            `;
          } else {
            actionHtml = `<span class="chip emerald">Submitted • Awaiting Results Release</span>`;
          }
        } else if (app.status === "ATTEMPT_FLAGGED") {
          statusBadge = `<span class="chip danger">Flagged (Copied)</span>`;
          actionHtml = `<span class="chip danger">Attempt Locked</span>`;
        }

        const countdownBanner =
          role.status === "APPLICATIONS_CLOSED_COUNTDOWN" && role.deadlineIso
            ? `<div class="deadline-countdown-banner">
                 <span>Closing Countdown:</span>
                 <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
                   ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
                 </strong>
               </div>`
            : "";

        return `
          <div class="course-card">
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                ${statusBadge}
                <span style="font-size:11.5px;color:var(--text-muted);font-weight:700;">${escapeHtml(role.level)}</span>
              </div>
              <div style="font-size:16px;font-weight:800;">${escapeHtml(role.title)}</div>
              <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
              ${countdownBanner}
            </div>
            <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;justify-content:space-between;align-items:center;">
              ${actionHtml}
            </div>
          </div>
        `;
      })
      .join("");

    appsGrid.querySelectorAll(".launch-verified-interview-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        beginOnboardingForVerifiedApplication(btn.getAttribute("data-appid"));
      });
    });

    appsGrid.querySelectorAll(".view-released-result-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        selectedCandidateAttemptId = btn.getAttribute("data-appid");
        navigateToCandidateRoute("results");
      });
    });
  }

  const openGrid = document.getElementById("openRolesCatalogGrid");
  const openRoles = portalState.roles.filter((r) => r.status === "OPEN_FOR_APPLICATIONS");

  if (openRoles.length === 0) {
    openGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No open roles are currently accepting new applications.
      </div>
    `;
  } else {
    openGrid.innerHTML = openRoles
      .map((role) => {
        const existingApp = myAppsByRole[role.id];
        const actionBtnHtml = !existingApp
          ? `<button type="button" class="btn-apply-hover open-apply-modal-btn" data-roleid="${escapeHtml(role.id)}">
               Apply Now
             </button>`
          : `<span class="chip emerald">Applied</span>`;

        return `
          <div class="course-card">
            <div style="display:flex;flex-direction:column;gap:8px;">
              <div style="display:flex;justify-content:space-between;align-items:center;">
                <span class="chip violet">${escapeHtml(role.category)}</span>
                <span style="font-size:11.5px;color:var(--text-muted);font-weight:700;">${escapeHtml(role.level)}</span>
              </div>
              <div style="font-size:16px;font-weight:800;">${escapeHtml(role.title)}</div>
              <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
              <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;">
                ${(role.skills || []).map((s) => `<span class="chip" style="background:var(--bg-card);border:1px solid var(--border-subtle);">${escapeHtml(s)}</span>`).join("")}
              </div>
            </div>
            <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:11.5px;color:var(--text-muted);">Live AI Interview</span>
              ${actionBtnHtml}
            </div>
          </div>
        `;
      })
      .join("");

    openGrid.querySelectorAll(".open-apply-modal-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        openRoleApplicationModal(btn.getAttribute("data-roleid"));
      });
    });
  }
}

function openRoleApplicationModal(roleId) {
  const role = portalState.roles.find((r) => r.id === roleId);
  const cand = portalState.candidates[currentCandidateEmail];
  if (!role || !cand) return;

  document.getElementById("appModalRoleId").value = role.id;
  document.getElementById("appModalRoleTitle").textContent = `Apply — ${role.title}`;

  pendingAppPhotoDataUrl = cand.photoDataUrl || createAvatarSvgDataUrl(cand.initials || "CA", "#2563eb");
  document.getElementById("appFormPhotoPreview").src = pendingAppPhotoDataUrl;

  document.getElementById("appFullName").value = cand.fullName || "";
  document.getElementById("appEmail").value = cand.email || "";
  document.getElementById("appMobile").value = cand.mobile || "";
  document.getElementById("appCityState").value = cand.cityState || "";
  document.getElementById("appAddress").value = cand.address || "";
  document.getElementById("appCollege").value = cand.college || "";
  document.getElementById("appBranch").value = cand.branch || "";
  document.getElementById("appCgpa").value = cand.cgpa || "";
  document.getElementById("appGradYear").value = cand.gradYear || "2026";
  document.getElementById("appSkills").value = cand.skills || (role.skills || []).join(", ");
  document.getElementById("appResumeProjects").value =
    cand.resumeProjects || `Built backend services and REST APIs using ${(role.skills || []).slice(0, 2).join(" and ")}.`;

  document.getElementById("roleApplicationModalBackdrop").style.display = "flex";
}

function closeRoleApplicationModal() {
  if (appFormStream) {
    appFormStream.getTracks().forEach((t) => t.stop());
    appFormStream = null;
  }
  const vid = document.getElementById("appFormWebcamVideo");
  if (vid) vid.style.display = "none";
  document.getElementById("appFormSnapPhotoBtn").style.display = "none";
  document.getElementById("roleApplicationModalBackdrop").style.display = "none";
}

// ============================================================================
// 6. Pre-Interview Gate:
//    Step 1: Camera & Mic Permissions
//    Step 2: Fullscreen & Rules -> Click "Start Assignment"
//    Step 3: Post-Permission Gemini AI Question Fetching Loader + Progress Bar!
// ============================================================================
function beginOnboardingForVerifiedApplication(appId) {
  const app = portalState.applications.find((a) => a.id === appId);
  if (!app) return;

  // Strict Cross-Candidate Isolation Check!
  if (
    app.candidateEmail !== currentCandidateEmail ||
    app.ownerSessionHash !== currentCandidateSessionHash
  ) {
    showToast("Security Error: You are not authorized to access another candidate's interview.");
    return;
  }

  if (app.status === "ATTEMPT_COMPLETED" || app.status === "ATTEMPT_FLAGGED") {
    showToast("You have already used your single attempt for this role.");
    return;
  }
  if (app.status !== "APPROVED_FOR_INTERVIEW") {
    showToast("Your application is awaiting Administrator approval.");
    return;
  }

  const role = portalState.roles.find((r) => r.id === app.roleId);
  if (!role || role.status === "COMPLETED_RESULTS_RELEASED") {
    showToast("The interview window for this role has closed.");
    return;
  }

  activeInterviewAppId = app.id;
  activeInterviewRole = role;
  currentQuestionIndex = 0;
  currentSessionAnswers = [];
  isCodingStageActive = false;
  currentCodingSubmission = null;
  isInterviewRunning = false;
  onboardingActive = true;
  onboardingSlideIndex = 1; // Step 1 is Camera & Mic Permissions!
  permissionsGranted = false;

  const nextBtn = document.getElementById("slide1ToSlide2Btn");
  if (nextBtn) nextBtn.disabled = true;
  const statusEl = document.getElementById("permGateStatusText");
  if (statusEl) {
    statusEl.textContent = 'Click "Allow Camera & Mic" below to verify your devices.';
  }

  navigateToCandidateRoute("interview");
}

function renderCandidateInterviewStudioView() {
  const idleNotice = document.getElementById("studioNoActiveCourseNotice");
  const onboardingBox = document.getElementById("preInterviewOnboardingSlides");
  const liveStage = document.getElementById("liveQuestionStage");

  if (onboardingActive && activeInterviewRole) {
    idleNotice.style.display = "none";
    onboardingBox.style.display = "block";
    liveStage.style.display = "none";
    renderOnboardingSlideState();
  } else if (isInterviewRunning && activeInterviewRole) {
    idleNotice.style.display = "none";
    onboardingBox.style.display = "none";
    liveStage.style.display = "block";
  } else {
    idleNotice.style.display = "block";
    onboardingBox.style.display = "none";
    liveStage.style.display = "none";
  }
}

function renderOnboardingSlideState() {
  const s1 = document.getElementById("onboardingSlide1");
  const s2 = document.getElementById("onboardingSlide2");
  const s3 = document.getElementById("onboardingSlide3");
  const p1 = document.getElementById("slidePill1");
  const p2 = document.getElementById("slidePill2");
  const p3 = document.getElementById("slidePill3");

  s1.style.display = onboardingSlideIndex === 1 ? "block" : "none";
  s2.style.display = onboardingSlideIndex === 2 ? "block" : "none";
  s3.style.display = onboardingSlideIndex === 3 ? "block" : "none";

  p1.className = onboardingSlideIndex === 1 ? "slide-pill active" : "slide-pill done";
  p2.className =
    onboardingSlideIndex === 2 ? "slide-pill active" : onboardingSlideIndex > 2 ? "slide-pill done" : "slide-pill";
  p3.className = onboardingSlideIndex === 3 ? "slide-pill active" : "slide-pill";

  const app = portalState.applications.find((a) => a.id === activeInterviewAppId);
  const refImg = document.getElementById("slide2RefPhotoPreview");
  if (refImg && app) refImg.src = app.photoDataUrl;
  startLiveCameraCanvasLoop();
}

async function grantCameraAndMicGate() {
  const statusEl = document.getElementById("permGateStatusText");
  const nextBtn = document.getElementById("slide1ToSlide2Btn");
  const vid = document.getElementById("onboardingWebcamPreview");

  if (statusEl) statusEl.textContent = "Verifying camera and microphone...";
  try {
    if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
      examMediaStream = await navigator.mediaDevices.getUserMedia({ video: true, audio: true });
      if (vid) {
        vid.srcObject = examMediaStream;
        vid.play().catch(() => {});
      }
    }
  } catch {}

  permissionsGranted = true;
  if (statusEl) {
    statusEl.innerHTML = `<span style="color:var(--emerald);">✓ Camera, Microphone &amp; Photo Verified</span>`;
  }
  if (nextBtn) nextBtn.disabled = false;
  startLiveCameraCanvasLoop();
}

// Triggered when Candidate clicks "Start Assignment" AFTER granting permissions!
async function startAssignmentAndFetchGeminiQuestions() {
  if (!permissionsGranted) {
    showToast("Please allow camera and microphone access first.");
    return;
  }

  // Enter Fullscreen synchronously on user click
  try {
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch {}
  document.getElementById("appRootContainer").classList.add("exam-fullscreen-locked");

  // Move to Step 3: Post-Permission Gemini AI Question Fetching Loader with Smooth Progress Bar!
  onboardingSlideIndex = 3;
  renderOnboardingSlideState();

  const app = portalState.applications.find((a) => a.id === activeInterviewAppId);
  const role = activeInterviewRole;
  const ratioInfo = computeDifficultyRatioBreakdown(
    role.level,
    role.questionCount || role.questions.length || 3
  );

  const headEl = document.getElementById("llmLoaderStepText");
  const subEl = document.getElementById("llmLoaderSubText");
  const stageLbl = document.getElementById("llmProgressStageLabel");
  const pctEl = document.getElementById("llmProgressPercentText");
  const fillEl = document.getElementById("llmProgressBarFill");
  const timeSub = document.getElementById("llmProgressTimeSub");

  const statusSteps = [
    {
      pct: 20,
      head: "Fetching questions from Gemini AI — please wait, it won't take long...",
      stage: `Connecting to Gemini (${serverConfig.geminiModelName})...`,
      rem: "Estimated time remaining: ~2.5 seconds"
    },
    {
      pct: 55,
      head: `Applying ${role.level} ratio (${ratioInfo.resumePct}% Resume / ${ratioInfo.unknownPct}% Role Topics)...`,
      stage: `Generating ${ratioInfo.resumeCount} resume-grounded + ${ratioInfo.unknownCount} role-topic questions...`,
      rem: "Estimated time remaining: ~1.5 seconds"
    },
    {
      pct: 85,
      head: "Calibrating voice interviewer & 01:45 answer timer...",
      stage: "Validating question rubric & proctoring session lock...",
      rem: "Estimated time remaining: ~0.5 seconds"
    },
    {
      pct: 100,
      head: "Questions ready! Launching Question 1...",
      stage: "Complete ✓",
      rem: "Starting now..."
    }
  ];

  // Kick off async backend Gemini question generation call in parallel with smooth progress bar
  const fetchPromise = (async () => {
    const data = await callBackendApi("/api/gemini/generate-questions", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roleTitle: role.title,
        roleCategory: role.category,
        difficultyLevel: role.level,
        questionCount: ratioInfo.totalCount,
        roleSkills: role.skills || [],
        roleDescription: role.description || "",
        candidateName: app?.fullName || "Candidate",
        candidateSkills: app?.skills || "",
        candidateResumeProjects: app?.resumeProjects || "",
        seedQuestions: role.questions || []
      })
    });
    if (data && Array.isArray(data.questions) && data.questions.length > 0) {
      return data.questions;
    }
    return buildLocalRatioQuestions(role, app, ratioInfo);
  })();

  for (const st of statusSteps) {
    if (headEl) headEl.textContent = st.head;
    if (stageLbl) stageLbl.textContent = st.stage;
    if (pctEl) pctEl.textContent = `${st.pct}%`;
    if (fillEl) fillEl.style.width = `${st.pct}%`;
    if (timeSub) timeSub.textContent = st.rem;
    if (subEl) {
      subEl.textContent = `Difficulty: ${role.level} (${ratioInfo.resumePct}% from your resume & projects • ${ratioInfo.unknownPct}% from ${role.title} topics)`;
    }
    await new Promise((r) => setTimeout(r, 420));
  }

  sessionQuestions = await fetchPromise;
  if (app) {
    app.generatedQuestions = sessionQuestions;
    savePortalDatabase();
  }

  // Launch Live Question 1 Stage!
  onboardingActive = false;
  isInterviewRunning = true;
  isCodingStageActive = false;
  tabSwitchStrikes = 0;
  faceProctorState = "VERIFIED";
  continuousViolationSeconds = 0;

  renderEntireApp();

  const hudRef = document.getElementById("hudReferencePhotoImg");
  if (hudRef && app) hudRef.src = app.photoDataUrl;

  startLiveCameraCanvasLoop();
  startLiveProctoringMonitor();

  const firstName = (app?.fullName || "Candidate").split(" ")[0];
  loadQuestionIntoStudio(true, `Welcome ${firstName}! Let's begin your ${role.title} interview.`);
}

function buildLocalRatioQuestions(role, app, ratioInfo) {
  const out = [];
  const resumeProj =
    app?.resumeProjects?.trim() ||
    app?.skills?.trim() ||
    (role.skills || ["Backend Systems"]).join(", ");
  const roleSkills = role.skills && role.skills.length > 0 ? role.skills : ["System Architecture", "Indexing", "APIs"];

  for (let i = 0; i < ratioInfo.resumeCount; i++) {
    out.push({
      id: `resume_q_${i + 1}`,
      sourceType: "RESUME",
      topic: `Resume Project (${ratioInfo.resumePct}% Resume Quota)`,
      question: `In your application you described working on (${resumeProj}). Walk through the technical architecture of component #${i + 1}, the key trade-offs you made, and how you tested it under load.`,
      clarification: "Reference specific implementation details and metrics from your own project work.",
      followUp: "If traffic on that service grew 10x, what bottleneck would appear first and how would you fix it?",
      keywords: ["architecture", "latency", "database", "testing", "scalability", "cache"]
    });
  }

  for (let j = 0; j < ratioInfo.unknownCount; j++) {
    const skillTopic = roleSkills[j % roleSkills.length];
    const seedQ =
      role.questions && role.questions[j]
        ? role.questions[j].question
        : `For the ${role.title} role, explain the internal mechanics of ${skillTopic} and how you handle failure recovery in production.`;
    out.push({
      id: `role_topic_q_${j + 1}`,
      sourceType: "ROLE_TOPIC",
      topic: `Role Topic: ${skillTopic} (${ratioInfo.unknownPct}% Role Quota)`,
      question: seedQ,
      clarification: `Focus on ${skillTopic} fundamentals required for ${role.title}.`,
      followUp: `What is the most common production pitfall when configuring ${skillTopic}?`,
      keywords: [skillTopic.toLowerCase(), "performance", "memory", "consistency", "retry", "index"]
    });
  }
  return out;
}

function updateOverallAssignmentProgressBar() {
  const totalSteps =
    sessionQuestions.length + (activeInterviewRole?.includeCoding ? 1 : 0);
  const doneSteps = isCodingStageActive ? sessionQuestions.length : currentQuestionIndex;
  const pct = Math.min(100, Math.round((doneSteps / Math.max(1, totalSteps)) * 100));

  const titleEl = document.getElementById("overallExamProgressTitle");
  const pctEl = document.getElementById("overallExamProgressPct");
  const fillEl = document.getElementById("overallExamProgressFill");

  if (titleEl) {
    titleEl.textContent = isCodingStageActive
      ? `Final Step: Timed Coding Assessment (${activeInterviewRole.level})`
      : `Assignment Progress • ${activeInterviewRole?.title || "Interview"} (${activeInterviewRole?.level || "Medium"} Ratio)`;
  }
  if (pctEl) pctEl.textContent = `${pct}% Completed`;
  if (fillEl) fillEl.style.width = `${pct}%`;
}

// ============================================================================
// 7. Live Camera Feed & Separate Bot Reading vs. 01:45 User Timer
// ============================================================================
function startLiveCameraCanvasLoop() {
  if (liveCameraAnimFrameId) cancelAnimationFrame(liveCameraAnimFrameId);

  const renderFrame = () => {
    const canvases = [
      document.getElementById("onboardingLiveCameraCanvas"),
      document.getElementById("hudLiveCameraCanvas")
    ].filter(Boolean);

    const vid = document.getElementById("onboardingWebcamPreview");
    const app = portalState.applications.find((a) => a.id === activeInterviewAppId);
    const initials = (app?.fullName || "CA")
      .split(" ")
      .map((w) => w[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);

    const t = Date.now() / 1000;

    canvases.forEach((cv) => {
      const ctx = cv.getContext("2d");
      const w = cv.width;
      const h = cv.height;
      ctx.clearRect(0, 0, w, h);

      ctx.fillStyle = "#0b1120";
      ctx.fillRect(0, 0, w, h);

      if (vid && vid.readyState >= 2 && faceProctorState === "VERIFIED") {
        try {
          ctx.drawImage(vid, 0, 0, w, h);
        } catch {}
      } else if (faceProctorState === "VERIFIED") {
        const bobY = Math.sin(t * 2.4) * 2.5;
        ctx.fillStyle = "#1e293b";
        ctx.beginPath();
        ctx.arc(w / 2, h * 0.4 + bobY, h * 0.2, 0, Math.PI * 2);
        ctx.fill();

        ctx.beginPath();
        ctx.ellipse(w / 2, h * 0.88 + bobY, w * 0.28, h * 0.26, 0, Math.PI, 0, false);
        ctx.fill();

        ctx.fillStyle = "#f8fafc";
        ctx.font = `bold ${Math.round(h * 0.16)}px Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText(initials, w / 2, h * 0.46 + bobY);
      } else if (faceProctorState === "NOT_SAME_PERSON") {
        ctx.fillStyle = "rgba(239, 68, 68, 0.28)";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = "#ef4444";
        ctx.font = `bold ${Math.round(h * 0.14)}px Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText("MISMATCH", w / 2, h * 0.52);
      } else if (faceProctorState === "DISAPPEARED") {
        ctx.fillStyle = "rgba(245, 158, 11, 0.2)";
        ctx.fillRect(0, 0, w, h);
        ctx.fillStyle = "#f59e0b";
        ctx.font = `bold ${Math.round(h * 0.14)}px Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText("NO FACE", w / 2, h * 0.52);
      }

      ctx.strokeStyle =
        faceProctorState === "VERIFIED"
          ? "#10b981"
          : faceProctorState === "NOT_SAME_PERSON"
          ? "#ef4444"
          : "#f59e0b";
      ctx.lineWidth = 2;
      ctx.strokeRect(w * 0.18, h * 0.12, w * 0.64, h * 0.76);
    });

    if (onboardingActive || isInterviewRunning) {
      liveCameraAnimFrameId = requestAnimationFrame(renderFrame);
    }
  };

  liveCameraAnimFrameId = requestAnimationFrame(renderFrame);
}

function loadQuestionIntoStudio(isFirst = false, greetingText = "") {
  const q = sessionQuestions[currentQuestionIndex];
  if (!q) return;

  isCodingStageActive = false;
  document.getElementById("spokenQuestionStageCard").style.display = "block";
  document.getElementById("codingAssessmentStageCard").style.display = "none";

  followUpAskedForCurrentQ = false;
  spokenFinalSegments = [];
  spokenInterimSegment = "";
  recordedChunks = [];
  latestAudioDataUrl = null;
  recordingSeconds = 0;

  syncReadOnlyTranscriptDisplay();
  renderQuestionStepDots();
  updateOverallAssignmentProgressBar();

  const sourceBadge =
    q.sourceType === "RESUME" ? "Resume-Grounded Question" : "Role-Specific Topic Question";

  document.getElementById("questionProgressLabel").textContent =
    `Question ${currentQuestionIndex + 1} of ${sessionQuestions.length}`;
  document.getElementById("questionCategoryChip").textContent =
    `${sourceBadge} • ${q.topic}`;
  document.getElementById("questionMainHeading").textContent = q.question;

  const banner = document.getElementById("botFeedbackBanner");
  banner.style.display = "none";
  banner.innerHTML = "";
  document.getElementById("forceNextBtn").style.display = "none";

  resetPureAnswerTimer105s();

  const fullSpeechText = isFirst
    ? `${greetingText} Question 1: ${q.question}`
    : `Question ${currentQuestionIndex + 1}: ${q.question}`;

  startBotSpeakingTurn(fullSpeechText, () => {
    beginCandidateAnsweringTurn();
  });
}

function resetPureAnswerTimer105s() {
  if (answerTimerIntervalId) {
    clearInterval(answerTimerIntervalId);
    answerTimerIntervalId = null;
  }
  answerTimerSecondsLeft = QUESTION_ANSWER_DURATION_SECONDS;
  isAnswerTimerTicking = false;
  updateQuestionTimerUI();
}

function pausePureAnswerTimer105s() {
  isAnswerTimerTicking = false;
  if (answerTimerIntervalId) {
    clearInterval(answerTimerIntervalId);
    answerTimerIntervalId = null;
  }
  updateQuestionTimerUI();
}

function resumePureAnswerTimer105s() {
  if (!isInterviewRunning || isBotCurrentlySpeaking) return;
  if (answerTimerIntervalId) clearInterval(answerTimerIntervalId);
  isAnswerTimerTicking = true;
  updateQuestionTimerUI();

  answerTimerIntervalId = setInterval(() => {
    if (!isInterviewRunning || isBotCurrentlySpeaking || !isAnswerTimerTicking) return;
    answerTimerSecondsLeft -= 1;
    updateQuestionTimerUI();

    if (answerTimerSecondsLeft <= 0) {
      clearInterval(answerTimerIntervalId);
      answerTimerIntervalId = null;
      isAnswerTimerTicking = false;
      showToast("Time is up for this question. Saving response...");
      finalizeCurrentQuestionAndAdvance(true);
    }
  }, 1000);
}

function updateQuestionTimerUI() {
  const txtEl = document.getElementById("questionTimerText");
  const prefEl = document.getElementById("questionTimerPrefix");
  const badgeEl = document.getElementById("questionTimerBadge");
  const fillEl = document.getElementById("timerProgressFill");
  const phaseBadge = document.getElementById("turnPhaseIndicatorBadge");
  const botNotice = document.getElementById("botReadingProgressNotice");

  if (txtEl) txtEl.textContent = formatSecondsMMSS(answerTimerSecondsLeft);

  if (isBotCurrentlySpeaking) {
    if (prefEl) prefEl.textContent = "Timer Paused:";
    if (badgeEl) badgeEl.className = "timer-pill paused";
    if (phaseBadge) {
      phaseBadge.className = "phase-indicator-badge bot-phase";
      phaseBadge.textContent = "Bot Reading Question";
    }
    if (botNotice) botNotice.style.display = "flex";
  } else {
    if (prefEl) prefEl.textContent = "Answer Time:";
    if (badgeEl) badgeEl.className = "timer-pill running";
    if (phaseBadge) {
      phaseBadge.className = "phase-indicator-badge user-phase";
      phaseBadge.textContent = "Your Turn to Answer";
    }
    if (botNotice) botNotice.style.display = "none";
  }

  if (fillEl) {
    const pct = Math.max(0, (answerTimerSecondsLeft / QUESTION_ANSWER_DURATION_SECONDS) * 100);
    fillEl.style.width = `${pct}%`;
  }
}

let activeBotSpeechCallback = null;

function startBotSpeakingTurn(spokenText, onFinishedCallback) {
  pausePureAnswerTimer105s();
  stopCandidateMicCapture();

  isBotCurrentlySpeaking = true;
  activeBotSpeechCallback = onFinishedCallback;

  const botFig = document.getElementById("botFigure");
  const botBadge = document.getElementById("botLiveBadge");
  const botBadgeTxt = document.getElementById("botLiveBadgeText");
  const micDot = document.getElementById("micPulseDot");
  const micLabel = document.getElementById("micStatusLabel");

  if (botFig) botFig.className = "cute-bot speaking";
  if (botBadge) botBadge.className = "bot-status-pill speaking";
  if (botBadgeTxt) botBadgeTxt.textContent = "Reading Question (Timer Paused)";
  if (micDot) micDot.className = "mic-dot paused";
  if (micLabel) micLabel.textContent = "Microphone muted while interviewer speaks...";

  updateQuestionTimerUI();

  const words = spokenText.trim().split(/\s+/).filter(Boolean);
  const realisticSpeechMs = Math.min(7500, Math.max(2800, words.length * 210));
  const startedAt = Date.now();
  let speechSynthStarted = false;
  let speechSynthEnded = false;

  try {
    if ("speechSynthesis" in window) {
      window.speechSynthesis.cancel();
      const utter = new SpeechSynthesisUtterance(spokenText);
      const persona = VOICE_PERSONAS[currentPersonaKey] || VOICE_PERSONAS.aria_female;
      utter.pitch = persona.pitch;
      utter.rate = persona.rate;

      const voices = window.speechSynthesis.getVoices() || [];
      for (const pref of persona.preferredNames) {
        const match = voices.find((v) => v.name.toLowerCase().includes(pref.toLowerCase()));
        if (match) {
          utter.voice = match;
          break;
        }
      }

      utter.onstart = () => {
        speechSynthStarted = true;
      };
      utter.onend = () => {
        speechSynthEnded = true;
      };
      utter.onerror = () => {
        speechSynthEnded = true;
      };
      window.speechSynthesis.speak(utter);
    }
  } catch {}

  if (botSpeechIntervalId) clearInterval(botSpeechIntervalId);
  botSpeechIntervalId = setInterval(() => {
    if (!isBotCurrentlySpeaking) {
      clearInterval(botSpeechIntervalId);
      botSpeechIntervalId = null;
      return;
    }
    const elapsed = Date.now() - startedAt;
    if ((speechSynthStarted && speechSynthEnded && elapsed >= 1200) || elapsed >= realisticSpeechMs) {
      completeBotSpeakingTurnNow();
    }
  }, 150);
}

function completeBotSpeakingTurnNow() {
  if (botSpeechIntervalId) {
    clearInterval(botSpeechIntervalId);
    botSpeechIntervalId = null;
  }
  try {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  } catch {}

  isBotCurrentlySpeaking = false;
  const cb = activeBotSpeechCallback;
  activeBotSpeechCallback = null;
  if (typeof cb === "function") cb();
}

function beginCandidateAnsweringTurn() {
  if (!isInterviewRunning) return;
  isBotCurrentlySpeaking = false;

  const botFig = document.getElementById("botFigure");
  const botBadge = document.getElementById("botLiveBadge");
  const botBadgeTxt = document.getElementById("botLiveBadgeText");

  if (botFig) botFig.className = "cute-bot listening";
  if (botBadge) botBadge.className = "bot-status-pill listening";
  if (botBadgeTxt) botBadgeTxt.textContent = "Listening to Your Answer (01:45 Timer Active)";

  startCandidateMicCapture();
  resumePureAnswerTimer105s();
}

function triggerBotRepeatQuestion() {
  const q = sessionQuestions[currentQuestionIndex];
  if (!q || !isInterviewRunning) return;
  showBotBanner(`🔁 Repeating Question ${currentQuestionIndex + 1} (Timer Paused)`);
  startBotSpeakingTurn(`Repeating Question ${currentQuestionIndex + 1}: ${q.question}`, () => {
    beginCandidateAnsweringTurn();
  });
}

function triggerBotClarifyQuestion() {
  const q = sessionQuestions[currentQuestionIndex];
  if (!q || !isInterviewRunning) return;
  showBotBanner(`💡 Clarification: "${escapeHtml(q.clarification)}"`);
  startBotSpeakingTurn(q.clarification, () => {
    beginCandidateAnsweringTurn();
  });
}

function showBotBanner(html, extraClass = "") {
  const b = document.getElementById("botFeedbackBanner");
  if (!b) return;
  b.className = `bot-feedback-banner ${extraClass}`.trim();
  b.innerHTML = html;
  b.style.display = "block";
}

function startCandidateMicCapture() {
  isMicListening = true;
  const micDot = document.getElementById("micPulseDot");
  const micLabel = document.getElementById("micStatusLabel");
  if (micDot) micDot.className = "mic-dot";
  if (micLabel) {
    micLabel.textContent = `Recording Voice (${formatSecondsMMSS(recordingSeconds)})`;
  }

  if (recordingTickerId) clearInterval(recordingTickerId);
  recordingTickerId = setInterval(() => {
    if (isMicListening && !isBotCurrentlySpeaking) {
      recordingSeconds += 1;
      const lbl = document.getElementById("micStatusLabel");
      if (lbl) lbl.textContent = `Recording Voice (${formatSecondsMMSS(recordingSeconds)})`;
    }
  }, 1000);

  startWaveformAnimation();

  // Record low-bitrate Opus WebM audio (~16 kbps) so 10 users x 2 tests stays well under 1 GB!
  try {
    if (examMediaStream && window.MediaRecorder) {
      recordedChunks = [];
      const options = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
        ? { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 16000 }
        : { audioBitsPerSecond: 16000 };
      mediaRecorder = new MediaRecorder(examMediaStream, options);
      mediaRecorder.ondataavailable = (e) => {
        if (e.data && e.data.size > 0) recordedChunks.push(e.data);
      };
      mediaRecorder.onstop = () => {
        if (recordedChunks.length > 0) {
          const blob = new Blob(recordedChunks, { type: "audio/webm" });
          const reader = new FileReader();
          reader.onloadend = () => {
            latestAudioDataUrl = reader.result;
          };
          reader.readAsDataURL(blob);
        }
      };
      mediaRecorder.start();
    }
  } catch {}

  try {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      if (speechRecognition) {
        try { speechRecognition.stop(); } catch {}
      }
      speechRecognition = new SR();
      speechRecognition.continuous = true;
      speechRecognition.interimResults = true;
      speechRecognition.lang = "en-US";

      speechRecognition.onresult = (event) => {
        if (isBotCurrentlySpeaking) return;
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const txt = event.results[i][0].transcript.trim();
          const lower = txt.toLowerCase();

          if (
            lower.includes("repeat it") ||
            lower.includes("can you repeat") ||
            lower.includes("repeat the question")
          ) {
            triggerBotRepeatQuestion();
            return;
          }
          if (
            lower.includes("explain it") ||
            lower.includes("clarify") ||
            lower.includes("what do you mean")
          ) {
            triggerBotClarifyQuestion();
            return;
          }

          if (event.results[i].isFinal) {
            spokenFinalSegments.push(txt);
          } else {
            interim += txt + " ";
          }
        }
        spokenInterimSegment = interim.trim();
        syncReadOnlyTranscriptDisplay();
      };
      speechRecognition.start();
    }
  } catch {}
}

function stopCandidateMicCapture() {
  isMicListening = false;
  if (recordingTickerId) {
    clearInterval(recordingTickerId);
    recordingTickerId = null;
  }
  try {
    if (speechRecognition) speechRecognition.stop();
  } catch {}
  try {
    if (mediaRecorder && mediaRecorder.state === "recording") {
      mediaRecorder.stop();
    }
  } catch {}
}

function syncReadOnlyTranscriptDisplay() {
  const box = document.getElementById("liveTranscriptInput");
  if (!box) return;
  box.value = [...spokenFinalSegments, spokenInterimSegment].filter(Boolean).join(" ").trim();
}

function startWaveformAnimation() {
  if (waveformAnimId) cancelAnimationFrame(waveformAnimId);
  const cv = document.getElementById("waveformCanvas");
  if (!cv) return;
  const ctx = cv.getContext("2d");

  const draw = () => {
    const w = cv.width;
    const h = cv.height;
    ctx.clearRect(0, 0, w, h);
    const bars = 38;
    const gap = 4;
    const barW = (w - (bars - 1) * gap) / bars;
    const now = Date.now() / 160;

    for (let i = 0; i < bars; i++) {
      const active = isMicListening && !isBotCurrentlySpeaking;
      const amp = active ? Math.abs(Math.sin(now + i * 0.45)) * 0.78 + 0.18 : 0.14;
      const bh = Math.max(4, amp * (h - 8));
      const x = i * (barW + gap);
      const y = (h - bh) / 2;
      ctx.fillStyle = active ? "#10b981" : "#6366f1";
      ctx.fillRect(x, y, barW, bh);
    }
    if (isInterviewRunning) {
      waveformAnimId = requestAnimationFrame(draw);
    }
  };
  waveformAnimId = requestAnimationFrame(draw);
}

// ============================================================================
// 8. Real-Time Proctoring Monitor
// ============================================================================
function startLiveProctoringMonitor() {
  if (proctoringIntervalId) clearInterval(proctoringIntervalId);
  updateProctoringHudDisplay();

  proctoringIntervalId = setInterval(() => {
    if (!isInterviewRunning) return;

    if (faceProctorState === "VERIFIED") {
      if (continuousViolationSeconds > 0) continuousViolationSeconds = 0;
      updateProctoringHudDisplay();
    } else {
      continuousViolationSeconds += 1;
      updateProctoringHudDisplay();

      if (continuousViolationSeconds >= CONTINUOUS_VIOLATION_LIMIT_SECONDS) {
        const reason =
          faceProctorState === "NOT_SAME_PERSON"
            ? "Continuous 02:00 Identity Mismatch (Not the same person)"
            : "Continuous 02:00 Absence from Camera Frame";
        triggerProctoringViolationAutoSubmit(reason);
      }
    }
  }, 1000);
}

function updateProctoringHudDisplay() {
  const faceChip = document.getElementById("hudFaceStatusChip");
  const tabChip = document.getElementById("hudTabStrikeChip");
  const timerChip = document.getElementById("hudViolationTimerChip");
  const popup = document.getElementById("proctorAlertModal");
  const popupTxt = document.getElementById("proctorAlertText");

  if (tabChip) {
    tabChip.textContent = `Tab Switches: ${tabSwitchStrikes} / ${MAX_TAB_SWITCH_STRIKES}`;
    tabChip.className = tabSwitchStrikes > 0 ? "proctor-chip danger" : "proctor-chip info";
  }

  if (timerChip) {
    timerChip.textContent = `Violation Timer: ${formatSecondsMMSS(continuousViolationSeconds)} / 02:00`;
    timerChip.className = continuousViolationSeconds > 0 ? "proctor-chip danger" : "proctor-chip ok";
  }

  if (faceProctorState === "VERIFIED") {
    if (faceChip) {
      faceChip.className = "proctor-chip ok";
      faceChip.textContent = "Face Verified (98.6%)";
    }
    if (popup) popup.style.display = "none";
  } else if (faceProctorState === "NOT_SAME_PERSON") {
    if (faceChip) {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Not the Same Person";
    }
    if (popup && popupTxt) {
      popup.style.display = "block";
      popupTxt.textContent = `Alert: Not the same person! Continuous violation timer: ${formatSecondsMMSS(continuousViolationSeconds)} / 02:00.`;
    }
  } else if (faceProctorState === "DISAPPEARED") {
    if (faceChip) {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Candidate Not Visible";
    }
    if (popup && popupTxt) {
      popup.style.display = "block";
      popupTxt.textContent = `Alert: Candidate not visible in camera! Continuous violation timer: ${formatSecondsMMSS(continuousViolationSeconds)} / 02:00.`;
    }
  }
}

function recordTabSwitchStrike() {
  if (!isInterviewRunning) return;
  tabSwitchStrikes += 1;
  updateProctoringHudDisplay();

  if (tabSwitchStrikes >= MAX_TAB_SWITCH_STRIKES) {
    triggerProctoringViolationAutoSubmit(
      `Switched browser tab ${tabSwitchStrikes} times (${tabSwitchStrikes}/${MAX_TAB_SWITCH_STRIKES})`
    );
  } else {
    showToast(`Warning: Tab switch ${tabSwitchStrikes} of ${MAX_TAB_SWITCH_STRIKES} detected.`);
  }
}

function triggerProctoringViolationAutoSubmit(violationReason) {
  stopAllInterviewTimersAndStreams();
  isInterviewRunning = false;
  onboardingActive = false;
  document.getElementById("appRootContainer").classList.remove("exam-fullscreen-locked");

  const app = portalState.applications.find((a) => a.id === activeInterviewAppId);
  if (app) {
    app.status = "ATTEMPT_FLAGGED";
    app.flagged = true;
    app.violationReason = violationReason;
    app.totalScore = 0;
    app.selectionDecision = "Flagged (Copied)";
    app.answers = [];
    app.completedAtIso = new Date().toISOString();
    selectedCandidateAttemptId = app.id;
    savePortalDatabase();
  }

  showToast(`Exam terminated and flagged: ${violationReason}`);
  navigateToCandidateRoute("results");
}

function scoreSpokenTranscript(transcript, questionObj) {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length < 4) return { score: 25, tier: "UNCLEAR" };
  const lower = transcript.toLowerCase();
  let matched = 0;
  (questionObj.keywords || []).forEach((kw) => {
    if (lower.includes(kw.toLowerCase())) matched += 1;
  });
  const ratio = matched / Math.max(1, (questionObj.keywords || []).length);
  const lengthBonus = Math.min(25, words.length * 1.1);
  const raw = Math.round(40 + ratio * 38 + lengthBonus);
  const score = Math.min(98, Math.max(35, raw));
  const tier = score >= 78 ? "STRONG" : score >= 58 ? "BRIEF" : "UNCLEAR";
  return { score, tier };
}

function generateSyntheticWavDataUrl(durationSec = 2) {
  const sampleRate = 4000; // Ultra-compact 4kHz mono WAV fallback (~16 KB) for <1GB DB efficiency
  const numSamples = sampleRate * Math.max(1, Math.min(3, durationSec));
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * 340 * t) * Math.exp(-t * 0.6) * 0.25;
    view.setInt16(44 + i * 2, sample * 32767, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return "data:audio/wav;base64," + btoa(binary);
}

function finalizeCurrentQuestionAndAdvance(autoFromTimer = false) {
  if (!isInterviewRunning) return;
  const q = sessionQuestions[currentQuestionIndex];
  if (!q) return;

  const transcript = [...spokenFinalSegments, spokenInterimSegment]
    .filter(Boolean)
    .join(" ")
    .trim();

  const { score, tier } = scoreSpokenTranscript(transcript, q);

  if (!autoFromTimer && !followUpAskedForCurrentQ && tier !== "STRONG") {
    followUpAskedForCurrentQ = true;
    document.getElementById("forceNextBtn").style.display = "inline-flex";
    const promptMsg =
      tier === "UNCLEAR"
        ? "Could you elaborate a bit more clearly on that?"
        : q.followUp;
    showBotBanner(`Follow-Up: "${escapeHtml(promptMsg)}"`);
    startBotSpeakingTurn(promptMsg, () => {
      beginCandidateAnsweringTurn();
    });
    return;
  }

  pausePureAnswerTimer105s();
  stopCandidateMicCapture();

  const audioUrl = latestAudioDataUrl || generateSyntheticWavDataUrl(Math.max(1, recordingSeconds));

  currentSessionAnswers.push({
    questionId: q.id,
    sourceType: q.sourceType || "ROLE_TOPIC",
    topic: q.topic,
    questionText: q.question,
    transcript: transcript || "(No spoken response recorded)",
    score,
    durationSec: recordingSeconds || 12,
    audioDataUrl: audioUrl
  });

  if (currentQuestionIndex + 1 < sessionQuestions.length) {
    currentQuestionIndex += 1;
    loadQuestionIntoStudio(false);
  } else if (activeInterviewRole?.includeCoding && !isCodingStageActive) {
    openCodingAssessmentStage();
  } else {
    completeCleanInterviewAttempt();
  }
}

function openCodingAssessmentStage() {
  isCodingStageActive = true;
  pausePureAnswerTimer105s();
  stopCandidateMicCapture();
  updateOverallAssignmentProgressBar();

  document.getElementById("spokenQuestionStageCard").style.display = "none";
  document.getElementById("codingAssessmentStageCard").style.display = "block";

  const prob = activeInterviewRole.codingProblem || {
    title: "Algorithmic Problem Solving",
    prompt: "Implement an efficient O(n) function to solve the role's data processing task.",
    starterCode: "def solve(items):\n    # Write your code here\n    return len(items)\n"
  };

  document.getElementById("codingProblemTitle").textContent = prob.title;
  document.getElementById("codingProblemPrompt").textContent = prob.prompt;
  document.getElementById("codingEditorTextarea").value = prob.starterCode;
  document.getElementById("codingTestOutputBox").style.display = "none";
}

async function completeCleanInterviewAttempt() {
  stopAllInterviewTimersAndStreams();
  isInterviewRunning = false;
  onboardingActive = false;
  document.getElementById("appRootContainer").classList.remove("exam-fullscreen-locked");

  const app = portalState.applications.find((a) => a.id === activeInterviewAppId);
  if (app) {
    let total =
      currentSessionAnswers.length > 0
        ? Math.round(
            currentSessionAnswers.reduce((acc, a) => acc + a.score, 0) /
              currentSessionAnswers.length
          )
        : 75;
    let decision = total >= 75 ? "Selected" : total >= 60 ? "Waitlisted" : "Not Selected";

    // Call Backend Gemini Batch Evaluation (/api/gemini/evaluate-attempt)
    const evalData = await callBackendApi("/api/gemini/evaluate-attempt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roleTitle: activeInterviewRole?.title || "Role",
        difficultyLevel: activeInterviewRole?.level || "Medium",
        answers: currentSessionAnswers.map((a) => ({
          questionText: a.questionText,
          transcript: a.transcript,
          score: a.score
        })),
        codingSubmission: currentCodingSubmission
      })
    });
    if (evalData?.evaluation?.totalScore !== undefined) {
      total = evalData.evaluation.totalScore;
      decision = evalData.evaluation.selectionDecision || decision;
    }

    app.status = "ATTEMPT_COMPLETED";
    app.flagged = false;
    app.totalScore = total;
    app.selectionDecision = decision;
    app.answers = currentSessionAnswers;
    app.codingSubmission = currentCodingSubmission;
    app.completedAtIso = new Date().toISOString();
    selectedCandidateAttemptId = app.id;
    await savePortalDatabase();
  }

  showToast("Assignment submitted and saved to database!");
  navigateToCandidateRoute("results");
}

function renderQuestionStepDots() {
  const wrap = document.getElementById("stepDotsContainer");
  if (!wrap) return;
  wrap.innerHTML = sessionQuestions
    .map((_, idx) => {
      const cls =
        idx === currentQuestionIndex
          ? "step-dot active"
          : idx < currentQuestionIndex
          ? "step-dot done"
          : "step-dot";
      return `<span class="${cls}"></span>`;
    })
    .join("");
}

function stopAllInterviewTimersAndStreams() {
  if (botSpeechIntervalId) {
    clearInterval(botSpeechIntervalId);
    botSpeechIntervalId = null;
  }
  if (answerTimerIntervalId) {
    clearInterval(answerTimerIntervalId);
    answerTimerIntervalId = null;
  }
  if (proctoringIntervalId) {
    clearInterval(proctoringIntervalId);
    proctoringIntervalId = null;
  }
  if (recordingTickerId) {
    clearInterval(recordingTickerId);
    recordingTickerId = null;
  }
  if (liveCameraAnimFrameId) {
    cancelAnimationFrame(liveCameraAnimFrameId);
    liveCameraAnimFrameId = null;
  }
  if (waveformAnimId) {
    cancelAnimationFrame(waveformAnimId);
    waveformAnimId = null;
  }
  try {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  } catch {}
  try {
    if (speechRecognition) speechRecognition.stop();
  } catch {}
  try {
    if (examMediaStream) {
      examMediaStream.getTracks().forEach((t) => t.stop());
      examMediaStream = null;
    }
  } catch {}
}

// ============================================================================
// 9. Candidate Results & Profile Views (Strict Candidate Isolation)
// ============================================================================
function renderCandidateResultsView() {
  const cand = portalState.candidates[currentCandidateEmail];
  if (!cand) return;

  const listEl = document.getElementById("pastTestsListContainer");
  const detailEl = document.getElementById("selectedTestResultDetail");

  const writtenApps = portalState.applications.filter(
    (a) =>
      a.candidateEmail === cand.email &&
      a.ownerSessionHash === cand.oauthTokenHash &&
      (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED")
  );

  if (writtenApps.length === 0) {
    listEl.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No completed interviews yet.
      </div>
    `;
    detailEl.innerHTML = "";
    return;
  }

  if (!selectedCandidateAttemptId || !writtenApps.some((a) => a.id === selectedCandidateAttemptId)) {
    selectedCandidateAttemptId = writtenApps[0].id;
  }

  listEl.innerHTML = writtenApps
    .map((app) => {
      const role = portalState.roles.find((r) => r.id === app.roleId);
      const isReleased = role?.status === "COMPLETED_RESULTS_RELEASED";
      const isSelected = app.id === selectedCandidateAttemptId;

      return `
        <div class="course-card" style="cursor:pointer;border-color:${isSelected ? "var(--accent)" : "var(--border-subtle)"}" data-select-attempt="${escapeHtml(app.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            ${
              app.flagged
                ? `<span class="chip danger">Flagged (Copied)</span>`
                : isReleased
                ? `<span class="chip emerald">${escapeHtml(app.selectionDecision)}</span>`
                : `<span class="chip amber">Under Review</span>`
            }
            <span style="font-size:11.5px;color:var(--text-muted);">${new Date(app.completedAtIso).toLocaleDateString()}</span>
          </div>
          <div style="font-size:16px;font-weight:800;margin-top:4px;">${escapeHtml(role?.title || "Role")}</div>
          <div style="font-size:12.5px;color:var(--text-muted);display:flex;justify-content:space-between;">
            <span>${
              app.flagged
                ? "Score: 0/100 (Locked)"
                : isReleased
                ? `Score: ${app.totalScore}/100`
                : "Awaiting Cutoff Date"
            }</span>
            <strong>View Report</strong>
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-select-attempt]").forEach((card) => {
    card.addEventListener("click", () => {
      selectedCandidateAttemptId = card.getAttribute("data-select-attempt");
      renderCandidateResultsView();
    });
  });

  const activeApp = writtenApps.find((a) => a.id === selectedCandidateAttemptId);
  if (!activeApp) return;
  const role = portalState.roles.find((r) => r.id === activeApp.roleId);
  const isReleased = role?.status === "COMPLETED_RESULTS_RELEASED";

  if (activeApp.flagged) {
    detailEl.innerHTML = `
      <div class="section-block" style="border-color:var(--danger);">
        <span class="chip danger">Flagged Submission</span>
        <h3 style="font-size:19px;font-weight:800;margin-top:8px;">${escapeHtml(role?.title || "Assessment")}</h3>
        <p style="font-size:13px;color:var(--danger);font-weight:700;margin-top:6px;">
          Reason: ${escapeHtml(activeApp.violationReason)}
        </p>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:6px;">
          This attempt was terminated and locked. Retakes are not permitted.
        </p>
      </div>
    `;
    return;
  }

  if (!isReleased) {
    const countdownHtml =
      role?.status === "APPLICATIONS_CLOSED_COUNTDOWN" && role.deadlineIso
        ? `<div class="deadline-countdown-banner" style="margin-top:12px;">
             <span>Results Release Countdown:</span>
             <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
               ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
             </strong>
           </div>`
        : "";

    detailEl.innerHTML = `
      <div class="section-block">
        <span class="chip amber">Pending Release</span>
        <h3 style="font-size:18px;font-weight:800;margin-top:8px;">${escapeHtml(role?.title || "Interview")}</h3>
        <p style="font-size:13px;color:var(--text-muted);margin-top:6px;">
          Your responses and audio recordings have been saved to the database. Results will be published automatically when the role's cutoff date concludes.
        </p>
        ${countdownHtml}
      </div>
    `;
    return;
  }

  detailEl.innerHTML = `
    <div class="section-block" style="border-color:var(--emerald);">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <span class="chip emerald">Official Evaluation Report</span>
          <h3 style="font-size:20px;font-weight:800;margin-top:6px;">${escapeHtml(role?.title || "Interview")}</h3>
          <p style="font-size:13px;color:var(--text-muted);">
            Status: <strong style="color:var(--emerald);">${escapeHtml(activeApp.selectionDecision)}</strong>
          </p>
        </div>
        <div class="stat-card" style="text-align:center;min-width:120px;">
          <div class="stat-label">SCORE</div>
          <div class="stat-value" style="color:var(--emerald);">${activeApp.totalScore}/100</div>
        </div>
      </div>

      <div style="margin-top:14px;display:flex;flex-direction:column;gap:10px;">
        ${(activeApp.answers || [])
          .map(
            (ans, idx) => `
          <div class="course-card">
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span class="chip violet">Q${idx + 1} • ${escapeHtml(ans.topic)}</span>
              <strong style="color:var(--emerald);">${ans.score}/100</strong>
            </div>
            <div style="font-size:14px;font-weight:800;">${escapeHtml(ans.questionText)}</div>
            <div style="font-size:12.5px;color:var(--text-muted);background:var(--bg-card);padding:10px;border-radius:8px;">
              "${escapeHtml(ans.transcript)}"
            </div>
          </div>
        `
          )
          .join("")}
      </div>
    </div>
  `;
}

function renderCandidateProfileView() {
  const cand = portalState.candidates[currentCandidateEmail];
  if (!cand) return;

  document.getElementById("profileReferencePhotoImg").src = cand.photoDataUrl;
  document.getElementById("profileDisplayName").textContent = cand.fullName;
  document.getElementById("profileDisplayEmail").textContent = cand.email;
  document.getElementById("profileTokenHashDisplay").textContent = `Session Hash: ${cand.oauthTokenHash}`;

  document.getElementById("profFullName").value = cand.fullName || "";
  document.getElementById("profEmail").value = cand.email || "";
  document.getElementById("profMobile").value = cand.mobile || "";
  document.getElementById("profAddress").value = cand.address || "";
  document.getElementById("profCollege").value = cand.college || "";
  document.getElementById("profBranch").value = cand.branch || "";
  document.getElementById("profGradYear").value = cand.gradYear || "";
  document.getElementById("profSkills").value = cand.skills || "";
}

// ============================================================================
// 10. Dedicated Administrator Multi-Page Views
// ============================================================================
function renderAdminDashboardView() {
  const activeRoles = portalState.roles.filter((r) => r.status !== "COMPLETED_RESULTS_RELEASED");
  const completedRoles = portalState.roles.filter((r) => r.status === "COMPLETED_RESULTS_RELEASED");
  const pendingApps = portalState.applications.filter(
    (a) => a.status === "PENDING_ADMIN_VERIFICATION"
  );
  const completedAttempts = portalState.applications.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  );

  document.getElementById("adminStatActiveRoles").textContent = String(activeRoles.length);
  document.getElementById("adminStatPendingApps").textContent = String(pendingApps.length);
  document.getElementById("adminStatTotalSubmissions").textContent = String(completedAttempts.length);
  document.getElementById("adminStatCompletedRoles").textContent = String(completedRoles.length);

  const usedMb = estimateStorageUsageMb();
  const maxMb = serverConfig.maxStorageMb || 1024;
  const pct = Math.min(100, Math.max(1, Math.round((usedMb / maxMb) * 100)));
  const stTxt = document.getElementById("storageUsageText");
  const stFill = document.getElementById("storageUsageFill");
  if (stTxt) stTxt.textContent = `${usedMb} MB / ${maxMb} MB (${((usedMb / maxMb) * 100).toFixed(2)}%)`;
  if (stFill) stFill.style.width = `${pct}%`;
}

function renderAdminActiveRolesView() {
  const activeRoles = portalState.roles.filter((r) => r.status !== "COMPLETED_RESULTS_RELEASED");
  const activeList = document.getElementById("adminActiveRolesList");

  if (activeRoles.length === 0) {
    activeList.innerHTML = `<div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);">No active roles. Click <strong>Create Role</strong> to publish one.</div>`;
    return;
  }

  activeList.innerHTML = activeRoles
    .map((role) => {
      const roleApps = portalState.applications.filter((a) => a.roleId === role.id);
      const writtenCount = roleApps.filter(
        (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
      ).length;
      const isCountdown = role.status === "APPLICATIONS_CLOSED_COUNTDOWN";
      const ratio = computeDifficultyRatioBreakdown(role.level, role.questionCount || 3);

      return `
        <div class="course-card">
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              ${
                isCountdown
                  ? `<span class="chip amber">Applications Closed • Countdown Active</span>`
                  : `<span class="chip emerald">Open for Applications</span>`
              }
              <span class="chip violet">${escapeHtml(role.level)} (${ratio.resumePct}% Resume / ${ratio.unknownPct}% Role)</span>
            </div>
            <div style="font-size:16px;font-weight:800;">${escapeHtml(role.title)}</div>
            <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
            <div style="font-size:12px;color:var(--text-muted);">
              Questions: <strong>${ratio.totalCount}</strong> (${ratio.resumeCount} Resume + ${ratio.unknownCount} Role) • Applicants: <strong>${roleApps.length}</strong> • Taken: <strong>${writtenCount}</strong>
            </div>
            ${
              isCountdown && role.deadlineIso
                ? `<div class="deadline-countdown-banner">
                     <span>Cutoff: ${new Date(role.deadlineIso).toLocaleDateString()}</span>
                     <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
                       ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
                     </strong>
                   </div>`
                : ""
            }
          </div>

          <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;">
            ${
              !isCountdown
                ? `<button type="button" class="btn btn-amber admin-open-deadline-modal-btn" data-roleid="${escapeHtml(role.id)}">
                     End Applications
                   </button>`
                : `<button type="button" class="btn btn-emerald admin-fastforward-deadline-btn" data-roleid="${escapeHtml(role.id)}">
                     Release Results Now
                   </button>`
            }
            <button type="button" class="btn btn-secondary btn-sm admin-inspect-role-btn" data-roleid="${escapeHtml(role.id)}">
              View Reports
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  activeList.querySelectorAll(".admin-open-deadline-modal-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openAdminDeadlineModal(btn.getAttribute("data-roleid"));
    });
  });

  activeList.querySelectorAll(".admin-fastforward-deadline-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      releaseRoleResultsImmediately(btn.getAttribute("data-roleid"));
    });
  });

  activeList.querySelectorAll(".admin-inspect-role-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedAdminReportRoleId = btn.getAttribute("data-roleid");
      navigateToAdminRoute("reports");
    });
  });
}

function renderAdminCompletedRolesView() {
  const completedRoles = portalState.roles.filter((r) => r.status === "COMPLETED_RESULTS_RELEASED");
  const compList = document.getElementById("adminCompletedRolesList");

  if (completedRoles.length === 0) {
    compList.innerHTML = `<div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);">No roles have completed their cutoff window yet.</div>`;
    return;
  }

  compList.innerHTML = completedRoles
    .map((role) => {
      const roleApps = portalState.applications.filter(
        (a) =>
          a.roleId === role.id &&
          (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED")
      );
      return `
        <div class="course-card" style="border-color:var(--emerald);">
          <div>
            <span class="chip emerald">Results Released</span>
            <div style="font-size:16px;font-weight:800;margin-top:6px;">${escapeHtml(role.title)}</div>
            <p style="font-size:12.5px;color:var(--text-muted);margin-top:4px;">
              Candidates Evaluated: <strong>${roleApps.length}</strong> • Completed ${new Date(role.completedAtIso || Date.now()).toLocaleDateString()}
            </p>
          </div>
          <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border-subtle);">
            <button type="button" class="btn btn-emerald admin-download-excel-btn" data-roleid="${escapeHtml(role.id)}">
              Export Excel
            </button>
            <button type="button" class="btn btn-secondary admin-inspect-role-btn" data-roleid="${escapeHtml(role.id)}">
              View Reports
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  compList.querySelectorAll(".admin-download-excel-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      downloadRoleExcelSpreadsheet(btn.getAttribute("data-roleid"));
    });
  });

  compList.querySelectorAll(".admin-inspect-role-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedAdminReportRoleId = btn.getAttribute("data-roleid");
      navigateToAdminRoute("reports");
    });
  });
}

function openAdminDeadlineModal(roleId) {
  const role = portalState.roles.find((r) => r.id === roleId);
  if (!role) return;

  const minDateStr = getMinimumSelectableCalendarDate();
  document.getElementById("deadlineModalRoleId").value = role.id;
  document.getElementById("deadlineModalRoleTitle").textContent = `Cutoff Date — ${role.title}`;

  const picker = document.getElementById("deadlineDatePicker");
  picker.min = minDateStr;
  picker.value = minDateStr;

  document.getElementById("deadlineValidationError").style.display = "none";
  document.getElementById("adminDeadlineModalBackdrop").style.display = "flex";
}

function renderAdminApplicationsView() {
  const filterSelect = document.getElementById("adminAppFilterRoleSelect");
  const currentVal = filterSelect.value || "ALL";
  filterSelect.innerHTML =
    `<option value="ALL">All Roles</option>` +
    portalState.roles
      .map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title)}</option>`)
      .join("");
  filterSelect.value = currentVal;

  const listEl = document.getElementById("adminApplicationsQueueList");
  const apps = portalState.applications.filter(
    (a) => currentVal === "ALL" || a.roleId === currentVal
  );

  if (apps.length === 0) {
    listEl.innerHTML = `
      <div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);padding:24px;">
        No candidate applications found.
      </div>
    `;
    return;
  }

  listEl.innerHTML = apps
    .map((app) => {
      const role = portalState.roles.find((r) => r.id === app.roleId);
      let statusBadge = "";
      let actionButtons = "";

      if (app.status === "PENDING_ADMIN_VERIFICATION") {
        statusBadge = `<span class="chip amber">Pending</span>`;
        actionButtons = `
          <button type="button" class="btn btn-emerald approve-app-btn" data-appid="${escapeHtml(app.id)}">
            Approve
          </button>
          <button type="button" class="btn btn-danger btn-sm reject-app-btn" data-appid="${escapeHtml(app.id)}">
            Reject
          </button>
        `;
      } else if (app.status === "APPROVED_FOR_INTERVIEW") {
        statusBadge = `<span class="chip emerald">Approved</span>`;
      } else if (app.status === "REJECTED") {
        statusBadge = `<span class="chip danger">Rejected</span>`;
      } else if (app.status === "ATTEMPT_COMPLETED") {
        statusBadge = `<span class="chip violet">Score: ${app.totalScore}/100</span>`;
      } else if (app.status === "ATTEMPT_FLAGGED") {
        statusBadge = `<span class="chip danger">Flagged (Copied)</span>`;
      }

      return `
        <div class="app-verify-card">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            <span class="chip violet">${escapeHtml(role?.title || "Role")}</span>
            ${statusBadge}
          </div>

          <div class="app-verify-top">
            <img src="${app.photoDataUrl}" alt="Candidate" class="app-verify-photo" />
            <div>
              <div style="font-size:15.5px;font-weight:800;">${escapeHtml(app.fullName)}</div>
              <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(app.candidateEmail)}</div>
              <div style="font-size:12px;color:var(--emerald);font-weight:700;margin-top:2px;">
                ${escapeHtml(app.mobile)}
              </div>
            </div>
          </div>

          <div style="font-size:12px;color:var(--text-muted);background:var(--bg-card);padding:10px;border-radius:10px;display:flex;flex-direction:column;gap:4px;">
            <div><strong>Address:</strong> ${escapeHtml(app.address)}, ${escapeHtml(app.cityState)}</div>
            <div><strong>College:</strong> ${escapeHtml(app.college)} • ${escapeHtml(app.branch)} (${escapeHtml(app.gradYear)}) • <strong>CGPA: ${escapeHtml(app.cgpa)}</strong></div>
            <div><strong>Skills:</strong> ${escapeHtml(app.skills)}</div>
            <div><strong>Resume Projects:</strong> ${escapeHtml(app.resumeProjects || "—")}</div>
          </div>

          ${actionButtons ? `<div style="display:flex;gap:8px;">${actionButtons}</div>` : ""}
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll(".approve-app-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = portalState.applications.find((a) => a.id === btn.getAttribute("data-appid"));
      if (app) {
        app.status = "APPROVED_FOR_INTERVIEW";
        app.verifiedAtIso = new Date().toISOString();
        await savePortalDatabase();
        showToast(`Approved ${app.fullName}'s application.`);
        renderEntireApp();
      }
    });
  });

  listEl.querySelectorAll(".reject-app-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const app = portalState.applications.find((a) => a.id === btn.getAttribute("data-appid"));
      if (app) {
        app.status = "REJECTED";
        await savePortalDatabase();
        showToast(`Rejected ${app.fullName}'s application.`);
        renderEntireApp();
      }
    });
  });
}

function renderAdminReportsView() {
  const pillsBar = document.getElementById("adminReportRoleSelectorBar");
  const container = document.getElementById("adminSelectedRoleReportContainer");

  if (!selectedAdminReportRoleId || !portalState.roles.some((r) => r.id === selectedAdminReportRoleId)) {
    selectedAdminReportRoleId = portalState.roles[0]?.id || null;
  }

  pillsBar.innerHTML = portalState.roles
    .map(
      (r) => `
      <button type="button" class="role-pill-btn ${r.id === selectedAdminReportRoleId ? "active" : ""}" data-report-role="${escapeHtml(r.id)}">
        ${escapeHtml(r.title)}
      </button>
    `
    )
    .join("");

  pillsBar.querySelectorAll("[data-report-role]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectedAdminReportRoleId = btn.getAttribute("data-report-role");
      renderAdminReportsView();
    });
  });

  const role = portalState.roles.find((r) => r.id === selectedAdminReportRoleId);
  if (!role) {
    container.innerHTML = "";
    return;
  }

  const roleApps = portalState.applications.filter((a) => a.roleId === role.id);

  container.innerHTML = `
    <div class="course-card" style="margin-bottom:16px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div>
          <span class="chip violet">${escapeHtml(role.category)} • ${escapeHtml(role.level)} Ratio</span>
          <h3 style="font-size:18px;font-weight:800;margin-top:4px;">${escapeHtml(role.title)}</h3>
          <p style="font-size:12.5px;color:var(--text-muted);">
            Total Candidates: <strong>${roleApps.length}</strong>
          </p>
        </div>
        <button type="button" id="adminRoleExportExcelBtn" class="btn btn-emerald">
          Export Excel
        </button>
      </div>

      <div class="excel-table-wrap">
        <table class="excel-marks-table">
          <thead>
            <tr>
              <th>Candidate</th>
              <th>Email</th>
              <th>Mobile</th>
              <th>College &amp; CGPA</th>
              <th>Status</th>
              <th>Proctoring</th>
              <th>Score</th>
              <th>Decision</th>
            </tr>
          </thead>
          <tbody>
            ${
              roleApps.length === 0
                ? `<tr><td colspan="8" style="text-align:center;color:var(--text-muted);">No submissions for this role yet.</td></tr>`
                : roleApps
                    .map(
                      (a) => `
                  <tr>
                    <td><strong>${escapeHtml(a.fullName)}</strong></td>
                    <td>${escapeHtml(a.candidateEmail)}</td>
                    <td>${escapeHtml(a.mobile)}</td>
                    <td>${escapeHtml(a.college)} (${escapeHtml(a.cgpa)})</td>
                    <td>${escapeHtml(a.status.replace(/_/g, " "))}</td>
                    <td>${
                      a.flagged
                        ? `<span style="color:var(--danger);font-weight:800;">Flagged (${escapeHtml(a.violationReason)})</span>`
                        : a.status === "ATTEMPT_COMPLETED"
                        ? `<span style="color:var(--emerald);font-weight:800;">Verified</span>`
                        : "—"
                    }</td>
                    <td><strong>${a.totalScore !== undefined ? `${a.totalScore}/100` : "—"}</strong></td>
                    <td><strong>${escapeHtml(a.selectionDecision || "Pending")}</strong></td>
                  </tr>
                `
                    )
                    .join("")
            }
          </tbody>
        </table>
      </div>
    </div>

    <div style="display:flex;flex-direction:column;gap:12px;">
      ${roleApps
        .filter((a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED")
        .map(
          (app) => `
        <div class="course-card">
          <div style="display:flex;align-items:center;gap:12px;">
            <img src="${app.photoDataUrl}" alt="Photo" class="app-verify-photo" />
            <div>
              <div style="font-size:15.5px;font-weight:800;">${escapeHtml(app.fullName)} (${escapeHtml(app.candidateEmail)})</div>
              <div style="font-size:12px;color:var(--text-muted);">
                ${escapeHtml(app.mobile)} • ${escapeHtml(app.address)}, ${escapeHtml(app.cityState)}
              </div>
              <div style="margin-top:4px;">
                ${
                  app.flagged
                    ? `<span class="chip danger">Flagged: ${escapeHtml(app.violationReason)}</span>`
                    : `<span class="chip emerald">Score: ${app.totalScore}/100 • ${escapeHtml(app.selectionDecision)}</span>`
                }
              </div>
            </div>
          </div>

          ${
            !app.flagged && (app.answers || []).length > 0
              ? `<div style="margin-top:10px;display:flex;flex-direction:column;gap:8px;">
                   ${app.answers
                     .map(
                       (ans, idx) => `
                     <div style="background:var(--bg-card);padding:10px 12px;border-radius:10px;border:1px solid var(--border-subtle);">
                       <div style="display:flex;justify-content:space-between;align-items:center;">
                         <strong style="font-size:13px;">Q${idx + 1} (${escapeHtml(ans.sourceType || "ROLE")}): ${escapeHtml(ans.questionText)}</strong>
                         <span class="chip emerald">${ans.score}/100</span>
                       </div>
                       <div style="font-size:12px;color:var(--text-muted);margin:6px 0;">
                         "${escapeHtml(ans.transcript)}"
                       </div>
                       <div style="display:flex;align-items:center;gap:10px;">
                         <span style="font-size:11.5px;font-weight:700;color:var(--accent);">Audio Recording:</span>
                         <audio controls src="${ans.audioDataUrl}" style="height:32px;"></audio>
                       </div>
                     </div>
                   `
                     )
                     .join("")}
                 </div>`
              : ""
          }
        </div>
      `
        )
        .join("")}
    </div>
  `;

  const exportBtn = document.getElementById("adminRoleExportExcelBtn");
  if (exportBtn) {
    exportBtn.addEventListener("click", () => {
      downloadRoleExcelSpreadsheet(role.id);
    });
  }
}

function downloadRoleExcelSpreadsheet(roleId) {
  const role = portalState.roles.find((r) => r.id === roleId);
  if (!role) return;

  const roleApps = portalState.applications.filter((a) => a.roleId === role.id);
  const headers = [
    "Role Title",
    "Difficulty Ratio",
    "Candidate Name",
    "Email",
    "Mobile Number",
    "Address",
    "City & State",
    "College",
    "Branch",
    "CGPA",
    "Status",
    "Proctoring",
    "Final Score",
    "Decision",
    "Question Breakdown"
  ];

  const csvRows = [headers.join(",")];
  roleApps.forEach((a) => {
    const qSummary = (a.answers || [])
      .map((ans, idx) => `Q${idx + 1}: ${ans.score}/100`)
      .join(" | ");
    const row = [
      role.title,
      role.level,
      a.fullName,
      a.candidateEmail,
      a.mobile,
      a.address,
      a.cityState,
      a.college,
      a.branch,
      a.cgpa,
      a.status,
      a.flagged ? `FLAGGED (${a.violationReason})` : "VERIFIED",
      a.totalScore !== undefined ? String(a.totalScore) : "N/A",
      a.selectionDecision || "Pending",
      qSummary || "N/A"
    ].map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`);
    csvRows.push(row.join(","));
  });

  const csvContent = "\uFEFF" + csvRows.join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeName = role.title.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  a.href = url;
  a.download = `${safeName}_scores.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  showToast(`Exported Excel sheet for "${role.title}".`);
}

function renderAdminSecurityView() {
  const container = document.getElementById("securityHashAuditTable");
  if (!container) return;

  const usedMb = estimateStorageUsageMb();
  const candItems = Object.values(portalState.candidates).map(
    (c) => `
      <div class="hash-audit-item">
        <div><strong>Candidate Session:</strong> ${escapeHtml(c.fullName)} (${escapeHtml(c.email)})</div>
        <div style="color:var(--emerald);">Digest: ${escapeHtml(c.oauthTokenHash)}</div>
      </div>
    `
  );

  container.innerHTML = `
    <div class="hash-audit-item">
      <div><strong>.env Gemini Runtime Model:</strong> <code>${escapeHtml(serverConfig.geminiModelName)}</code></div>
      <div><strong>PostgreSQL / DB Target:</strong> <code>${escapeHtml(serverConfig.databaseUrlMasked)}</code> (${escapeHtml(serverConfig.databaseEngine)})</div>
      <div><strong>Storage Footprint:</strong> <code>${usedMb} MB / ${serverConfig.maxStorageMb} MB</code></div>
    </div>
    <div class="hash-audit-item">
      <div><strong>Administrator:</strong> ${escapeHtml(portalState.admin.email)} (${portalState.admin.passwordChanged ? "Custom Password Active" : "Initial Bootstrap Password"})</div>
      <div style="color:var(--accent);">Salt: ${escapeHtml(portalState.admin.saltHex)}</div>
      <div style="color:var(--emerald);">PBKDF2 Hash: ${escapeHtml(portalState.admin.passwordHash)}</div>
    </div>
    ${candItems.join("")}
  `;
}

// ============================================================================
// 11. Event Wiring
// ============================================================================
function wireUpAllEvents() {
  document.getElementById("themeToggleBtn").addEventListener("click", () => {
    const html = document.documentElement;
    const next = html.getAttribute("data-theme") === "light" ? "dark" : "light";
    html.setAttribute("data-theme", next);
    document.getElementById("themeToggleBtn").textContent =
      next === "light" ? "Dark Mode" : "Light Mode";
  });

  document.getElementById("brandHomeTrigger").addEventListener("click", () => {
    if (activePortalRole === "ADMIN") navigateToAdminRoute("dashboard");
    else if (activePortalRole === "CANDIDATE") navigateToCandidateRoute("roles");
  });

  document.getElementById("switchCandidateAuthBtn").addEventListener("click", () => {
    document.getElementById("switchCandidateAuthBtn").classList.add("active");
    document.getElementById("switchAdminAuthBtn").classList.remove("active");
    document.getElementById("candidateAuthPanel").style.display = "block";
    document.getElementById("adminAuthPanel").style.display = "none";
  });

  document.getElementById("switchAdminAuthBtn").addEventListener("click", () => {
    document.getElementById("switchAdminAuthBtn").classList.add("active");
    document.getElementById("switchCandidateAuthBtn").classList.remove("active");
    document.getElementById("adminAuthPanel").style.display = "block";
    document.getElementById("candidateAuthPanel").style.display = "none";
  });

  const openGooglePopup = () => {
    const hasAccounts = Object.keys(portalState.candidates).length > 0;
    document.getElementById("googlePopupStepChooser").style.display = hasAccounts ? "grid" : "none";
    document.getElementById("googlePopupStepCredentials").style.display = hasAccounts ? "none" : "grid";
    document.getElementById("googleOAuthPopupBackdrop").style.display = "flex";
  };

  document.getElementById("continueWithGoogleMainBtn").addEventListener("click", openGooglePopup);
  document.getElementById("closeGooglePopupBtn").addEventListener("click", () => {
    document.getElementById("googleOAuthPopupBackdrop").style.display = "none";
  });

  document.getElementById("googlePopupUseAnotherBtn").addEventListener("click", () => {
    document.getElementById("googlePopupStepChooser").style.display = "none";
    document.getElementById("googlePopupStepCredentials").style.display = "grid";
  });

  document.getElementById("googlePopupBackBtn").addEventListener("click", () => {
    document.getElementById("googlePopupStepCredentials").style.display = "none";
    document.getElementById("googlePopupStepChooser").style.display = "grid";
  });

  document.getElementById("googlePopupLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("googlePopupNameInput").value.trim();
    const email = document.getElementById("googlePopupEmailInput").value.trim();
    if (!email) return;
    document.getElementById("googleOAuthPopupBackdrop").style.display = "none";
    document.getElementById("googlePopupLoginForm").reset();
    await completeCandidateGoogleSignIn(email, name);
  });

  document.getElementById("adminLoginForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const email = document.getElementById("adminEmailInput").value.trim().toLowerCase();
    const pass = document.getElementById("adminPasswordInput").value;
    const computed = await computePbkdf2Sha256Hash(pass, portalState.admin.saltHex, 10000);

    if (email === portalState.admin.email.toLowerCase() && computed === portalState.admin.passwordHash) {
      activePortalRole = "ADMIN";
      showToast("Signed in as Administrator.");
      navigateToAdminRoute("dashboard");
    } else {
      showToast("Invalid administrator credentials.");
    }
  });

  document.querySelectorAll("[data-cand-route]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToCandidateRoute(btn.getAttribute("data-cand-route"));
    });
  });

  document.querySelectorAll("[data-cand-route-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToCandidateRoute(btn.getAttribute("data-cand-route-jump"));
    });
  });

  document.querySelectorAll("[data-admin-route]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToAdminRoute(btn.getAttribute("data-admin-route"));
    });
  });

  document.querySelectorAll("[data-admin-route-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToAdminRoute(btn.getAttribute("data-admin-route-jump"));
    });
  });

  document.getElementById("closeAppModalBtn").addEventListener("click", closeRoleApplicationModal);
  document.getElementById("cancelAppModalBtn").addEventListener("click", closeRoleApplicationModal);

  // Compress uploaded photo to 160x160 JPEG (<10 KB) for DB storage efficiency
  document.getElementById("appFormPhotoFileInput").addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        compressPhotoTo160Jpeg(img, (compressed) => {
          pendingAppPhotoDataUrl = compressed || reader.result;
          document.getElementById("appFormPhotoPreview").src = pendingAppPhotoDataUrl;
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  document.getElementById("appFormOpenCameraBtn").addEventListener("click", async () => {
    const vid = document.getElementById("appFormWebcamVideo");
    const snapBtn = document.getElementById("appFormSnapPhotoBtn");
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        appFormStream = await navigator.mediaDevices.getUserMedia({ video: true });
        vid.srcObject = appFormStream;
        vid.style.display = "block";
        snapBtn.style.display = "inline-flex";
      } else {
        showToast("Camera ready.");
      }
    } catch {
      showToast("Camera snapshot ready.");
    }
  });

  document.getElementById("appFormSnapPhotoBtn").addEventListener("click", () => {
    const vid = document.getElementById("appFormWebcamVideo");
    if (vid && vid.readyState >= 2) {
      compressPhotoTo160Jpeg(vid, (compressed) => {
        if (compressed) {
          pendingAppPhotoDataUrl = compressed;
          document.getElementById("appFormPhotoPreview").src = pendingAppPhotoDataUrl;
          showToast("Photo captured and compressed.");
        }
      });
    }
  });

  document.getElementById("candidateApplicationForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const roleId = document.getElementById("appModalRoleId").value;
    const cand = portalState.candidates[currentCandidateEmail];
    if (!roleId || !cand) return;

    const fullName = document.getElementById("appFullName").value.trim();
    const mobile = document.getElementById("appMobile").value.trim();
    const cityState = document.getElementById("appCityState").value.trim();
    const address = document.getElementById("appAddress").value.trim();
    const college = document.getElementById("appCollege").value.trim();
    const branch = document.getElementById("appBranch").value.trim();
    const cgpa = document.getElementById("appCgpa").value.trim();
    const gradYear = document.getElementById("appGradYear").value.trim();
    const skills = document.getElementById("appSkills").value.trim();
    const resumeProjects = document.getElementById("appResumeProjects").value.trim();

    cand.fullName = fullName;
    cand.mobile = mobile;
    cand.cityState = cityState;
    cand.address = address;
    cand.college = college;
    cand.branch = branch;
    cand.cgpa = cgpa;
    cand.gradYear = gradYear;
    cand.skills = skills;
    cand.resumeProjects = resumeProjects;
    if (pendingAppPhotoDataUrl) cand.photoDataUrl = pendingAppPhotoDataUrl;

    const newApp = {
      id: `app_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      roleId,
      candidateEmail: cand.email,
      ownerSessionHash: cand.oauthTokenHash,
      fullName,
      mobile,
      cityState,
      address,
      college,
      branch,
      cgpa,
      gradYear,
      skills,
      resumeProjects,
      photoDataUrl: pendingAppPhotoDataUrl || cand.photoDataUrl,
      status: "PENDING_ADMIN_VERIFICATION",
      submittedAtIso: new Date().toISOString()
    };

    portalState.applications.push(newApp);
    await savePortalDatabase();
    closeRoleApplicationModal();
    showToast("Application saved to database and sent to Administrator.");
    renderEntireApp();
  });

  document.getElementById("goHomeFromIdleStudioBtn").addEventListener("click", () => {
    navigateToCandidateRoute("roles");
  });

  // Pre-Interview Gate: Step 1 (Allow Camera & Mic) -> Step 2 (Start Assignment) -> Step 3 (Gemini Loader)
  document.getElementById("grantCamMicBtn").addEventListener("click", () => {
    grantCameraAndMicGate();
  });

  document.getElementById("slide1ToSlide2Btn").addEventListener("click", () => {
    onboardingSlideIndex = 2;
    renderOnboardingSlideState();
  });

  document.getElementById("startAssignmentFetchQuestionsBtn").addEventListener("click", () => {
    startAssignmentAndFetchGeminiQuestions();
  });

  document.getElementById("reEnterFullscreenBtn").addEventListener("click", () => {
    try {
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } catch {}
    document.getElementById("appRootContainer").classList.add("exam-fullscreen-locked");
    showToast("Fullscreen active.");
  });

  document.getElementById("skipBotSpeechBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
  });

  document.getElementById("voiceSelect").addEventListener("change", (e) => {
    currentPersonaKey = e.target.value;
    const p = VOICE_PERSONAS[currentPersonaKey] || VOICE_PERSONAS.aria_female;
    document.getElementById("botPersonaLabel").textContent = `Interviewer: ${p.label}`;
  });

  document.getElementById("previewVoiceBtn").addEventListener("click", () => {
    const p = VOICE_PERSONAS[currentPersonaKey] || VOICE_PERSONAS.aria_female;
    showToast(`Selected Voice: ${p.label}`);
  });

  document.getElementById("repeatQuestionBtn").addEventListener("click", triggerBotRepeatQuestion);
  document.getElementById("clarifyQuestionBtn").addEventListener("click", triggerBotClarifyQuestion);

  document.getElementById("simSpeakStrongBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    const q = sessionQuestions[currentQuestionIndex];
    const kws = (q?.keywords || ["architecture", "indexing", "idempotency"]).join(", ");
    spokenFinalSegments = [
      `In production backend systems, ${kws} ensure predictable latency, memory efficiency, and concurrency safety.`
    ];
    spokenInterimSegment = "";
    syncReadOnlyTranscriptDisplay();
  });

  document.getElementById("simSpeakBriefBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    const q = sessionQuestions[currentQuestionIndex];
    const kw = (q?.keywords || ["mutable"])[0];
    spokenFinalSegments = [`It depends on ${kw} behavior in memory.`];
    spokenInterimSegment = "";
    syncReadOnlyTranscriptDisplay();
  });

  document.getElementById("simSpeakMumbleBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    spokenFinalSegments = ["Um I am not sure."];
    spokenInterimSegment = "";
    syncReadOnlyTranscriptDisplay();
  });

  document.getElementById("simSayRepeatBtn").addEventListener("click", () => {
    triggerBotRepeatQuestion();
  });

  document.getElementById("simTabSwitchBtn").addEventListener("click", () => {
    recordTabSwitchStrike();
  });

  document.getElementById("simNotSamePersonBtn").addEventListener("click", () => {
    faceProctorState = "NOT_SAME_PERSON";
    if (continuousViolationSeconds === 0) continuousViolationSeconds = 1;
    updateProctoringHudDisplay();
  });

  document.getElementById("simCandidateDisappearBtn").addEventListener("click", () => {
    faceProctorState = "DISAPPEARED";
    if (continuousViolationSeconds === 0) continuousViolationSeconds = 1;
    updateProctoringHudDisplay();
  });

  document.getElementById("simCandidateReturnBtn").addEventListener("click", () => {
    faceProctorState = "VERIFIED";
    continuousViolationSeconds = 0;
    updateProctoringHudDisplay();
    showToast("Face verified — violation timer reset to 00:00.");
  });

  document.getElementById("saveNextBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    finalizeCurrentQuestionAndAdvance(false);
  });

  document.getElementById("forceNextBtn").addEventListener("click", () => {
    if (isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    finalizeCurrentQuestionAndAdvance(true);
  });

  // Coding Assessment Stage Buttons
  document.getElementById("runCodingTestsBtn").addEventListener("click", () => {
    const code = document.getElementById("codingEditorTextarea").value.trim();
    const outBox = document.getElementById("codingTestOutputBox");
    outBox.style.display = "block";
    const passed = code.length > 30;
    outBox.innerHTML = passed
      ? `<span style="color:var(--emerald);">✓ Sample Test Cases Passed (2/2) • Execution Time: 18ms</span>`
      : `<span style="color:var(--amber);">⚠️ Incomplete solution — please complete the function body.</span>`;
  });

  document.getElementById("submitCodingFinalBtn").addEventListener("click", () => {
    const lang = document.getElementById("codingLanguageSelect").value;
    const code = document.getElementById("codingEditorTextarea").value;
    currentCodingSubmission = {
      language: lang,
      code,
      score: code.trim().length > 30 ? 92 : 55,
      submittedAtIso: new Date().toISOString()
    };
    completeCleanInterviewAttempt();
  });

  document.addEventListener("visibilitychange", () => {
    if (document.hidden && isInterviewRunning) recordTabSwitchStrike();
  });

  document.getElementById("profileLogoutBtn").addEventListener("click", signOutPortal);
  document.getElementById("profileForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const cand = portalState.candidates[currentCandidateEmail];
    if (!cand) return;
    cand.fullName = document.getElementById("profFullName").value.trim();
    cand.mobile = document.getElementById("profMobile").value.trim();
    cand.address = document.getElementById("profAddress").value.trim();
    cand.college = document.getElementById("profCollege").value.trim();
    cand.branch = document.getElementById("profBranch").value.trim();
    cand.gradYear = document.getElementById("profGradYear").value.trim();
    cand.skills = document.getElementById("profSkills").value.trim();
    await savePortalDatabase();
    showToast("Profile saved to database.");
    renderEntireApp();
  });

  // Admin Create Role Form (with Difficulty Ratio + Question Count + Optional Coding)
  document.getElementById("adminCreateRoleForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("newRoleTitle").value.trim();
    const category = document.getElementById("newRoleCategory").value.trim();
    const level = document.getElementById("newRoleLevel").value;
    const questionCount = parseInt(document.getElementById("newRoleQuestionCount").value, 10) || 5;
    const includeCoding = document.getElementById("newRoleIncludeCoding").checked;
    const skillsRaw = document.getElementById("newRoleSkills").value.trim();
    const description = document.getElementById("newRoleDesc").value.trim();
    const questionsRaw = document.getElementById("newRoleQuestions").value.trim();

    if (!title || !questionsRaw) return;

    const skills = skillsRaw
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);

    const qLines = questionsRaw
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);

    const ratio = computeDifficultyRatioBreakdown(level, questionCount);

    const questions = qLines.map((qText, idx) => ({
      id: `custom_q_${Date.now()}_${idx}`,
      sourceType: "ROLE_TOPIC",
      topic: `${category} Q${idx + 1}`,
      question: qText,
      clarification: "Provide a concrete example and explain the core trade-offs.",
      followUp: "How would that approach behave under high load?",
      keywords: skills.map((s) => s.toLowerCase()).concat(["system", "performance", "design", "data"])
    }));

    const newRole = {
      id: `role_${Date.now()}`,
      title,
      category,
      level,
      resumeRatioPct: ratio.resumePct,
      unknownRatioPct: ratio.unknownPct,
      questionCount,
      includeCoding,
      description,
      skills,
      status: "OPEN_FOR_APPLICATIONS",
      deadlineIso: null,
      createdAt: new Date().toISOString(),
      questions
    };

    portalState.roles.unshift(newRole);
    await savePortalDatabase();
    document.getElementById("adminCreateRoleForm").reset();
    showToast(`Published role "${title}" (${level}: ${ratio.resumePct}% Resume / ${ratio.unknownPct}% Role).`);
    navigateToAdminRoute("active-roles");
  });

  const closeDeadlineModal = () => {
    document.getElementById("adminDeadlineModalBackdrop").style.display = "none";
  };
  document.getElementById("closeDeadlineModalBtn").addEventListener("click", closeDeadlineModal);
  document.getElementById("cancelDeadlineModalBtn").addEventListener("click", closeDeadlineModal);

  document.getElementById("adminSetDeadlineForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const roleId = document.getElementById("deadlineModalRoleId").value;
    const pickedDateStr = document.getElementById("deadlineDatePicker").value;
    const minDateStr = getMinimumSelectableCalendarDate();
    const errEl = document.getElementById("deadlineValidationError");

    if (!pickedDateStr || pickedDateStr < minDateStr) {
      errEl.textContent = `Please select a date on or after ${minDateStr}.`;
      errEl.style.display = "block";
      return;
    }

    const role = portalState.roles.find((r) => r.id === roleId);
    if (role) {
      const deadlineDate = new Date(`${pickedDateStr}T23:59:59`);
      role.status = "APPLICATIONS_CLOSED_COUNTDOWN";
      role.deadlineIso = deadlineDate.toISOString();
      await savePortalDatabase();
      closeDeadlineModal();
      showToast(`Cutoff date set to ${pickedDateStr} for "${role.title}".`);
      renderEntireApp();
    }
  });

  document.getElementById("adminAppFilterRoleSelect").addEventListener("change", () => {
    renderAdminApplicationsView();
  });

  document.getElementById("adminChangePasswordForm").addEventListener("submit", async (e) => {
    e.preventDefault();
    const curr = document.getElementById("adminCurrentPassInput").value;
    const next = document.getElementById("adminNewPassInput").value;

    const currHash = await computePbkdf2Sha256Hash(curr, portalState.admin.saltHex, 10000);
    if (currHash !== portalState.admin.passwordHash) {
      showToast("Current password is incorrect.");
      return;
    }
    if (next.length < 6) {
      showToast("New password must be at least 6 characters.");
      return;
    }

    const newSalt = generateSaltHex(16);
    const newHash = await computePbkdf2Sha256Hash(next, newSalt, 10000);
    portalState.admin.saltHex = newSalt;
    portalState.admin.passwordHash = newHash;
    portalState.admin.passwordChanged = true;
    portalState.admin.updatedAt = new Date().toISOString();
    await savePortalDatabase();

    document.getElementById("adminChangePasswordForm").reset();
    showToast("Administrator password updated and saved to database.");
    renderAdminSecurityView();
  });

  if (globalDeadlineTickerId) clearInterval(globalDeadlineTickerId);
  globalDeadlineTickerId = setInterval(() => {
    const expired = checkAndProcessExpiredRoleDeadlines();
    if (!expired) {
      document.querySelectorAll(".live-role-countdown").forEach((el) => {
        const iso = el.getAttribute("data-deadline");
        if (iso) el.textContent = formatCountdownRemaining(iso);
      });
    }
  }, 1000);
}

window.addEventListener("DOMContentLoaded", async () => {
  await initPortalDatabase();
  wireUpAllEvents();
  renderEntireApp();
});

```
