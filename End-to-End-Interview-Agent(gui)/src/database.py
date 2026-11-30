"""
Database Persistence & Relational Sync Layer (`src/database.py`).
Connects to PostgreSQL automatically via DATABASE_URL (executing `schema.sql` and keeping
`admin_accounts`, `candidates`, `roles`, and `applications` synced cleanly) with SQLite fallback.
"""

import json
import sqlite3
import threading
import urllib.parse
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

from fastapi import HTTPException

import src.config as cfg
from src.config import BASE_DIR, DATABASE_URL, MAX_STORAGE_MB, MEDIA_RECORDINGS_DIR

pg_conn = None
sqlite_conn = None
active_db_engine = "sqlite_fallback"
_db_lock = threading.Lock()
STORE_KEY = "MAIN_STATE_V8"


def _clear_generated_logs() -> None:
    """Remove old generated email/identity/schedule/trace artifact files on fresh portal reset."""
    for folder in (
        cfg.EMAIL_LOGS_DIR,
        cfg.IDENTITY_LOGS_DIR,
        cfg.SCHEDULE_LOGS_DIR,
        cfg.INTERVIEW_TRACES_DIR,
    ):
        try:
            if folder.exists():
                for item in folder.iterdir():
                    if item.is_file():
                        item.unlink(missing_ok=True)
        except Exception as e:
            print(f"[DB] Log cleanup notice ({folder}): {e}")


def _safe_postgres_url(raw_url: str) -> str:
    """Safely encodes special characters (like '@') in the password portion of Postgres URL."""
    url = raw_url.split(" #")[0].strip()
    if "://" not in url or "@" not in url:
        return url
    scheme, rest = url.split("://", 1)
    userinfo, host_and_db = rest.rsplit("@", 1)
    if ":" in userinfo:
        user, pwd = userinfo.split(":", 1)
        pwd_encoded = urllib.parse.quote(urllib.parse.unquote(pwd), safe="")
        user_encoded = urllib.parse.quote(urllib.parse.unquote(user), safe="")
        return f"{scheme}://{user_encoded}:{pwd_encoded}@{host_and_db}"
    return url


