#!/usr/bin/env python3
"""
FastAPI Entrypoint for Institute AI Interview & Placement Portal (`server.py`).
Cleanly delegates business logic to `src/` modules and data schemas to `models/schemas.py`.
Runs Uvicorn with hot-reload on `.py`, `.html`, `static/**/*.css`, `static/**/*.js`, and `.env`.
"""

import base64
import html as html_lib
import io
import json
import re
import secrets
import threading
import zipfile
import xml.etree.ElementTree as ET
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any, Dict, Optional
from urllib.parse import quote, urlparse
import urllib.request
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.middleware.gzip import GZipMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from models.schemas import (
    AdminChangePasswordRequest,
    AdminLoginRequest,
    AnalyzeResumeRequest,
    AutomaticFinalizeInterviewRequest,
    AutomaticProcessApplicationRequest,
    AutoScheduleRequest,
    BatchDeadlineEmailRequest,
    BatchResultsEmailRequest,
    CandidateGoogleAuthRequest,
    CandidateLoginRequest,
    CandidateSignupRequest,
    DeleteCandidateAccountRequest,
    DeleteVideosRequest,
    EmailNotificationRequest,
    EmailVerificationRequest,
    EvaluateAttemptRequest,
    GeminiTtsRequest,
    GenerateQuestionsRequest,
    InterviewTurnRequest,
    ParseResumeRequest,
    StartInterviewRequest,
    TestEmailRequest,
    TranscribeAudioRequest,
    UpdateGmailConfigRequest,
    VerifyFaceRequest,
)
import src.config as cfg
from src.config import (
    ADMIN_EMAIL,
    BASE_DIR,
    DATABASE_URL,
    EFFICIENTDET_MODEL_PATH,
    GEMINI_API_KEY,
    GEMINI_API_KEYS,
    GEMINI_MODEL_NAME,
    GOOGLE_CLIENT_ID,
    MAX_INTERVIEW_DURATION_SECONDS,
    MAX_STORAGE_MB,
    PORT,
    STATIC_DIR,
    STORAGE_WARN_THRESHOLD_PCT,
    update_email_runtime_config,
    update_gmail_runtime_config,
)
from src.database import (
    build_clean_bootstrap_state,
    compute_database_storage_metrics,
    delete_candidate_account_db,
    delete_completed_role_from_db,
    delete_interview_videos_db,
    get_active_db_engine,
    get_interview_video_db,
    init_database,
    load_state_from_db,
    merge_scoped_state_db,
    mutate_state_atomic,
    reset_portal_state_db,
    save_interview_video_db,
    save_state_to_db,
)
from src.security import (
    clear_session_cookie,
    enforce_rate_limit,
    get_session_from_request,
    hash_password_pbkdf2,
    require_authenticated_session,
    sanitize_state_for_session,
    set_session_cookie,
    verify_admin_password,
    verify_candidate_password,
)
from src.email_service import (
    build_email_content,
    list_email_logs,
    send_email_background,
    send_email_sync,
    send_test_email_sync,
)
from src.gemini_client import (
    analyze_resume_and_skills_match,
    evaluate_full_attempt,
    generate_batch_questions,
    generate_studio_tts,
    process_interview_turn_and_decide,
    start_dynamic_interview,
    transcribe_candidate_audio,
)
from src.logger import list_recent_api_logs
from src.stage1_2_pipeline import (
    auto_schedule_shortlisted_candidates,
    build_ranked_shortlist,
    extract_structured_resume_fields,
)
from src.vision_proctor import get_mediapipe_detector, verify_live_camera_frame

@asynccontextmanager
async def _portal_lifespan(_app: FastAPI):
    threading.Thread(target=get_mediapipe_detector, daemon=True).start()
    yield


_CORS_ORIGINS = list(getattr(cfg, "CORS_ALLOWED_ORIGINS", []) or [])
if getattr(cfg, "PORTAL_PUBLIC_URL", ""):
    _pub = cfg.PORTAL_PUBLIC_URL.strip().rstrip("/")
    if _pub and _pub not in _CORS_ORIGINS:
        _CORS_ORIGINS.append(_pub)

app = FastAPI(title="Institute AI Interview & Placement Portal (Modular v8)", lifespan=_portal_lifespan)
app.add_middleware(GZipMiddleware, minimum_size=600)
app.add_middleware(
    CORSMiddleware,
    allow_origins=_CORS_ORIGINS,
    allow_origin_regex=r"^https?://(localhost|127\.0\.0\.1)(:\d+)?$",
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)


_CSP_POLICY = (
    "default-src 'self'; "
    "script-src 'self' https://accounts.google.com; "
    "style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com; "
    "font-src 'self' https://fonts.gstatic.com data:; "
    "img-src 'self' data: blob: https:; "
    "media-src 'self' blob: data:; "
    "connect-src 'self' https://accounts.google.com https://oauth2.googleapis.com; "
    "frame-src 'self' https://accounts.google.com; "
    "object-src 'none'; "
    "base-uri 'self'; "
    "frame-ancestors 'self'"
)