def _sync_relational_tables_pg(cur, state_dict: Dict[str, Any]) -> None:
    """Synchronizes JSON portal state cleanly into the relational PostgreSQL tables from schema.sql."""
    try:
        admin = state_dict.get("admin") or {}
        if admin.get("email"):
            cur.execute(
                """
                INSERT INTO admin_accounts (email, salt_hex, password_hash, password_changed, updated_at)
                VALUES (%s, %s, %s, %s, NOW())
                ON CONFLICT (email) DO UPDATE SET
                    salt_hex = EXCLUDED.salt_hex,
                    password_hash = EXCLUDED.password_hash,
                    password_changed = EXCLUDED.password_changed,
                    updated_at = NOW();
                """,
                (
                    admin.get("email"),
                    admin.get("saltHex", ""),
                    admin.get("passwordHash", ""),
                    bool(admin.get("passwordChanged", False)),
                ),
            )

        candidates = state_dict.get("candidates") or {}
        for email, c in candidates.items():
            cur.execute(
                """
                INSERT INTO candidates (
                    email, full_name, avatar_color, initials, photo_data_url,
                    mobile, city_state, address, college, branch, cgpa, grad_year,
                    skills, resume_projects, oauth_token_hash, last_login_iso
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, NOW())
                ON CONFLICT (email) DO UPDATE SET
                    full_name = EXCLUDED.full_name,
                    photo_data_url = EXCLUDED.photo_data_url,
                    mobile = EXCLUDED.mobile,
                    city_state = EXCLUDED.city_state,
                    address = EXCLUDED.address,
                    college = EXCLUDED.college,
                    branch = EXCLUDED.branch,
                    cgpa = EXCLUDED.cgpa,
                    grad_year = EXCLUDED.grad_year,
                    skills = EXCLUDED.skills,
                    resume_projects = EXCLUDED.resume_projects,
                    last_login_iso = NOW();
                """,
                (
                    c.get("email") or email,
                    c.get("fullName") or "Candidate",
                    c.get("avatarColor") or "#2563eb",
                    (c.get("initials") or "CA")[:8],
                    c.get("photoDataUrl") or "",
                    c.get("mobile") or "",
                    c.get("cityState") or "",
                    c.get("address") or "",
                    c.get("college") or "",
                    c.get("branch") or "",
                    str(c.get("cgpa") or ""),
                    str(c.get("gradYear") or "2026")[:16],
                    c.get("skills") or "",
                    c.get("resumeProjects") or "",
                    c.get("oauthTokenHash") or "",
                ),
            )

        roles = state_dict.get("roles") or []
        role_ids = []
        for r in roles:
            rid = r.get("id")
            if not rid:
                continue
            role_ids.append(rid)
            cur.execute(
                """
                INSERT INTO roles (
                    id, title, category, level, resume_ratio_pct, unknown_ratio_pct,
                    question_count, include_coding, description, skills_json,
                    questions_json, coding_problem_json, status, deadline_iso,
                    completed_at_iso, created_at
                )
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s, %s, %s)
                ON CONFLICT (id) DO UPDATE SET
                    title = EXCLUDED.title,
                    category = EXCLUDED.category,
                    level = EXCLUDED.level,
                    resume_ratio_pct = EXCLUDED.resume_ratio_pct,
                    unknown_ratio_pct = EXCLUDED.unknown_ratio_pct,
                    question_count = EXCLUDED.question_count,
                    include_coding = EXCLUDED.include_coding,
                    description = EXCLUDED.description,
                    skills_json = EXCLUDED.skills_json,
                    questions_json = EXCLUDED.questions_json,
                    coding_problem_json = EXCLUDED.coding_problem_json,
                    status = EXCLUDED.status,
                    deadline_iso = EXCLUDED.deadline_iso,
                    completed_at_iso = EXCLUDED.completed_at_iso;
                """,
                (
                    rid,
                    r.get("title") or "Role",
                    r.get("category") or "Engineering",
                    r.get("level") or "Medium",
                    int(r.get("resumeRatioPct", 50)),
                    int(r.get("unknownRatioPct", 50)),
                    int(r.get("questionCount", 5)),
                    bool(r.get("includeCoding", False)),
                    r.get("description") or "",
                    json.dumps(r.get("skills") or []),
                    json.dumps(r.get("questions") or []),
                    json.dumps(r.get("codingProblem")) if r.get("codingProblem") else None,
                    r.get("status") or "OPEN_FOR_APPLICATIONS",
                    r.get("deadlineIso"),
                    r.get("completedAtIso"),
                    r.get("createdAt") or datetime.now().isoformat(),
                ),
            )

        apps = state_dict.get("applications") or []
        for a in apps:
            aid = a.get("id")
            rid = a.get("roleId")
            cemail = a.get("candidateEmail")
            if not (aid and rid and cemail):
                continue
            if rid not in role_ids:
                continue
            cur.execute(
                """
                INSERT INTO applications (
                    id, role_id, candidate_email, owner_email, owner_session_hash, full_name,
                    mobile, city_state, address, college, branch, cgpa, grad_year,
                    skills, resume_projects, photo_data_url, status, flagged,
                    violation_reason, total_score, selection_decision,
                    generated_questions_json, answers_json, coding_submission_json,
                    proctor_summary_json, submitted_at_iso, verified_at_iso, completed_at_iso
                )
                VALUES (
                    %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s,
                    %s, %s, %s, %s, %s, %s::jsonb, %s::jsonb, %s::jsonb, %s::jsonb, %s, %s, %s
                )
                ON CONFLICT (id) DO UPDATE SET
                    candidate_email = EXCLUDED.candidate_email,
                    owner_email = EXCLUDED.owner_email,
                    status = EXCLUDED.status,
                    flagged = EXCLUDED.flagged,
                    violation_reason = EXCLUDED.violation_reason,
                    total_score = EXCLUDED.total_score,
                    selection_decision = EXCLUDED.selection_decision,
                    generated_questions_json = EXCLUDED.generated_questions_json,
                    answers_json = EXCLUDED.answers_json,
                    coding_submission_json = EXCLUDED.coding_submission_json,
                    proctor_summary_json = EXCLUDED.proctor_summary_json,
                    verified_at_iso = EXCLUDED.verified_at_iso,
                    completed_at_iso = EXCLUDED.completed_at_iso;
                """,
                (
                    aid,
                    rid,
                    cemail,
                    a.get("ownerEmail") or cemail,
                    a.get("ownerSessionHash") or "",
                    a.get("fullName") or "Candidate",
                    a.get("mobile") or "",
                    a.get("cityState") or "",
                    a.get("address") or "",
                    a.get("college") or "",
                    a.get("branch") or "",
                    str(a.get("cgpa") or ""),
                    str(a.get("gradYear") or "2026")[:16],
                    a.get("skills") or "",
                    a.get("resumeProjects") or "",
                    a.get("photoDataUrl") or "",
                    a.get("status") or "PENDING_ADMIN_VERIFICATION",
                    bool(a.get("flagged", False)),
                    a.get("violationReason"),
                    int(a["totalScore"]) if a.get("totalScore") is not None else None,
                    a.get("selectionDecision"),
                    json.dumps(a.get("generatedQuestions") or []),
                    json.dumps(a.get("answers") or []),
                    json.dumps(a.get("codingSubmission")) if a.get("codingSubmission") else None,
                    json.dumps(a.get("proctorSummary")) if a.get("proctorSummary") else None,
                    a.get("submittedAtIso") or datetime.now().isoformat(),
                    a.get("verifiedAtIso"),
                    a.get("completedAtIso"),
                ),
            )

        # Clean up deleted candidates, applications & deleted roles in relational PG tables too
        cand_emails = list(candidates.keys())
        app_ids = [a.get("id") for a in apps if a.get("id")]
        if app_ids:
            cur.execute("DELETE FROM applications WHERE id <> ALL(%s);", (app_ids,))
        else:
            cur.execute("DELETE FROM applications;")
        if role_ids:
            cur.execute("DELETE FROM roles WHERE id <> ALL(%s);", (role_ids,))
        else:
            cur.execute("DELETE FROM roles;")
        if cand_emails:
            cur.execute("DELETE FROM candidates WHERE email <> ALL(%s);", (cand_emails,))
        else:
            cur.execute("DELETE FROM candidates;")
    except Exception as re:
        print(f"[DB] Relational table sync warning: {re}")


def init_database():
    global pg_conn, sqlite_conn, active_db_engine
    if DATABASE_URL.startswith("postgres"):
        try:
            import psycopg2
            safe_url = _safe_postgres_url(DATABASE_URL)
            pg_conn = psycopg2.connect(safe_url)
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
                cur.execute("ALTER TABLE applications ADD COLUMN IF NOT EXISTS proctor_summary_json JSONB;")
                cur.execute("ALTER TABLE applications ADD COLUMN IF NOT EXISTS owner_email VARCHAR(255) DEFAULT '';")
                cur.execute("ALTER TABLE applications DROP CONSTRAINT IF EXISTS applications_candidate_email_fkey;")
                cur.execute("ALTER TABLE applications DROP CONSTRAINT IF EXISTS applications_role_id_candidate_email_key;")
                cur.execute(
                    """
                    CREATE TABLE IF NOT EXISTS interview_videos (
                        video_id VARCHAR(128) PRIMARY KEY,
                        application_id VARCHAR(128) NOT NULL,
                        role_id VARCHAR(128) NOT NULL,
                        candidate_email VARCHAR(255) DEFAULT '',
                        mime_type VARCHAR(128) DEFAULT 'video/webm',
                        duration_sec INTEGER DEFAULT 0,
                        byte_size BIGINT NOT NULL DEFAULT 0,
                        video_bytes BYTEA,
                        created_at TIMESTAMPTZ DEFAULT NOW()
                    );
                    """
                )

                cur.execute("SELECT payload_json FROM portal_kv_store WHERE store_key = %s;", (STORE_KEY,))
                row_pg = cur.fetchone()
                if not row_pg:
                    # One-time fresh start wipe: remove legacy V7 demo roles, test attempts, videos, and logs
                    cur.execute("DELETE FROM interview_videos;")
                    cur.execute("DELETE FROM applications;")
                    cur.execute("DELETE FROM roles;")
                    cur.execute("DELETE FROM candidates;")
                    cur.execute("DELETE FROM admin_accounts;")
                    cur.execute("DELETE FROM portal_kv_store WHERE store_key <> %s;", (STORE_KEY,))
                    _clear_generated_logs()
                    print("[DB] Initialized fresh clean portal database (V8).")
                else:
                    existing_dict = row_pg[0] if isinstance(row_pg[0], dict) else json.loads(row_pg[0])
                    _sync_relational_tables_pg(cur, existing_dict)

            active_db_engine = "postgresql"
            masked = DATABASE_URL.rsplit("@", 1)[-1].split(" ")[0]
            print(f"[DB] Connected to PostgreSQL: {masked}")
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
    sqlite_conn.execute(
        """
        CREATE TABLE IF NOT EXISTS interview_videos (
            video_id TEXT PRIMARY KEY,
            application_id TEXT NOT NULL,
            role_id TEXT NOT NULL,
            candidate_email TEXT DEFAULT '',
            mime_type TEXT DEFAULT 'video/webm',
            duration_sec INTEGER DEFAULT 0,
            byte_size INTEGER NOT NULL DEFAULT 0,
            video_bytes BLOB,
            created_at TEXT DEFAULT CURRENT_TIMESTAMP
        );
        """
    )
    has_v8 = sqlite_conn.execute(
        "SELECT 1 FROM portal_kv_store WHERE store_key = ?;", (STORE_KEY,)
    ).fetchone()
    if not has_v8:
        sqlite_conn.execute("DELETE FROM interview_videos;")
        sqlite_conn.execute("DELETE FROM portal_kv_store WHERE store_key <> ?;", (STORE_KEY,))
        _clear_generated_logs()
        print("[DB] Initialized fresh clean SQLite portal database (V8).")
    sqlite_conn.commit()
    active_db_engine = "sqlite_local"
    print(f"[DB] Connected to local SQLite DB: {db_file}")