@app.middleware("http")
async def add_no_cache_headers_for_frontend(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path or ""
    response.headers.setdefault("X-Content-Type-Options", "nosniff")
    response.headers.setdefault("X-Frame-Options", "SAMEORIGIN")
    response.headers.setdefault("Referrer-Policy", "strict-origin-when-cross-origin")
    response.headers.setdefault(
        "Permissions-Policy",
        "camera=(self), microphone=(self), geolocation=(), payment=(), usb=()",
    )
    response.headers.setdefault("Content-Security-Policy", _CSP_POLICY)
    xf_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if xf_proto == "https" or request.url.scheme == "https":
        response.headers.setdefault("Strict-Transport-Security", "max-age=31536000; includeSubDomains")
    if (
        path == "/"
        or path.startswith("/js/")
        or path.startswith("/css/")
        or path.startswith("/partials/")
        or path.startswith("/frontend/")
        or path in ("/api/state", "/api/auth/session", "/api/candidate/notifications", "/api/config")
    ):
        response.headers["Cache-Control"] = "no-store, no-cache, must-revalidate, max-age=0"
        response.headers["Pragma"] = "no-cache"
        response.headers["Expires"] = "0"
    return response

# Mount modular frontend folders (/css/..., /js/..., /partials/...) from frontend/
(STATIC_DIR / "css").mkdir(parents=True, exist_ok=True)
(STATIC_DIR / "js").mkdir(parents=True, exist_ok=True)
(STATIC_DIR / "partials").mkdir(parents=True, exist_ok=True)
app.mount("/css", StaticFiles(directory=str(STATIC_DIR / "css")), name="css")
app.mount("/js", StaticFiles(directory=str(STATIC_DIR / "js")), name="js")
app.mount("/partials", StaticFiles(directory=str(STATIC_DIR / "partials")), name="partials")
app.mount("/frontend", StaticFiles(directory=str(STATIC_DIR)), name="frontend")


@app.get("/api/health")
async def api_health_check():
    return {
        "ok": True,
        "databaseEngine": get_active_db_engine(),
    }


@app.get("/api/config")
async def api_get_config():
    metrics = compute_database_storage_metrics()
    return {
        "geminiModelName": GEMINI_MODEL_NAME,
        "geminiKeyConfigured": bool(GEMINI_API_KEYS),
        "geminiKeyCount": len(GEMINI_API_KEYS),
        "databaseEngine": get_active_db_engine(),
        "databaseUrlMasked": DATABASE_URL.split("@")[-1].split(" ")[0] if "@" in DATABASE_URL else DATABASE_URL,
        "googleClientId": GOOGLE_CLIENT_ID,
        "adminBootstrapEmail": ADMIN_EMAIL,
        "storageUsedMb": metrics["storageUsedMb"],
        "mediaUsedMb": metrics["mediaUsedMb"],
        "stateUsedMb": metrics["stateUsedMb"],
        "storageRemainingMb": metrics["storageRemainingMb"],
        "videoCount": metrics["videoCount"],
        "maxStorageMb": metrics["maxStorageMb"],
        "storageWarnThresholdPct": STORAGE_WARN_THRESHOLD_PCT,
        "maxInterviewDurationSeconds": MAX_INTERVIEW_DURATION_SECONDS,
        "efficientdetLoaded": EFFICIENTDET_MODEL_PATH.exists(),
        "emailProvider": cfg.get_active_email_provider(),
        "emailConfigured": cfg.get_active_email_provider() != "outbox",
        "gmailConfigured": cfg.get_active_email_provider() != "outbox",
        "gmailSenderEmail": cfg.get_effective_sender_email() or None,
        "smtpHost": cfg.SMTP_HOST or ("smtp.gmail.com" if cfg.get_active_email_provider() == "gmail" else None),
        "smtpPort": cfg.SMTP_PORT,
        "smtpUsername": cfg.SMTP_USERNAME or None,
        "emailBrandName": cfg.EMAIL_BRAND_NAME,
        "portalMode": cfg.PORTAL_OPERATION_MODE,
        "isAutomaticMode": cfg.is_automatic_mode(),
        "autoResumeMinFit": cfg.AUTO_RESUME_MIN_FIT,
        "passScoreCutoff": cfg.PASS_SCORE_CUTOFF,
    }


def _require_manual_mode() -> None:
    if cfg.is_automatic_mode():
        raise HTTPException(
            status_code=403,
            detail="Administrator endpoints are disabled in public automatic deployment mode.",
        )


def _require_admin_access(request: Request) -> Dict[str, Any]:
    _require_manual_mode()
    return require_authenticated_session(request, required_role="ADMIN")


def _assert_app_owner_or_admin(session: Dict[str, Any], state: Dict[str, Any], application_id: str) -> Dict[str, Any]:
    apps = state.get("applications") or []
    app_obj = next((a for a in apps if isinstance(a, dict) and a.get("id") == application_id), None)
    if not app_obj:
        raise HTTPException(status_code=404, detail="Application not found.")
    if session["role"] == "ADMIN":
        return app_obj
    owner = str(app_obj.get("ownerEmail") or app_obj.get("candidateEmail") or "").strip().lower()
    if owner != session["email"]:
        raise HTTPException(status_code=403, detail="You are not authorized to access this assessment record.")
    return app_obj


def _sanitize_redirect_url(raw_url: str, fallback_base: str) -> str:
    candidate = (raw_url or "").strip()
    if not candidate:
        return (fallback_base or "/").strip() or "/"
    if candidate.startswith("/") and not candidate.startswith("//"):
        return candidate
    parsed = urlparse(candidate)
    if parsed.scheme not in ("http", "https"):
        return "/"
    host = (parsed.hostname or "").lower()
    pub_host = (urlparse(cfg.PORTAL_PUBLIC_URL).hostname or "").lower()
    base_host = (urlparse(fallback_base).hostname or "").lower()
    if host in ("localhost", "127.0.0.1", pub_host, base_host):
        return candidate
    return "/"


def _pick_avatar_color(email: str) -> str:
    palette = ("#4F46E5", "#0284C7", "#059669", "#7C3AED", "#DB2777", "#D97706")
    idx = sum(ord(ch) for ch in (email or "u")) % len(palette)
    return palette[idx]


def _make_initials(full_name: str, email: str) -> str:
    parts = [p for p in (full_name or "").strip().split() if p]
    if len(parts) >= 2:
        return f"{parts[0][0]}{parts[-1][0]}".upper()
    if parts:
        return parts[0][:2].upper()
    prefix = (email or "CA").split("@")[0].strip()
    return (prefix[:2] or "CA").upper()


def _verify_google_id_token_sync(credential: str) -> Optional[Dict[str, Any]]:
    if not (credential or "").strip():
        return None
    url = f"https://oauth2.googleapis.com/tokeninfo?id_token={quote(credential.strip())}"
    with urllib.request.urlopen(url, timeout=6) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if cfg.GOOGLE_CLIENT_ID and data.get("aud") != cfg.GOOGLE_CLIENT_ID:
        raise HTTPException(status_code=401, detail="Google token audience mismatch.")
    if str(data.get("email_verified", "")).lower() != "true":
        raise HTTPException(status_code=401, detail="Google account email is not verified.")
    return data


@app.post("/api/admin/email-config")
async def route_update_email_config(req: UpdateGmailConfigRequest, request: Request):
    _require_admin_access(request)
    sender = (req.senderEmail or "").strip()
    provider = (req.provider or "auto").strip().lower() or "auto"
    brevo_key = (req.brevoApiKey or "").strip()
    smtp_host = (req.smtpHost or "").strip()
    smtp_user = (req.smtpUsername or "").strip()
    smtp_pw = (req.smtpPassword or "").strip()
    gmail_pw = (req.appPassword or "").replace(" ", "").strip()

    if not sender or "@" not in sender:
        raise HTTPException(status_code=400, detail="Enter a valid fixed Sender Email address.")

    if provider == "brevo_api" or (provider == "auto" and brevo_key):
        if len(brevo_key) < 12:
            raise HTTPException(status_code=400, detail="Enter a valid Brevo API v3 key (xkeysib-...).")
        provider = "brevo_api"
    elif provider == "smtp" or (provider == "auto" and smtp_host):
        if not smtp_host or not smtp_user or len(smtp_pw) < 6:
            raise HTTPException(
                status_code=400,
                detail="Enter SMTP Host, SMTP Username, and SMTP Password/Key.",
            )
        provider = "smtp"
    else:
        if len(gmail_pw) < 8:
            raise HTTPException(
                status_code=400,
                detail="Enter a Brevo API key, SMTP Relay credentials, or a 16-character App Password.",
            )
        provider = "gmail"

    update_email_runtime_config(
        provider=provider,
        sender_email=sender,
        brand_name=req.brandName or "",
        brevo_api_key=brevo_key,
        smtp_host=smtp_host,
        smtp_port=req.smtpPort or 587,
        smtp_username=smtp_user,
        smtp_password=smtp_pw,
        gmail_app_password=gmail_pw,
    )
    test_res = None
    if req.testRecipient and "@" in req.testRecipient:
        test_res = await run_in_threadpool(send_test_email_sync, req.testRecipient.strip())
    active_provider = cfg.get_active_email_provider()
    return {
        "ok": True,
        "emailProvider": active_provider,
        "emailConfigured": active_provider != "outbox",
        "gmailConfigured": active_provider != "outbox",
        "gmailSenderEmail": cfg.get_effective_sender_email() or None,
        "smtpHost": cfg.SMTP_HOST or None,
        "smtpPort": cfg.SMTP_PORT,
        "smtpUsername": cfg.SMTP_USERNAME or None,
        "emailBrandName": cfg.EMAIL_BRAND_NAME,
        "testResult": test_res,
    }


@app.post("/api/resume/parse-file")
async def route_parse_resume_file(req: ParseResumeRequest, request: Request):
    enforce_rate_limit(request, "parse_resume", 25, 60)
    require_authenticated_session(request)
    raw_b64 = (req.fileDataBase64 or "").split(",", 1)[-1].strip()
    try:
        raw_bytes = base64.b64decode(raw_b64)
    except Exception:
        raise HTTPException(status_code=400, detail="Invalid base64 resume file payload")

    fname = (req.filename or "resume.txt").lower()
    extracted = ""
    try:
        if fname.endswith(".pdf"):
            from pypdf import PdfReader
            reader = PdfReader(io.BytesIO(raw_bytes))
            pages = [(page.extract_text() or "").strip() for page in reader.pages[:8]]
            extracted = "\n".join(p for p in pages if p)
        elif fname.endswith(".docx"):
            try:
                from docx import Document
                doc = Document(io.BytesIO(raw_bytes))
                parts = [p.text.strip() for p in doc.paragraphs if p.text.strip()]
                for tbl in doc.tables:
                    for row in tbl.rows:
                        cells = [c.text.strip() for c in row.cells if c.text.strip()]
                        if cells:
                            parts.append(" | ".join(cells))
                extracted = "\n".join(parts)
            except Exception:
                # Built-in OOXML zipfile fallback if python-docx fails
                with zipfile.ZipFile(io.BytesIO(raw_bytes)) as zf:
                    if "word/document.xml" in zf.namelist():
                        xml_root = ET.fromstring(zf.read("word/document.xml"))
                        ns = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
                        paras = []
                        for p in xml_root.iter(f"{ns}p"):
                            texts = [t.text for t in p.iter(f"{ns}t") if t.text]
                            if texts:
                                paras.append("".join(texts).strip())
                        extracted = "\n".join(x for x in paras if x)
        elif fname.endswith(".doc"):
            return {
                "ok": False,
                "resumeText": "",
                "error": "Legacy binary .doc format is not supported. Save as .docx, .pdf, or .txt.",
            }
        else:
            decoded = raw_bytes.decode("utf-8", errors="ignore").strip()
            if "[Content_Types].xml" in decoded or decoded.startswith("PK") or decoded.startswith("%PDF-"):
                return {
                    "ok": False,
                    "resumeText": "",
                    "error": "Unsupported binary document payload. Upload .pdf, .docx, or plain text.",
                }
            extracted = decoded
    except Exception as e:
        return {"ok": False, "resumeText": "", "error": str(e)}

    clean_text = "\n".join(line.strip() for line in extracted.splitlines() if line.strip())
    if "[Content_Types].xml" in clean_text or "word/document.xml" in clean_text:
        return {
            "ok": False,
            "resumeText": "",
            "error": "Could not extract clean text from Word archive.",
        }
    return {
        "ok": True,
        "filename": req.filename,
        "charCount": len(clean_text),
        "resumeText": clean_text[:6000],
        "structuredFields": extract_structured_resume_fields(clean_text),
    }


@app.get("/api/roles/{role_id}/shortlist")
async def route_get_role_shortlist(role_id: str, request: Request):
    _require_admin_access(request)
    res = await run_in_threadpool(build_ranked_shortlist, role_id)
    if not res.get("ok"):
        raise HTTPException(status_code=404, detail=res.get("error", "Role not found"))
    return res


@app.post("/api/scheduling/auto-assign")
async def route_auto_schedule(req: AutoScheduleRequest, request: Request):
    _require_admin_access(request)
    res = await run_in_threadpool(
        auto_schedule_shortlisted_candidates,
        req.roleId,
        req.dateStr,
        req.startTimeStr,
        req.endDateStr,
        req.endTimeStr,
        req.accessMode,
        req.slotMinutes,
        req.minMatchScore,
        req.maxSlots,
        req.maxPerDay,
    )
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "Scheduling error"))
    return res