def load_state_from_db() -> Optional[Dict[str, Any]]:
    with _db_lock:
        try:
            if active_db_engine == "postgresql" and pg_conn:
                with pg_conn.cursor() as cur:
                    cur.execute("SELECT payload_json FROM portal_kv_store WHERE store_key = %s;", (STORE_KEY,))
                    row = cur.fetchone()
                    if row and row[0]:
                        return row[0] if isinstance(row[0], dict) else json.loads(row[0])
            elif sqlite_conn:
                cur = sqlite_conn.cursor()
                cur.execute("SELECT payload_json FROM portal_kv_store WHERE store_key = ?;", (STORE_KEY,))
                row = cur.fetchone()
                if row and row[0]:
                    return json.loads(row[0])
        except Exception as e:
            print("[DB] Read warning:", e)
    return None


def _get_media_footprint_bytes_and_meta() -> Tuple[int, List[Dict[str, Any]]]:
    """Return total stored video bytes in DB + video metadata list (without binary bytes)."""
    total_bytes = 0
    rows: List[Dict[str, Any]] = []
    try:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute(
                    """
                    SELECT video_id, application_id, role_id, candidate_email, mime_type, duration_sec, byte_size, created_at
                    FROM interview_videos
                    ORDER BY created_at DESC;
                    """
                )
                for r in cur.fetchall() or []:
                    bsize = int(r[6] or 0)
                    total_bytes += bsize
                    rows.append({
                        "videoId": r[0],
                        "applicationId": r[1],
                        "roleId": r[2],
                        "candidateEmail": r[3] or "",
                        "mimeType": r[4] or "video/webm",
                        "durationSec": int(r[5] or 0),
                        "byteSize": bsize,
                        "sizeMb": round(bsize / (1024 * 1024), 3),
                        "sizeKb": max(1, round(bsize / 1024)),
                        "createdAt": r[7].isoformat() if hasattr(r[7], "isoformat") else str(r[7] or ""),
                        "url": f"/api/media/video/{r[0]}",
                    })
        elif sqlite_conn:
            cur = sqlite_conn.cursor()
            cur.execute(
                """
                SELECT video_id, application_id, role_id, candidate_email, mime_type, duration_sec, byte_size, created_at
                FROM interview_videos
                ORDER BY created_at DESC;
                """
            )
            for r in cur.fetchall() or []:
                bsize = int(r[6] or 0)
                total_bytes += bsize
                rows.append({
                    "videoId": r[0],
                    "applicationId": r[1],
                    "roleId": r[2],
                    "candidateEmail": r[3] or "",
                    "mimeType": r[4] or "video/webm",
                    "durationSec": int(r[5] or 0),
                    "byteSize": bsize,
                    "sizeMb": round(bsize / (1024 * 1024), 3),
                    "sizeKb": max(1, round(bsize / 1024)),
                    "createdAt": str(r[7] or ""),
                    "url": f"/api/media/video/{r[0]}",
                })
    except Exception as e:
        print("[DB] Media metrics notice:", e)
    return total_bytes, rows