@app.get("/api/scheduling/artifact/{filename}")
async def api_get_schedule_artifact(filename: str, request: Request):
    _require_admin_access(request)
    safe_name = filename.replace("/", "").replace("\\", "")
    target = cfg.SCHEDULE_LOGS_DIR / safe_name
    if target.exists() and target.is_file():
        return FileResponse(target)
    raise HTTPException(status_code=404, detail="Schedule confirmation artifact not found")


@app.get("/api/identity/log/{log_id}")
async def api_get_identity_log(log_id: str, request: Request):
    session = require_authenticated_session(request)
    state = await run_in_threadpool(load_state_from_db) or {}
    if session["role"] != "ADMIN":
        matched = next(
            (a for a in (state.get("applications") or []) if a.get("id") == log_id or f"gate_{a.get('id')}" == log_id),
            None,
        )
        if matched and str(matched.get("ownerEmail") or matched.get("candidateEmail") or "").strip().lower() != session["email"]:
            raise HTTPException(status_code=403, detail="Unauthorized identity log access.")
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", log_id.strip())
    target = cfg.IDENTITY_LOGS_DIR / f"identity_log_{safe_id}.json"
    if not target.exists():
        return {"id": log_id, "exists": False, "file": target.name, "checks": []}
    return json.loads(target.read_text(encoding="utf-8"))


@app.get("/api/interview/trace/{trace_id}")
async def api_get_interview_trace(trace_id: str, request: Request):
    session = require_authenticated_session(request)
    state = await run_in_threadpool(load_state_from_db) or {}
    if session["role"] != "ADMIN":
        matched = next((a for a in (state.get("applications") or []) if a.get("id") == trace_id), None)
        if matched and str(matched.get("ownerEmail") or matched.get("candidateEmail") or "").strip().lower() != session["email"]:
            raise HTTPException(status_code=403, detail="Unauthorized interview trace access.")
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", trace_id.strip())
    target = cfg.INTERVIEW_TRACES_DIR / f"reasoning_trace_{safe_id}.json"
    if not target.exists():
        return {"applicationId": trace_id, "exists": False, "file": target.name, "turns": []}
    return json.loads(target.read_text(encoding="utf-8"))


@app.get("/api/logs")
async def api_list_logs(request: Request):
    _require_admin_access(request)
    return await run_in_threadpool(list_recent_api_logs, 40)


@app.get("/api/email/logs")
async def api_list_email_logs(request: Request):
    _require_admin_access(request)
    return await run_in_threadpool(list_email_logs, 40)


@app.get("/api/candidate/notifications")
async def api_candidate_notifications(request: Request, emails: str = ""):
    session = get_session_from_request(request)
    if not session:
        return {"count": 0, "notifications": []}
    if session["role"] == "ADMIN":
        target_set = {
            e.strip().lower()
            for e in (emails or "").split(",")
            if e.strip() and "@" in e
        }
    else:
        target_set = {session["email"]}

    all_logs = await run_in_threadpool(list_email_logs, 120)
    matched = []
    for item in all_logs.get("recentEmails") or []:
        if item.get("eventType") == "EMAIL_VERIFICATION":
            continue
        rec = str(item.get("recipient") or "").strip().lower()
        if target_set and rec in target_set:
            matched.append(item)

    if not matched and target_set:
        state = await run_in_threadpool(load_state_from_db) or {}
        cands = state.get("candidates") or {}
        for em in target_set:
            c_obj = cands.get(em)
            if isinstance(c_obj, dict) and c_obj.get("emailVerified") is not False:
                subj, _, html_doc = build_email_content(
                    "WELCOME_REGISTRATION",
                    {
                        "candidateEmail": em,
                        "candidateName": c_obj.get("fullName") or em.split("@")[0],
                        "roleTitle": "Welcome Member",
                    },
                )
                matched.append({
                    "id": f"welcome_{em}",
                    "eventType": "WELCOME_REGISTRATION",
                    "recipient": em,
                    "subject": subj,
                    "status": "SYSTEM_WELCOME",
                    "timestamp": c_obj.get("verifiedAtIso") or c_obj.get("lastLoginIso") or datetime.now().isoformat(timespec="seconds"),
                    "htmlContent": html_doc,
                })
                break

    return {"count": len(matched), "notifications": matched[:30]}


@app.get("/api/email/preview/{filename}")
async def api_preview_email_html(filename: str, request: Request):
    session = require_authenticated_session(request)
    safe_name = filename.replace("/", "").replace("\\", "")
    if session["role"] != "ADMIN":
        all_logs = await run_in_threadpool(list_email_logs, 150)
        allowed = any(
            isinstance(item, dict)
            and (item.get("previewFile") == safe_name or item.get("filename") == safe_name)
            and str(item.get("recipient") or "").strip().lower() == session["email"]
            for item in (all_logs.get("recentEmails") or [])
        )
        if not allowed:
            raise HTTPException(status_code=403, detail="Unauthorized email preview access.")
    target = cfg.EMAIL_LOGS_DIR / safe_name
    if target.exists() and target.is_file():
        return FileResponse(target)
    raise HTTPException(status_code=404, detail="Email preview not found")


def _dispatch_email_batch(tasks: list) -> dict:
    if not tasks:
        return {"sentCount": 0, "outboxCount": 0, "failedCount": 0, "lastError": None}
    sent = 0
    outbox = 0
    failed = 0
    last_err = None
    with ThreadPoolExecutor(max_workers=4) as pool:
        results = list(pool.map(lambda item: send_email_sync(item[0], item[1]), tasks))
    for r in results:
        if r.get("delivered"):
            sent += 1
        elif r.get("status") == "SAVED_TO_OUTBOX":
            outbox += 1
        else:
            failed += 1
            last_err = r.get("error") or r.get("message")
    return {
        "ok": True,
        "sentCount": sent,
        "outboxCount": outbox,
        "failedCount": failed,
        "lastError": last_err,
    }


@app.post("/api/email/notify")
async def route_email_notify(req: EmailNotificationRequest, request: Request):
    enforce_rate_limit(request, "email_notify", 20, 60)
    session = require_authenticated_session(request)
    if session["role"] != "ADMIN":
        target_rec = str(req.candidateEmail or "").strip().lower()
        if target_rec != session["email"]:
            raise HTTPException(status_code=403, detail="Candidates may only dispatch notifications for their own account.")
    res = await run_in_threadpool(send_email_sync, req.eventType, req.model_dump())
    return {"eventType": req.eventType, "recipient": req.candidateEmail, **res}


@app.post("/api/email/notify-deadline")
async def route_email_notify_deadline(req: BatchDeadlineEmailRequest, request: Request):
    _require_admin_access(request)
    tasks = []
    for r in req.recipients:
        email = (r.get("email") or "").strip()
        if email and "@" in email:
            tasks.append((
                "INTERVIEW_DEADLINE_SET",
                {
                    "candidateEmail": email,
                    "candidateName": r.get("name") or "Candidate",
                    "roleTitle": req.roleTitle,
                    "deadlineDate": req.deadlineDate,
                },
            ))
    summary = await run_in_threadpool(_dispatch_email_batch, tasks)
    return {"queuedCount": len(tasks), "roleTitle": req.roleTitle, **summary}


@app.post("/api/email/notify-results")
async def route_email_notify_results(req: BatchResultsEmailRequest, request: Request):
    _require_admin_access(request)
    tasks = []
    for r in req.recipients:
        email = (r.get("email") or "").strip()
        if email and "@" in email:
            tasks.append((
                "RESULTS_RELEASED",
                {
                    "candidateEmail": email,
                    "candidateName": r.get("name") or "Candidate",
                    "roleTitle": req.roleTitle,
                    "difficultyLevel": req.difficultyLevel,
                    "totalScore": r.get("totalScore"),
                    "selectionDecision": r.get("selectionDecision"),
                    "summaryFeedback": r.get("summaryFeedback") or "",
                    "flagged": bool(r.get("flagged", False)),
                    "violationReason": r.get("violationReason") or "",
                },
            ))
    summary = await run_in_threadpool(_dispatch_email_batch, tasks)
    return {"queuedCount": len(tasks), "roleTitle": req.roleTitle, **summary}