def compute_database_storage_metrics() -> Dict[str, Any]:
    """Compute true dynamic PostgreSQL/SQLite footprint: portal JSON state + binary interview videos."""
    with _db_lock:
        state_bytes = 0
        try:
            if active_db_engine == "postgresql" and pg_conn:
                with pg_conn.cursor() as cur:
                    cur.execute("SELECT COALESCE(octet_length(payload_json::text), 0) FROM portal_kv_store WHERE store_key = %s;", (STORE_KEY,))
                    r = cur.fetchone()
                    state_bytes = int(r[0] or 0) if r else 0
            elif sqlite_conn:
                cur = sqlite_conn.cursor()
                cur.execute("SELECT COALESCE(length(CAST(payload_json AS BLOB)), 0) FROM portal_kv_store WHERE store_key = ?;", (STORE_KEY,))
                r = cur.fetchone()
                state_bytes = int(r[0] or 0) if r else 0
        except Exception:
            pass

        media_bytes, video_rows = _get_media_footprint_bytes_and_meta()

    state_mb = round(state_bytes / (1024 * 1024), 3)
    media_mb = round(media_bytes / (1024 * 1024), 3)
    used_mb = round((state_bytes + media_bytes) / (1024 * 1024), 3)
    max_mb = int(cfg.MAX_STORAGE_MB or MAX_STORAGE_MB or 1024)
    remaining_mb = round(max(0.0, max_mb - used_mb), 3)
    used_pct = round(min(100.0, (used_mb / max(1, max_mb)) * 100.0), 2)
    return {
        "stateUsedMb": state_mb,
        "mediaUsedMb": media_mb,
        "storageUsedMb": used_mb,
        "maxStorageMb": max_mb,
        "storageRemainingMb": remaining_mb,
        "storageUsedPct": used_pct,
        "videoCount": len(video_rows),
        "videos": video_rows,
    }


def save_state_to_db(state_dict: Dict[str, Any]) -> float:
    raw_json = json.dumps(state_dict)
    state_bytes = len(raw_json.encode("utf-8"))
    with _db_lock:
        media_bytes, _ = _get_media_footprint_bytes_and_meta()
        total_mb = round((state_bytes + media_bytes) / (1024 * 1024), 3)
        max_mb = int(cfg.MAX_STORAGE_MB or MAX_STORAGE_MB or 1024)
        if total_mb > max_mb:
            raise HTTPException(
                status_code=413,
                detail=f"Storage limit exceeded ({total_mb} MB > {max_mb} MB cap).",
            )
        try:
            if active_db_engine == "postgresql" and pg_conn:
                with pg_conn.cursor() as cur:
                    cur.execute(
                        """
                        INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                        VALUES (%s, %s::jsonb, NOW())
                        ON CONFLICT (store_key) DO UPDATE
                        SET payload_json = EXCLUDED.payload_json, updated_at = NOW();
                        """,
                        (STORE_KEY, raw_json),
                    )
                    _sync_relational_tables_pg(cur, state_dict)
            elif sqlite_conn:
                sqlite_conn.execute(
                    """
                    INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                    VALUES (?, ?, CURRENT_TIMESTAMP)
                    ON CONFLICT(store_key) DO UPDATE SET
                        payload_json = excluded.payload_json,
                        updated_at = CURRENT_TIMESTAMP;
                    """,
                    (STORE_KEY, raw_json),
                )
                sqlite_conn.commit()
        except Exception as e:
            print("[DB] Save warning:", e)
    return total_mb