@app.post("/api/email/test")
async def route_email_test(req: TestEmailRequest, request: Request):
    _require_admin_access(request)
    return await run_in_threadpool(send_test_email_sync, req.recipientEmail)


def _ensure_initial_state_sync() -> Dict[str, Any]:
    state = load_state_from_db()
    if not isinstance(state, dict) or not state.get("admin"):
        existing_cands = state.get("candidates") if isinstance(state, dict) else {}
        existing_apps = state.get("applications") if isinstance(state, dict) else []
        state = build_clean_bootstrap_state(seed_roles=cfg.is_automatic_mode())
        if isinstance(existing_cands, dict) and existing_cands:
            state["candidates"] = existing_cands
        if isinstance(existing_apps, list) and existing_apps:
            state["applications"] = existing_apps
        save_state_to_db(state)
    elif cfg.is_automatic_mode() and not state.get("roles"):
        state["roles"] = build_clean_bootstrap_state(seed_roles=True)["roles"]
        save_state_to_db(state)
    return state


@app.get("/api/auth/session")
async def route_auth_session(request: Request):
    session = get_session_from_request(request)
    full_state = await run_in_threadpool(_ensure_initial_state_sync)
    safe_state = sanitize_state_for_session(full_state, session)
    if not session:
        return {"authenticated": False, "role": None, "email": None, "state": safe_state}
    return {
        "authenticated": True,
        "role": session["role"],
        "email": session["email"],
        "state": safe_state,
    }


@app.post("/api/auth/signup")
async def route_auth_signup(req: CandidateSignupRequest, request: Request, response: Response):
    clean_email = (req.email or "").strip().lower()
    enforce_rate_limit(request, "auth_signup", 12, 60, clean_email)
    if not clean_email or "@" not in clean_email:
        raise HTTPException(status_code=400, detail="Enter a valid email address.")
    if not req.password or len(req.password) < 6:
        raise HTTPException(status_code=400, detail="Password must be at least 6 characters.")

    clean_name = (req.fullName or "").strip() or clean_email.split("@")[0]

    def _create_candidate(state: Dict[str, Any]):
        if not state.get("admin"):
            boot = build_clean_bootstrap_state(seed_roles=cfg.is_automatic_mode())
            state.setdefault("roles", boot["roles"])
            state.setdefault("admin", boot["admin"])
        cands = state.setdefault("candidates", {})
        if clean_email in cands and isinstance(cands[clean_email], dict) and cands[clean_email].get("oauthTokenHash"):
            raise HTTPException(status_code=409, detail="An account with this email already exists. Please sign in.")
        pw_hash = hash_password_pbkdf2(req.password)
        cand_obj = {
            "email": clean_email,
            "fullName": clean_name,
            "authProvider": "EMAIL",
            "oauthTokenHash": pw_hash,
            "avatarColor": _pick_avatar_color(clean_email),
            "initials": _make_initials(clean_name, clean_email),
            "avatarDataUrl": "",
            "photoDataUrl": "",
            "mobile": "",
            "cityState": "",
            "address": "",
            "college": "",
            "branch": "",
            "cgpa": "",
            "gradYear": "",
            "tenthInstitution": "",
            "tenthGrade": "",
            "twelfthInstitution": "",
            "twelfthGrade": "",
            "skills": "",
            "resumeProjects": "",
            "resumeFileName": "",
            "resumeFileDataUrl": "",
            "emailVerified": False,
            "tourCompleted": False,
            "lastLoginIso": datetime.now().isoformat(timespec="seconds"),
        }
        cands[clean_email] = cand_obj
        return cand_obj

    full_state, _ = await run_in_threadpool(mutate_state_atomic, _create_candidate)
    session = {"role": "CANDIDATE", "email": clean_email}
    set_session_cookie(request, response, "CANDIDATE", clean_email)
    safe_state = sanitize_state_for_session(full_state, session)
    return {
        "ok": True,
        "role": "CANDIDATE",
        "email": clean_email,
        "emailVerified": False,
        "candidate": safe_state["candidates"].get(clean_email),
        "state": safe_state,
    }


@app.post("/api/auth/login")
async def route_auth_login(req: CandidateLoginRequest, request: Request, response: Response):
    clean_email = (req.email or "").strip().lower()
    enforce_rate_limit(request, "auth_login", 15, 60, clean_email)
    if not clean_email or "@" not in clean_email or not req.password:
        raise HTTPException(status_code=400, detail="Valid email and password are required.")

    def _verify_and_login(state: Dict[str, Any]):
        cands = state.get("candidates") or {}
        cand = cands.get(clean_email)
        if not isinstance(cand, dict) or not cand.get("oauthTokenHash"):
            raise HTTPException(status_code=401, detail="Invalid email or password.")
        matched, needs_upgrade = verify_candidate_password(clean_email, req.password, str(cand.get("oauthTokenHash") or ""))
        if not matched:
            raise HTTPException(status_code=401, detail="Invalid email or password.")
        if needs_upgrade:
            cand["oauthTokenHash"] = hash_password_pbkdf2(req.password)
        cand["lastLoginIso"] = datetime.now().isoformat(timespec="seconds")
        cands[clean_email] = cand
        return cand

    full_state, cand = await run_in_threadpool(mutate_state_atomic, _verify_and_login)
    session = {"role": "CANDIDATE", "email": clean_email}
    set_session_cookie(request, response, "CANDIDATE", clean_email)
    safe_state = sanitize_state_for_session(full_state, session)
    return {
        "ok": True,
        "role": "CANDIDATE",
        "email": clean_email,
        "emailVerified": bool(cand.get("emailVerified")),
        "candidate": safe_state["candidates"].get(clean_email),
        "state": safe_state,
    }


@app.post("/api/auth/google")
async def route_auth_google(req: CandidateGoogleAuthRequest, request: Request, response: Response):
    enforce_rate_limit(request, "auth_google", 15, 60)
    clean_email = (req.email or "").strip().lower()
    clean_name = (req.fullName or "").strip()
    avatar_url = (req.avatarUrl or "").strip()

    token_info = None
    verified_by_google = False
    if req.credential and cfg.GOOGLE_CLIENT_ID:
        token_info = await run_in_threadpool(_verify_google_id_token_sync, req.credential)
        if token_info:
            verified_by_google = True
            clean_email = str(token_info.get("email") or "").strip().lower()
            clean_name = str(token_info.get("name") or clean_name).strip()
            avatar_url = str(token_info.get("picture") or avatar_url).strip()
    elif not clean_email or "@" not in clean_email:
        raise HTTPException(status_code=400, detail="Valid Google email is required.")

    if not clean_name:
        clean_name = clean_email.split("@")[0]

    def _upsert_google_candidate(state: Dict[str, Any]):
        if not state.get("admin"):
            boot = build_clean_bootstrap_state(seed_roles=cfg.is_automatic_mode())
            state.setdefault("roles", boot["roles"])
            state.setdefault("admin", boot["admin"])
        cands = state.setdefault("candidates", {})
        existing = cands.get(clean_email) if isinstance(cands.get(clean_email), dict) else {}
        is_verified = bool(verified_by_google or existing.get("emailVerified") is True)
        cand_obj = {
            "email": clean_email,
            "fullName": existing.get("fullName") or clean_name,
            "authProvider": "GOOGLE",
            "oauthTokenHash": existing.get("oauthTokenHash") or hash_password_pbkdf2(secrets.token_urlsafe(24)),
            "avatarColor": existing.get("avatarColor") or _pick_avatar_color(clean_email),
            "initials": existing.get("initials") or _make_initials(clean_name, clean_email),
            "avatarDataUrl": avatar_url or existing.get("avatarDataUrl") or "",
            "photoDataUrl": existing.get("photoDataUrl") or "",
            "mobile": existing.get("mobile") or "",
            "cityState": existing.get("cityState") or "",
            "address": existing.get("address") or "",
            "college": existing.get("college") or "",
            "branch": existing.get("branch") or "",
            "cgpa": existing.get("cgpa") or "",
            "gradYear": existing.get("gradYear") or "",
            "tenthInstitution": existing.get("tenthInstitution") or "",
            "tenthGrade": existing.get("tenthGrade") or "",
            "twelfthInstitution": existing.get("twelfthInstitution") or "",
            "twelfthGrade": existing.get("twelfthGrade") or "",
            "skills": existing.get("skills") or "",
            "resumeProjects": existing.get("resumeProjects") or "",
            "resumeFileName": existing.get("resumeFileName") or "",
            "resumeFileDataUrl": existing.get("resumeFileDataUrl") or "",
            "emailVerified": is_verified,
            "verifiedAtIso": existing.get("verifiedAtIso") or (datetime.now().isoformat(timespec="seconds") if is_verified else None),
            "tourCompleted": bool(existing.get("tourCompleted", False)),
            "lastLoginIso": datetime.now().isoformat(timespec="seconds"),
        }
        cands[clean_email] = cand_obj
        return cand_obj

    full_state, cand = await run_in_threadpool(mutate_state_atomic, _upsert_google_candidate)
    session = {"role": "CANDIDATE", "email": clean_email}
    set_session_cookie(request, response, "CANDIDATE", clean_email)
    safe_state = sanitize_state_for_session(full_state, session)
    return {
        "ok": True,
        "role": "CANDIDATE",
        "email": clean_email,
        "emailVerified": bool(cand.get("emailVerified")),
        "candidate": safe_state["candidates"].get(clean_email),
        "state": safe_state,
    }