def save_interview_video_db(
    video_id: str,
    application_id: str,
    role_id: str,
    candidate_email: str,
    mime_type: str,
    duration_sec: int,
    raw_bytes: bytes,
) -> Dict[str, Any]:
    """Store unified candidate+bot video binary in PostgreSQL `interview_videos` (enforcing storage cap)."""
    byte_size = len(raw_bytes)
    with _db_lock:
        media_bytes, _ = _get_media_footprint_bytes_and_meta()
        max_mb = int(cfg.MAX_STORAGE_MB or MAX_STORAGE_MB or 1024)
        projected_mb = round((media_bytes + byte_size) / (1024 * 1024), 3)
        if projected_mb > max_mb:
            raise HTTPException(
                status_code=413,
                detail=f"Cannot store interview video ({round(byte_size / (1024*1024), 2)} MB): exceeds {max_mb} MB cap.",
            )
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute(
                    """
                    INSERT INTO interview_videos (video_id, application_id, role_id, candidate_email, mime_type, duration_sec, byte_size, video_bytes, created_at)
                    VALUES (%s, %s, %s, %s, %s, %s, %s, %s, NOW())
                    ON CONFLICT (video_id) DO UPDATE SET
                        role_id = COALESCE(NULLIF(EXCLUDED.role_id, ''), interview_videos.role_id),
                        candidate_email = COALESCE(NULLIF(EXCLUDED.candidate_email, ''), interview_videos.candidate_email),
                        mime_type = EXCLUDED.mime_type,
                        duration_sec = EXCLUDED.duration_sec,
                        byte_size = EXCLUDED.byte_size,
                        video_bytes = EXCLUDED.video_bytes;
                    """,
                    (video_id, application_id, role_id, candidate_email, mime_type, int(duration_sec), byte_size, raw_bytes),
                )
        elif sqlite_conn:
            sqlite_conn.execute(
                """
                INSERT INTO interview_videos (video_id, application_id, role_id, candidate_email, mime_type, duration_sec, byte_size, video_bytes, created_at)
                VALUES (?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
                ON CONFLICT(video_id) DO UPDATE SET
                    role_id = CASE WHEN excluded.role_id != '' THEN excluded.role_id ELSE interview_videos.role_id END,
                    candidate_email = CASE WHEN excluded.candidate_email != '' THEN excluded.candidate_email ELSE interview_videos.candidate_email END,
                    mime_type = excluded.mime_type,
                    duration_sec = excluded.duration_sec,
                    byte_size = excluded.byte_size,
                    video_bytes = excluded.video_bytes;
                """,
                (video_id, application_id, role_id, candidate_email, mime_type, int(duration_sec), byte_size, raw_bytes),
            )
            sqlite_conn.commit()
    return {
        "videoId": video_id,
        "applicationId": application_id,
        "roleId": role_id,
        "mimeType": mime_type,
        "durationSec": int(duration_sec),
        "byteSize": byte_size,
        "sizeMb": round(byte_size / (1024 * 1024), 3),
        "url": f"/api/media/video/{video_id}",
    }


def get_interview_video_db(video_id: str) -> Optional[Tuple[str, bytes]]:
    with _db_lock:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute("SELECT mime_type, video_bytes FROM interview_videos WHERE video_id = %s;", (video_id,))
                row = cur.fetchone()
                if row and row[1] is not None:
                    return (row[0] or "video/webm", bytes(row[1]))
        elif sqlite_conn:
            cur = sqlite_conn.cursor()
            cur.execute("SELECT mime_type, video_bytes FROM interview_videos WHERE video_id = ?;", (video_id,))
            row = cur.fetchone()
            if row and row[1] is not None:
                return (row[0] or "video/webm", bytes(row[1]))
    return None