@app.post("/api/auth/admin-login")
async def route_auth_admin_login(req: AdminLoginRequest, request: Request, response: Response):
    _require_manual_mode()
    clean_email = (req.email or "").strip().lower()
    enforce_rate_limit(request, "admin_login", 10, 60, clean_email)
    full_state = await run_in_threadpool(_ensure_initial_state_sync)
    admin_record = full_state.get("admin") or {}
    if not verify_admin_password(clean_email, req.password, admin_record):
        raise HTTPException(status_code=401, detail="Invalid administrator email or password.")

    session = {"role": "ADMIN", "email": clean_email}
    set_session_cookie(request, response, "ADMIN", clean_email)
    safe_state = sanitize_state_for_session(full_state, session)
    return {"ok": True, "role": "ADMIN", "email": clean_email, "state": safe_state}


@app.post("/api/auth/admin-change-password")
async def route_auth_admin_change_password(req: AdminChangePasswordRequest, request: Request):
    session = _require_admin_access(request)
    if not req.newPassword or len(req.newPassword) < 6:
        raise HTTPException(status_code=400, detail="New password must be at least 6 characters.")

    def _update_admin_pw(state: Dict[str, Any]):
        admin_record = state.setdefault("admin", {})
        if not verify_admin_password(session["email"], req.currentPassword, admin_record):
            raise HTTPException(status_code=401, detail="Current administrator password is incorrect.")
        admin_record["passwordHash"] = hash_password_pbkdf2(req.newPassword)
        admin_record["saltHex"] = ""
        admin_record["passwordChanged"] = True
        admin_record["updatedAt"] = datetime.now().isoformat(timespec="seconds")
        return True

    await run_in_threadpool(mutate_state_atomic, _update_admin_pw)
    return {"ok": True, "message": "Administrator password updated and persisted."}


@app.post("/api/auth/logout")
async def route_auth_logout(request: Request, response: Response):
    clear_session_cookie(request, response)
    full_state = await run_in_threadpool(_ensure_initial_state_sync)
    return {"ok": True, "state": sanitize_state_for_session(full_state, None)}


@app.get("/api/state")
async def api_get_state(request: Request):
    session = get_session_from_request(request)
    full_state = await run_in_threadpool(_ensure_initial_state_sync)
    return {
        "state": sanitize_state_for_session(full_state, session),
        "databaseEngine": get_active_db_engine(),
    }


@app.post("/api/state/sync")
async def api_sync_state(request: Request):
    session = require_authenticated_session(request)
    body = await request.json()
    state = body.get("state")
    if not isinstance(state, dict):
        raise HTTPException(status_code=400, detail="Invalid state payload")
    _, _ = await run_in_threadpool(merge_scoped_state_db, state, session["role"], session["email"])
    metrics = await run_in_threadpool(compute_database_storage_metrics)
    return {
        "ok": True,
        "storageUsedMb": metrics["storageUsedMb"],
        "storageRemainingMb": metrics["storageRemainingMb"],
        "maxStorageMb": metrics["maxStorageMb"],
        "videoCount": metrics["videoCount"],
    }


@app.post("/api/media/video/{application_id}")
async def route_upload_interview_video(
    application_id: str,
    request: Request,
    role_id: str = "",
    candidate_email: str = "",
    duration_sec: int = 0,
    mime_type: str = "video/webm",
):
    session = require_authenticated_session(request)
    enforce_rate_limit(request, "upload_video", 12, 60)
    raw_bytes = await request.body()
    if not raw_bytes or len(raw_bytes) < 64:
        raise HTTPException(status_code=400, detail="Empty interview video payload")
    state = await run_in_threadpool(load_state_from_db)
    if isinstance(state, dict):
        matched_app = _assert_app_owner_or_admin(session, state, application_id)
        role_id = role_id or str(matched_app.get("roleId") or "")
        candidate_email = candidate_email or str(matched_app.get("candidateEmail") or "")
    safe_aid = re.sub(r"[^a-zA-Z0-9_-]", "_", application_id.strip())
    video_id = f"vid_{safe_aid}"
    meta = await run_in_threadpool(
        save_interview_video_db,
        video_id,
        application_id,
        role_id,
        candidate_email,
        mime_type,
        duration_sec,
        raw_bytes,
    )
    if isinstance(state, dict):
        def _attach_video(s):
            for a in s.get("applications") or []:
                if a.get("id") == application_id:
                    a["videoRecording"] = meta
                    a["videoPurged"] = False
                    break
        await run_in_threadpool(mutate_state_atomic, _attach_video)
    metrics = await run_in_threadpool(compute_database_storage_metrics)
    return {"ok": True, "video": meta, "storageMetrics": metrics}


@app.get("/api/media/video/{video_id}")
async def route_stream_interview_video(video_id: str, request: Request):
    session = require_authenticated_session(request)
    if session["role"] != "ADMIN":
        state = await run_in_threadpool(load_state_from_db) or {}
        owns_video = any(
            isinstance(a, dict)
            and (
                (isinstance(a.get("videoRecording"), dict) and a["videoRecording"].get("videoId") == video_id)
                or f"vid_{re.sub(r'[^a-zA-Z0-9_-]', '_', str(a.get('id') or '').strip())}" == video_id
            )
            and str(a.get("ownerEmail") or a.get("candidateEmail") or "").strip().lower() == session["email"]
            for a in (state.get("applications") or [])
        )
        if not owns_video:
            raise HTTPException(status_code=403, detail="Unauthorized video recording access.")
    res = await run_in_threadpool(get_interview_video_db, video_id)
    if not res:
        raise HTTPException(status_code=404, detail="Interview video recording not found in database")
    mime_type, data = res
    total_len = len(data)
    range_hdr = request.headers.get("range")
    if range_hdr and range_hdr.startswith("bytes="):
        try:
            byte_range = range_hdr.replace("bytes=", "").split(",")[0].strip()
            parts = byte_range.split("-")
            start = int(parts[0]) if parts[0] else 0
            end = int(parts[1]) if len(parts) > 1 and parts[1] else total_len - 1
            start = max(0, min(start, total_len - 1))
            end = max(start, min(end, total_len - 1))
            chunk = data[start : end + 1]
            headers = {
                "Content-Range": f"bytes {start}-{end}/{total_len}",
                "Accept-Ranges": "bytes",
                "Content-Length": str(len(chunk)),
            }
            return Response(content=chunk, status_code=206, media_type=mime_type, headers=headers)
        except Exception:
            pass
    return Response(
        content=data,
        status_code=200,
        media_type=mime_type,
        headers={"Accept-Ranges": "bytes", "Content-Length": str(total_len)},
    )


@app.get("/api/media/videos")
async def route_list_interview_videos(request: Request):
    _require_admin_access(request)
    metrics = await run_in_threadpool(compute_database_storage_metrics)
    state = await run_in_threadpool(load_state_from_db) or {}
    apps_by_id = {a.get("id"): a for a in (state.get("applications") or []) if a.get("id")}
    roles_by_id = (state.get("roles") or {}) if isinstance(state.get("roles"), dict) else {}
    for v in metrics["videos"]:
        app_obj = apps_by_id.get(v["applicationId"]) or {}
        role_obj = roles_by_id.get(v["roleId"]) or {}
        v["candidateName"] = app_obj.get("fullName") or v["candidateEmail"] or "Candidate"
        v["roleTitle"] = role_obj.get("title") or v["roleId"]
        v["score"] = app_obj.get("totalScore")
        v["selectionDecision"] = app_obj.get("selectionDecision")
        v["flagged"] = bool(app_obj.get("flagged", False))
    return {"ok": True, **metrics}