def delete_interview_videos_db(
    video_ids: Optional[List[str]] = None,
    role_id: Optional[str] = None,
    purge_all: bool = False,
    application_ids: Optional[List[str]] = None,
) -> int:
    deleted = 0
    with _db_lock:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                if purge_all:
                    cur.execute("DELETE FROM interview_videos;")
                    deleted = cur.rowcount or 0
                elif role_id:
                    if application_ids:
                        cur.execute(
                            "DELETE FROM interview_videos WHERE role_id = %s OR application_id = ANY(%s);",
                            (role_id, application_ids),
                        )
                    else:
                        cur.execute("DELETE FROM interview_videos WHERE role_id = %s;", (role_id,))
                    deleted = cur.rowcount or 0
                elif video_ids:
                    cur.execute("DELETE FROM interview_videos WHERE video_id = ANY(%s);", (video_ids,))
                    deleted = cur.rowcount or 0
        elif sqlite_conn:
            cur = sqlite_conn.cursor()
            if purge_all:
                cur.execute("DELETE FROM interview_videos;")
                deleted = cur.rowcount or 0
            elif role_id:
                if application_ids:
                    placeholders = ",".join("?" for _ in application_ids)
                    cur.execute(
                        f"DELETE FROM interview_videos WHERE role_id = ? OR application_id IN ({placeholders});",
                        (role_id, *application_ids),
                    )
                else:
                    cur.execute("DELETE FROM interview_videos WHERE role_id = ?;", (role_id,))
                deleted = cur.rowcount or 0
            elif video_ids:
                placeholders = ",".join("?" for _ in video_ids)
                cur.execute(f"DELETE FROM interview_videos WHERE video_id IN ({placeholders});", tuple(video_ids))
                deleted = cur.rowcount or 0
            sqlite_conn.commit()
    return deleted


def delete_completed_role_from_db(role_id: str) -> Dict[str, Any]:
    """Delete a completed/results-released role cleanly from DB along with its applications and videos."""
    from datetime import datetime, timezone

    state = load_state_from_db() or {}
    roles = state.get("roles") or []
    target_role = next((r for r in roles if r.get("id") == role_id), None)
    if not target_role:
        return {"ok": False, "status_code": 404, "error": "Role not found in database."}
    if target_role.get("status") != "COMPLETED_RESULTS_RELEASED":
        return {
            "ok": False,
            "status_code": 400,
            "error": "Only completed roles whose deadline passed AND results have been released can be deleted.",
        }
    deadline_iso = target_role.get("deadlineIso")
    if isinstance(deadline_iso, str) and deadline_iso.strip():
        try:
            dl_dt = datetime.fromisoformat(deadline_iso.strip().replace("Z", "+00:00"))
            if dl_dt.tzinfo is None:
                dl_dt = dl_dt.replace(tzinfo=timezone.utc)
            if dl_dt > datetime.now(timezone.utc):
                return {
                    "ok": False,
                    "status_code": 400,
                    "error": "Role application/interview deadline has not passed yet.",
                }
        except ValueError:
            pass

    role_app_ids = [a.get("id") for a in (state.get("applications") or []) if a.get("roleId") == role_id and a.get("id")]
    del_vid_count = delete_interview_videos_db(role_id=role_id, application_ids=role_app_ids)
    apps_before = len(state.get("applications") or [])
    state["roles"] = [r for r in roles if r.get("id") != role_id]
    state["applications"] = [a for a in (state.get("applications") or []) if a.get("roleId") != role_id]
    del_apps_count = apps_before - len(state["applications"])

    save_state_to_db(state)
    metrics = compute_database_storage_metrics()
    return {
        "ok": True,
        "deletedRoleId": role_id,
        "deletedRoleTitle": target_role.get("title"),
        "deletedApplicationsCount": del_apps_count,
        "deletedVideosCount": del_vid_count,
        "state": state,
        "storageMetrics": metrics,
    }