@app.post("/api/media/videos/delete")
async def route_delete_interview_videos(req: DeleteVideosRequest, request: Request):
    _require_admin_access(request)
    deleted = await run_in_threadpool(
        delete_interview_videos_db,
        req.videoIds if not req.purgeAll else None,
        None,
        req.purgeAll,
    )
    target_ids = set(req.videoIds or [])

    def _clear_refs(s):
        for a in s.get("applications") or []:
            vr = a.get("videoRecording")
            if isinstance(vr, dict) and (req.purgeAll or vr.get("videoId") in target_ids):
                a["videoRecording"] = None
                a["videoPurged"] = True
            for ans in a.get("answers") or []:
                if req.purgeAll and ans.get("audioDataUrl"):
                    ans["audioDataUrl"] = None

    state, _ = await run_in_threadpool(mutate_state_atomic, _clear_refs)
    metrics = await run_in_threadpool(compute_database_storage_metrics)
    session = get_session_from_request(request)
    return {"ok": True, "deletedCount": deleted, "state": sanitize_state_for_session(state, session), "storageMetrics": metrics}


@app.delete("/api/roles/{role_id}")
async def route_delete_completed_role(role_id: str, request: Request):
    _require_admin_access(request)
    res = await run_in_threadpool(delete_completed_role_from_db, role_id)
    if not res.get("ok"):
        raise HTTPException(status_code=res.get("status_code", 400), detail=res.get("error", "Cannot delete role"))
    return res


@app.post("/api/candidate/delete-account")
async def route_delete_candidate_account(req: DeleteCandidateAccountRequest, request: Request, response: Response):
    session = require_authenticated_session(request)
    target_email = (req.candidateEmail or "").strip().lower()
    if session["role"] != "ADMIN" and target_email != session["email"]:
        raise HTTPException(status_code=403, detail="You may only delete your own candidate account.")
    res = await run_in_threadpool(delete_candidate_account_db, target_email)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "Failed to delete candidate account"))
    if session["role"] != "ADMIN" and target_email == session["email"]:
        clear_session_cookie(request, response)
    return res


@app.post("/api/admin/reset-portal")
async def route_admin_reset_portal(request: Request):
    _require_admin_access(request)
    return await run_in_threadpool(reset_portal_state_db)


def _find_app_and_role(state: Dict[str, Any], application_id: str) -> tuple[Dict[str, Any], Dict[str, Any]]:
    apps = state.get("applications") or []
    roles = state.get("roles") or []
    app_obj = next((a for a in apps if a.get("id") == application_id), None)
    if not isinstance(app_obj, dict):
        raise HTTPException(status_code=404, detail="Application not found.")
    role_obj = next((r for r in roles if r.get("id") == app_obj.get("roleId")), None) or {}
    return app_obj, role_obj


@app.post("/api/automatic/process-application")
async def route_automatic_process_application(req: AutomaticProcessApplicationRequest, request: Request):
    session = require_authenticated_session(request)
    enforce_rate_limit(request, "auto_process", 20, 60)
    if not cfg.is_automatic_mode():
        raise HTTPException(
            status_code=400,
            detail="Automatic screening endpoint is inactive in manual backend mode.",
        )

    state = await run_in_threadpool(load_state_from_db)
    if not isinstance(state, dict):
        raise HTTPException(status_code=404, detail="Portal database is not initialized.")

    _assert_app_owner_or_admin(session, state, req.applicationId)
    app_obj, role_obj = _find_app_and_role(state, req.applicationId)
    attempt_policy = str(role_obj.get("attemptPolicy") or "ONE_TIME").strip().upper()
    owner_key = str(app_obj.get("ownerEmail") or app_obj.get("candidateEmail") or "").strip().lower()

    if attempt_policy == "ONE_TIME" and owner_key:
        prior_exists = any(
            a.get("id") != app_obj.get("id")
            and a.get("roleId") == app_obj.get("roleId")
            and str(a.get("ownerEmail") or a.get("candidateEmail") or "").strip().lower() == owner_key
            for a in (state.get("applications") or [])
        )
        if prior_exists:
            state["applications"] = [
                a for a in (state.get("applications") or []) if a.get("id") != app_obj.get("id")
            ]
            await run_in_threadpool(save_state_to_db, state)
            raise HTTPException(
                status_code=400,
                detail="This One-Time assessment has already been attempted by your account.",
            )

    analysis = app_obj.get("resumeMatchAnalysis")
    if not isinstance(analysis, dict) or analysis.get("matchPercentage") is None:
        analysis_req = AnalyzeResumeRequest(
            roleTitle=str(role_obj.get("title") or "Technical Role"),
            roleCategory=str(role_obj.get("category") or "Engineering"),
            roleDescription=str(role_obj.get("description") or ""),
            roleSkills=list(role_obj.get("skills") or []),
            candidateSkills=str(app_obj.get("skills") or ""),
            candidateResume=str(app_obj.get("resumeProjects") or ""),
        )
        evaluated = await run_in_threadpool(analyze_resume_and_skills_match, analysis_req)
        analysis = evaluated.get("analysis") or {}
        app_obj["resumeMatchAnalysis"] = analysis

    raw_match = analysis.get("matchPercentage")
    if raw_match is None:
        raw_match = app_obj.get("resumeScore")
    match_pct = max(0, min(100, int(round(float(raw_match or 0)))))
    min_fit = int(cfg.AUTO_RESUME_MIN_FIT)
    approved = match_pct >= min_fit

    app_obj["resumeScore"] = match_pct
    app_obj["autoScreenedAt"] = datetime.now().isoformat(timespec="seconds")

    cand_email = str(app_obj.get("candidateEmail") or app_obj.get("ownerEmail") or "").strip()
    cand_name = str(app_obj.get("fullName") or "Candidate").strip()
    role_title = str(role_obj.get("title") or "Technical Role").strip()
    role_cat = str(role_obj.get("category") or "").strip()
    diff_level = str(role_obj.get("level") or "Medium").strip()

    if approved:
        existing_slot = app_obj.get("scheduledSlot")
        conf_id = (
            existing_slot.get("confirmationId")
            if isinstance(existing_slot, dict) and existing_slot.get("confirmationId")
            else f"AUTO-{secrets.token_hex(4).upper()}"
        )
        app_obj["scheduledSlot"] = {
            "confirmationId": conf_id,
            "accessMode": "FLEXIBLE",
            "startIso": None,
            "endIso": None,
            "slotMinutes": 30,
            "displayLabel": "Any Time (Auto-Approved)",
        }
        app_obj["status"] = "APPROVED_FOR_INTERVIEW"
        app_obj["autoApproved"] = True
        app_obj["flagged"] = False
        app_obj["violationReason"] = ""
        app_obj["verifiedAtIso"] = datetime.now().isoformat(timespec="seconds")
        event_type = "APPLICATION_APPROVED"
        email_payload = {
            "candidateEmail": cand_email,
            "candidateName": cand_name,
            "roleTitle": role_title,
            "roleCategory": role_cat,
            "difficultyLevel": diff_level,
            "scheduledSlotLabel": "Any Time (Auto-Approved)",
            "confirmationId": conf_id,
        }
    else:
        summary_gap = str(
            analysis.get("matchSummary")
            or f"Resume and skills alignment ({match_pct}%) fell below the {min_fit}% minimum screening cutoff."
        )
        app_obj["status"] = "STAGE1_REJECTED_AUTO"
        app_obj["autoApproved"] = False
        app_obj["selectionDecision"] = "Not Shortlisted (Below Cutoff)"
        app_obj["resultsReleasedAuto"] = True
        app_obj["aiSummaryFeedback"] = summary_gap
        event_type = "STAGE1_BELOW_CUTOFF"
        email_payload = {
            "candidateEmail": cand_email,
            "candidateName": cand_name,
            "roleTitle": role_title,
            "roleCategory": role_cat,
            "difficultyLevel": diff_level,
            "matchPercentage": match_pct,
            "minRequired": min_fit,
            "summaryFeedback": summary_gap,
        }

    await run_in_threadpool(save_state_to_db, state)
    email_res = (
        await run_in_threadpool(send_email_sync, event_type, email_payload)
        if cand_email and "@" in cand_email
        else {"ok": False, "status": "SKIPPED_NO_EMAIL"}
    )
    return {
        "ok": True,
        "approved": approved,
        "matchPercentage": match_pct,
        "minRequired": min_fit,
        "application": app_obj,
        "emailResult": email_res,
    }


@app.post("/api/automatic/finalize-interview")
async def route_automatic_finalize_interview(req: AutomaticFinalizeInterviewRequest, request: Request):
    session = require_authenticated_session(request)
    enforce_rate_limit(request, "auto_finalize", 20, 60)
    if not cfg.is_automatic_mode():
        raise HTTPException(
            status_code=400,
            detail="Automatic interview finalization endpoint is inactive in manual backend mode.",
        )

    state = await run_in_threadpool(load_state_from_db)
    if not isinstance(state, dict):
        raise HTTPException(status_code=404, detail="Portal database is not initialized.")

    _assert_app_owner_or_admin(session, state, req.applicationId)
    app_obj, role_obj = _find_app_and_role(state, req.applicationId)
    is_flagged = bool(app_obj.get("flagged", False))
    total_score = int(round(float(app_obj.get("totalScore") or 0)))
    pass_cutoff = int(cfg.PASS_SCORE_CUTOFF)

    if is_flagged:
        decision = "Flagged (Disqualified)"
        passed = False
    elif total_score >= pass_cutoff:
        decision = "Selected"
        passed = True
    else:
        decision = "Not Selected"
        passed = False

    app_obj["selectionDecision"] = decision
    app_obj["passedCutoff"] = passed
    app_obj["passCutoffUsed"] = pass_cutoff
    app_obj["resultsReleasedAuto"] = True
    app_obj["resultsReleasedAtIso"] = datetime.now().isoformat(timespec="seconds")

    await run_in_threadpool(save_state_to_db, state)

    cand_email = str(app_obj.get("candidateEmail") or app_obj.get("ownerEmail") or "").strip()
    email_res = (
        await run_in_threadpool(
            send_email_sync,
            "RESULTS_RELEASED",
            {
                "candidateEmail": cand_email,
                "candidateName": str(app_obj.get("fullName") or "Candidate").strip(),
                "roleTitle": str(role_obj.get("title") or "Technical Role").strip(),
                "roleCategory": str(role_obj.get("category") or "").strip(),
                "difficultyLevel": str(role_obj.get("level") or "Medium").strip(),
                "totalScore": total_score,
                "selectionDecision": decision,
                "summaryFeedback": str(app_obj.get("aiSummaryFeedback") or "").strip(),
                "flagged": is_flagged,
                "violationReason": str(app_obj.get("violationReason") or "").strip(),
            },
        )
        if cand_email and "@" in cand_email
        else {"ok": False, "status": "SKIPPED_NO_EMAIL"}
    )
    return {
        "ok": True,
        "passed": passed,
        "passCutoff": pass_cutoff,
        "totalScore": total_score,
        "selectionDecision": decision,
        "application": app_obj,
        "emailResult": email_res,
    }


@app.post("/api/vision/verify-face")
async def route_verify_face(req: VerifyFaceRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "vision_face", 60, 60)
    return await run_in_threadpool(verify_live_camera_frame, req)