def delete_candidate_account_db(candidate_email: str) -> Dict[str, Any]:
    """Permanently delete a candidate account, their applications, interview videos, logs and traces."""
    clean_email = (candidate_email or "").strip().lower()
    if not clean_email:
        return {"ok": False, "error": "Email is required"}
    with _db_lock:
        state = load_state_from_db() or {}
        candidates = state.get("candidates") or {}
        found = False
        target_keys = [k for k in candidates.keys() if k.lower() == clean_email]
        for k in target_keys:
            del candidates[k]
            found = True
        state["candidates"] = candidates

        apps = state.get("applications") or []
        target_apps = [
            a for a in apps
            if str(a.get("candidateEmail") or "").strip().lower() == clean_email
            or str(a.get("ownerEmail") or "").strip().lower() == clean_email
        ]
        target_app_ids = [a.get("id") for a in target_apps if a.get("id")]
        state["applications"] = [
            a for a in apps
            if str(a.get("candidateEmail") or "").strip().lower() != clean_email
            and str(a.get("ownerEmail") or "").strip().lower() != clean_email
        ]

        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                if target_app_ids:
                    cur.execute(
                        "DELETE FROM interview_videos WHERE candidate_email = %s OR application_id = ANY(%s);",
                        (clean_email, target_app_ids),
                    )
                    cur.execute(
                        "DELETE FROM applications WHERE candidate_email = %s OR owner_email = %s OR id = ANY(%s);",
                        (clean_email, clean_email, target_app_ids),
                    )
                else:
                    cur.execute("DELETE FROM interview_videos WHERE candidate_email = %s;", (clean_email,))
                    cur.execute(
                        "DELETE FROM applications WHERE candidate_email = %s OR owner_email = %s;",
                        (clean_email, clean_email),
                    )
                cur.execute("DELETE FROM candidates WHERE LOWER(email) = %s;", (clean_email,))
        elif sqlite_conn:
            sqlite_conn.execute("DELETE FROM interview_videos WHERE candidate_email = ?;", (clean_email,))
            if target_app_ids:
                qmarks = ",".join("?" for _ in target_app_ids)
                sqlite_conn.execute(
                    f"DELETE FROM interview_videos WHERE application_id IN ({qmarks});",
                    tuple(target_app_ids),
                )
            sqlite_conn.commit()

        for aid in target_app_ids:
            try:
                (cfg.IDENTITY_LOGS_DIR / f"identity_log_{aid}.json").unlink(missing_ok=True)
                (cfg.INTERVIEW_TRACES_DIR / f"reasoning_trace_{aid}.json").unlink(missing_ok=True)
            except Exception:
                pass

        save_state_to_db(state)
        metrics = compute_database_storage_metrics()
        return {
            "ok": True,
            "deletedEmail": clean_email,
            "deletedApplicationsCount": len(target_app_ids),
            "storageMetrics": metrics,
        }


def reset_portal_state_db() -> Dict[str, Any]:
    """Wipe all roles, candidates, applications, videos, and restore initial bootstrap admin credentials."""
    import hashlib
    salt = "a9f402c1e8b3719045d2c8f110293847"
    admin_hash = hashlib.pbkdf2_hmac("sha256", b"Admin@2026", salt.encode("utf-8"), 10000).hex()
    fresh_state = {
        "admin": {
            "email": "admin@institute.edu.in",
            "saltHex": salt,
            "passwordHash": admin_hash,
            "passwordChanged": False,
            "updatedAt": datetime.now().isoformat(),
        },
        "roles": [],
        "candidates": {},
        "applications": [],
    }

    with _db_lock:
        if active_db_engine == "postgresql" and pg_conn:
            with pg_conn.cursor() as cur:
                cur.execute("DELETE FROM interview_videos;")
                cur.execute("DELETE FROM applications;")
                cur.execute("DELETE FROM roles;")
                cur.execute("DELETE FROM candidates;")
                cur.execute("DELETE FROM admin_accounts;")
                cur.execute("DELETE FROM portal_kv_store;")
                cur.execute(
                    """
                    INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                    VALUES (%s, %s::jsonb, NOW());
                    """,
                    (STORE_KEY, json.dumps(fresh_state)),
                )
                cur.execute(
                    """
                    INSERT INTO admin_accounts (email, salt_hex, password_hash, password_changed, updated_at)
                    VALUES (%s, %s, %s, FALSE, NOW());
                    """,
                    ("admin@institute.edu.in", salt, admin_hash),
                )
        elif sqlite_conn:
            sqlite_conn.execute("DELETE FROM interview_videos;")
            sqlite_conn.execute("DELETE FROM portal_kv_store;")
            sqlite_conn.execute(
                """
                INSERT INTO portal_kv_store (store_key, payload_json, updated_at)
                VALUES (?, ?, CURRENT_TIMESTAMP);
                """,
                (STORE_KEY, json.dumps(fresh_state)),
            )
            sqlite_conn.commit()
    _clear_generated_logs()
    return {"ok": True, "state": fresh_state, "storageMetrics": compute_database_storage_metrics()}


def get_active_db_engine() -> str:
    return active_db_engine