@app.post("/api/gemini/tts")
async def route_gemini_tts(req: GeminiTtsRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_tts", 45, 60)
    if not (req.text or "").strip():
        raise HTTPException(status_code=400, detail="Empty text")
    return await run_in_threadpool(generate_studio_tts, req)


@app.post("/api/gemini/transcribe-audio")
async def route_transcribe_audio(req: TranscribeAudioRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_stt", 35, 60)
    return await run_in_threadpool(transcribe_candidate_audio, req)


@app.post("/api/gemini/analyze-resume-match")
async def route_analyze_resume(req: AnalyzeResumeRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_match", 25, 60)
    return await run_in_threadpool(analyze_resume_and_skills_match, req)


@app.post("/api/gemini/start-interview")
async def route_start_interview(req: StartInterviewRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_start", 20, 60)
    return await run_in_threadpool(start_dynamic_interview, req)


@app.post("/api/gemini/next-turn")
async def route_next_turn(req: InterviewTurnRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_turn", 45, 60)
    return await run_in_threadpool(process_interview_turn_and_decide, req)


@app.post("/api/gemini/generate-questions")
async def route_generate_questions(req: GenerateQuestionsRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_gen", 20, 60)
    return await run_in_threadpool(generate_batch_questions, req)


@app.post("/api/gemini/evaluate-attempt")
async def route_evaluate_attempt(req: EvaluateAttemptRequest, request: Request):
    require_authenticated_session(request)
    enforce_rate_limit(request, "gemini_eval", 20, 60)
    return await run_in_threadpool(evaluate_full_attempt, req)


@app.get("/api/admin/reports/summary")
async def api_admin_reports_summary(request: Request):
    _require_admin_access(request)
    state = await run_in_threadpool(load_state_from_db) or {}
    pass_cutoff = int(getattr(cfg, "PASS_SCORE_CUTOFF", 65) or 65)
    roles = state.get("roles", []) or []
    apps = state.get("applications", []) or []
    role_rows = []
    for role in roles:
        r_apps = [a for a in apps if a.get("roleId") == role.get("id")]
        completed_apps = [a for a in r_apps if a.get("status") in ("ATTEMPT_COMPLETED", "ATTEMPT_FLAGGED")]
        passed_apps = [
            a
            for a in completed_apps
            if not a.get("flagged")
            and (
                str(a.get("selectionDecision", "")).lower().startswith("selected")
                or str(a.get("selectionDecision", "")).lower().startswith("pass")
                or str(a.get("selectionDecision", "")).lower().startswith("shortlist")
                or (isinstance(a.get("totalScore"), (int, float)) and a.get("totalScore", 0) >= pass_cutoff)
            )
        ]
        role_rows.append(
            {
                "roleId": role.get("id"),
                "title": role.get("title"),
                "category": role.get("category"),
                "level": role.get("level"),
                "status": role.get("status"),
                "completedAtIso": role.get("completedAtIso"),
                "totalApplicants": len(r_apps),
                "interviewsCompleted": len(completed_apps),
                "passedCount": len(passed_apps),
                "flaggedCount": sum(1 for a in r_apps if a.get("flagged")),
            }
        )
    return {
        "ok": True,
        "totalRolesConducted": len(roles),
        "runningRolesCount": sum(1 for r in roles if r.get("status") != "COMPLETED_RESULTS_RELEASED"),
        "completedRolesCount": sum(1 for r in roles if r.get("status") == "COMPLETED_RESULTS_RELEASED"),
        "totalApplicants": len(apps),
        "roles": role_rows,
    }


_auth_verify_lock = threading.Lock()


def _render_white_welcome_verification_page(
    ok: bool,
    candidate_name: str,
    candidate_email: str,
    brand_name: str,
    redirect_url: str,
    message: str = "",
) -> str:
    safe_name = html_lib.escape(candidate_name or "Candidate")
    safe_email = html_lib.escape(candidate_email or "")
    safe_brand = html_lib.escape(brand_name or "Institute AI")
    safe_url = html_lib.escape(redirect_url or "/")
    safe_msg = html_lib.escape(message or "")

    if not ok:
        return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <title>Verification Issue | {safe_brand}</title>
  <style>
    *{{box-sizing:border-box;margin:0;padding:0}}
    body{{background:#ffffff;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}}
    .popup{{background:#ffffff;border:1px solid #e2e8f0;border-radius:20px;box-shadow:0 20px 55px rgba(15,23,42,0.10);max-width:460px;width:100%;padding:34px 30px;text-align:center}}
    .badge{{display:inline-flex;align-items:center;gap:6px;background:#fef2f2;color:#dc2626;padding:6px 14px;border-radius:999px;font-size:12px;font-weight:700;margin-bottom:16px}}
    h1{{font-size:22px;font-weight:800;margin-bottom:10px}}
    p{{font-size:14px;line-height:1.6;color:#475569;margin-bottom:20px}}
    .btn{{display:inline-block;background:#4f46e5;color:#ffffff;padding:11px 22px;border-radius:12px;text-decoration:none;font-weight:700;font-size:14px}}
  </style>
</head>
<body>
  <div class="popup" role="dialog" aria-modal="true">
    <div class="badge">Verification Link Invalid</div>
    <h1>Unable to Verify Email</h1>
    <p>{safe_msg or "This verification link is invalid or has expired. Return to the portal to request a fresh verification link."}</p>
    <a class="btn" href="{safe_url}">Return to {safe_brand}</a>
  </div>
</body>
</html>"""

    return f"""<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width,initial-scale=1" />
  <meta http-equiv="refresh" content="4;url={safe_url}" />
  <title>Welcome, {safe_name} | {safe_brand}</title>
  <style>
    *{{box-sizing:border-box;margin:0;padding:0}}
    body{{background:#ffffff;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}}
    .popup{{background:#ffffff;border:1px solid #e2e8f0;border-radius:24px;box-shadow:0 24px 70px rgba(15,23,42,0.11);max-width:480px;width:100%;padding:38px 32px;text-align:center;animation:popIn 0.35s cubic-bezier(0.22,1,0.36,1)}}
    @keyframes popIn{{from{{opacity:0;transform:translateY(14px) scale(0.97)}}to{{opacity:1;transform:translateY(0) scale(1)}}}}
    @keyframes fillBar{{from{{width:0%}}to{{width:100%}}}}
    .check-circle{{width:64px;height:64px;border-radius:50%;margin:0 auto 18px;background:linear-gradient(135deg,#10b981,#059669);color:#ffffff;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900;box-shadow:0 10px 24px rgba(16,185,129,0.28)}}
    .pill{{display:inline-block;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;padding:5px 14px;border-radius:999px;font-size:11.5px;font-weight:800;letter-spacing:0.04em;text-transform:uppercase;margin-bottom:12px}}
    h1{{font-size:25px;font-weight:800;letter-spacing:-0.02em;color:#0f172a;margin-bottom:8px}}
    .subhead{{font-size:15px;font-weight:700;color:#4f46e5;margin-bottom:12px}}
    p{{font-size:13.8px;line-height:1.65;color:#475569;margin-bottom:20px}}
    .redirect-box{{background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:14px 16px;margin-bottom:18px}}
    .redirect-label{{font-size:13px;font-weight:700;color:#1e293b;margin-bottom:9px}}
    .bar-track{{height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden}}
    .bar-fill{{height:100%;width:100%;background:linear-gradient(90deg,#4f46e5,#10b981);animation:fillBar 4s linear forwards}}
    .btn{{display:inline-block;background:#0f172a;color:#ffffff;padding:11px 22px;border-radius:12px;text-decoration:none;font-weight:700;font-size:13.5px}}
  </style>
</head>
<body>
  <div class="popup" role="dialog" aria-modal="true" aria-labelledby="welcomeHeading">
    <div class="check-circle">&#10003;</div>
    <div class="pill">Email Verified &amp; Account Activated</div>
    <h1 id="welcomeHeading">Welcome, {safe_name}!</h1>
    <div class="subhead">You are now our newest verified member at {safe_brand}</div>
    <p>
      Your email (<strong>{safe_email}</strong>) has passed verification cleanly. Your placement studio workspace, open roles, adaptive AI interviews, and official reports are now unlocked.
    </p>
    <div class="redirect-box">
      <div class="redirect-label">Returning automatically to the portal in a few seconds...</div>
      <div class="bar-track"><div class="bar-fill"></div></div>
    </div>
    <a class="btn" href="{safe_url}">Continue Now &rarr;</a>
  </div>
</body>
</html>"""


@app.post("/api/auth/send-verification")
async def route_send_email_verification(req: EmailVerificationRequest, request: Request):
    clean_email = (req.candidateEmail or "").strip().lower()
    enforce_rate_limit(request, "send_verification", 6, 300, clean_email)
    if not clean_email or "@" not in clean_email:
        raise HTTPException(status_code=400, detail="Enter a valid candidate email address.")

    clean_name = (req.candidateName or "").strip() or clean_email.split("@")[0]

    def _issue_verification_token(state: Dict[str, Any]):
        cands = state.setdefault("candidates", {})
        existing = cands.get(clean_email) or {}
        if existing.get("emailVerified") is True:
            return {"already_verified": True, "token": ""}
        token = existing.get("verificationToken") or secrets.token_urlsafe(32)
        if not existing:
            cands[clean_email] = {
                "fullName": clean_name,
                "email": clean_email,
                "emailVerified": False,
                "verificationToken": token,
                "verificationSentAtIso": datetime.now().isoformat(timespec="seconds"),
            }
        else:
            existing["fullName"] = existing.get("fullName") or clean_name
            existing["emailVerified"] = False
            existing["verificationToken"] = token
            existing["verificationSentAtIso"] = datetime.now().isoformat(timespec="seconds")
            cands[clean_email] = existing
        return {"already_verified": False, "token": token}

    _, token_info = await run_in_threadpool(mutate_state_atomic, _issue_verification_token)
    if token_info["already_verified"]:
        return {
            "ok": True,
            "email": clean_email,
            "emailVerified": True,
            "delivered": True,
            "status": "ALREADY_VERIFIED",
            "message": "Account email is already verified.",
        }
    token = token_info["token"]

    base_origin = _sanitize_redirect_url(req.portalBaseUrl or "", str(request.base_url)).strip().rstrip("/")
    if not base_origin.startswith("http"):
        base_origin = str(request.base_url).strip().rstrip("/")
    verify_url = (
        f"{base_origin}/verify-email?token={quote(token)}"
        f"&email={quote(clean_email)}"
        f"&return_url={quote(base_origin + '/')}"
    )

    res = await run_in_threadpool(
        send_email_sync,
        "EMAIL_VERIFICATION",
        {
            "candidateEmail": clean_email,
            "candidateName": clean_name,
            "roleTitle": "Email Verification",
            "verificationUrl": verify_url,
        },
    )
    return {
        "ok": True,
        "email": clean_email,
        "emailVerified": False,
        "verificationUrl": verify_url if res.get("status") == "SAVED_TO_OUTBOX" else None,
        **res,
    }


@app.get("/api/auth/verification-status")
async def route_check_email_verification_status(email: str):
    clean_email = (email or "").strip().lower()
    state = await run_in_threadpool(load_state_from_db) or {}
    cand = (state.get("candidates") or {}).get(clean_email)
    if not cand:
        return {"ok": True, "email": clean_email, "exists": False, "emailVerified": False}
    is_ver = cand.get("emailVerified")
    return {
        "ok": True,
        "email": clean_email,
        "exists": True,
        "emailVerified": True if is_ver is None else bool(is_ver),
    }


@app.get("/verify-email", response_class=HTMLResponse)
async def route_verify_email_page(
    request: Request,
    token: str = "",
    email: str = "",
    return_url: str = "",
):
    clean_email = (email or "").strip().lower()
    base_dest = _sanitize_redirect_url(return_url or "", str(request.base_url)).strip() or "/"
    sep = "&" if "?" in base_dest else "?"

    def _confirm_verification(state: Dict[str, Any]):
        cands = state.get("candidates") or {}
        cand = cands.get(clean_email)
        if not cand or not token:
            return {"status": "missing"}
        saved_tok = cand.get("verificationToken")
        used_tok = cand.get("verifiedTokenUsed")
        already_ok = cand.get("emailVerified") is True and used_tok == token
        if not already_ok and saved_tok != token:
            return {"status": "mismatch", "name": cand.get("fullName") or "Candidate"}
        cand["emailVerified"] = True
        cand["verifiedAtIso"] = datetime.now().isoformat(timespec="seconds")
        cand["verifiedTokenUsed"] = token
        cand.pop("verificationToken", None)
        cands[clean_email] = cand
        return {
            "status": "ok",
            "already_ok": already_ok,
            "name": cand.get("fullName") or clean_email.split("@")[0],
        }

    _, vres = await run_in_threadpool(mutate_state_atomic, _confirm_verification)
    if vres["status"] == "missing":
        html_out = _render_white_welcome_verification_page(
            ok=False,
            candidate_name="Candidate",
            candidate_email=clean_email,
            brand_name=cfg.EMAIL_BRAND_NAME,
            redirect_url=base_dest,
            message="Invalid or expired verification link.",
        )
        return HTMLResponse(content=html_out, status_code=400)
    if vres["status"] == "mismatch":
        html_out = _render_white_welcome_verification_page(
            ok=False,
            candidate_name=vres["name"],
            candidate_email=clean_email,
            brand_name=cfg.EMAIL_BRAND_NAME,
            redirect_url=base_dest,
            message="Verification token did not match or a newer link was issued.",
        )
        return HTMLResponse(content=html_out, status_code=400)

    if not vres["already_ok"]:
        send_email_background(
            "WELCOME_REGISTRATION",
            {
                "candidateEmail": clean_email,
                "candidateName": vres["name"],
                "roleTitle": "Welcome Member",
            },
        )

    final_redirect = f"{base_dest}{sep}verified=1&verified_email={quote(clean_email)}"
    html_out = _render_white_welcome_verification_page(
        ok=True,
        candidate_name=vres["name"],
        candidate_email=clean_email,
        brand_name=cfg.EMAIL_BRAND_NAME,
        redirect_url=final_redirect,
    )
    resp = HTMLResponse(content=html_out)
    set_session_cookie(request, resp, "CANDIDATE", clean_email)
    return resp


@app.get("/")
async def serve_index():
    return FileResponse(STATIC_DIR / "index.html")


@app.get("/{filename:path}")
async def serve_static_fallback(filename: str):
    if str(filename).startswith("api/"):
        return JSONResponse({"detail": "API endpoint not found"}, status_code=404)
    target = (STATIC_DIR / filename).resolve()
    try:
        if target.is_relative_to(STATIC_DIR.resolve()) and target.exists() and target.is_file():
            return FileResponse(target)
    except Exception:
        pass
    return FileResponse(STATIC_DIR / "index.html")


init_database()

if __name__ == "__main__":
    import uvicorn
    run_kwargs = {
        "host": "0.0.0.0",
        "port": PORT,
        "reload": cfg.UVICORN_RELOAD,
        "timeout_graceful_shutdown": 1,
        "proxy_headers": True,
        "forwarded_allow_ips": "*",
    }
    if cfg.UVICORN_RELOAD:
        run_kwargs["reload_includes"] = ["*.py", "frontend/**/*.html", "frontend/**/*.js", "frontend/**/*.css", ".env"]
    uvicorn.run("server:app", **run_kwargs)
