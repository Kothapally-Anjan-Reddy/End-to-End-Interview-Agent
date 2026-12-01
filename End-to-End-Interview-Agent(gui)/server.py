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
from typing import Any, Dict
from urllib.parse import quote
from fastapi import FastAPI, HTTPException, Request
from fastapi.concurrency import run_in_threadpool
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, HTMLResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from models.schemas import (
    AnalyzeResumeRequest,
    AutomaticFinalizeInterviewRequest,
    AutomaticProcessApplicationRequest,
    AutoScheduleRequest,
    BatchDeadlineEmailRequest,
    BatchResultsEmailRequest,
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
    reset_portal_state_db,
    save_interview_video_db,
    save_state_to_db,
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


app = FastAPI(title="Institute AI Interview & Placement Portal (Modular v8)", lifespan=_portal_lifespan)
app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.middleware("http")
async def add_no_cache_headers_for_frontend(request: Request, call_next):
    response = await call_next(request)
    path = request.url.path or ""
    if (
        path == "/"
        or path.startswith("/js/")
        or path.startswith("/css/")
        or path.startswith("/partials/")
        or path.startswith("/frontend/")
        or path in ("/api/state", "/api/candidate/notifications", "/api/config")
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


@app.post("/api/admin/email-config")
async def route_update_email_config(req: UpdateGmailConfigRequest):
    _require_manual_mode()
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
async def route_parse_resume_file(req: ParseResumeRequest):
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
async def route_get_role_shortlist(role_id: str):
    _require_manual_mode()
    res = build_ranked_shortlist(role_id)
    if not res.get("ok"):
        raise HTTPException(status_code=404, detail=res.get("error", "Role not found"))
    return res


@app.post("/api/scheduling/auto-assign")
async def route_auto_schedule(req: AutoScheduleRequest):
    _require_manual_mode()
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
async def api_get_schedule_artifact(filename: str):
    safe_name = filename.replace("/", "").replace("\\", "")
    target = cfg.SCHEDULE_LOGS_DIR / safe_name
    if target.exists() and target.is_file():
        return FileResponse(target)
    raise HTTPException(status_code=404, detail="Schedule confirmation artifact not found")


@app.get("/api/identity/log/{log_id}")
async def api_get_identity_log(log_id: str):
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", log_id.strip())
    target = cfg.IDENTITY_LOGS_DIR / f"identity_log_{safe_id}.json"
    if not target.exists():
        return {"id": log_id, "exists": False, "file": target.name, "checks": []}
    return json.loads(target.read_text(encoding="utf-8"))


@app.get("/api/interview/trace/{trace_id}")
async def api_get_interview_trace(trace_id: str):
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", trace_id.strip())
    target = cfg.INTERVIEW_TRACES_DIR / f"reasoning_trace_{safe_id}.json"
    if not target.exists():
        return {"applicationId": trace_id, "exists": False, "file": target.name, "turns": []}
    return json.loads(target.read_text(encoding="utf-8"))


@app.get("/api/logs")
async def api_list_logs():
    return list_recent_api_logs(40)


@app.get("/api/email/logs")
async def api_list_email_logs():
    return list_email_logs(40)


@app.get("/api/candidate/notifications")
async def api_candidate_notifications(emails: str = ""):
    target_set = {
        e.strip().lower()
        for e in (emails or "").split(",")
        if e.strip() and "@" in e
    }
    all_logs = list_email_logs(120)
    matched = []
    for item in all_logs.get("recentEmails") or []:
        if item.get("eventType") == "EMAIL_VERIFICATION":
            continue
        rec = str(item.get("recipient") or "").strip().lower()
        if target_set and rec in target_set:
            matched.append(item)

    if not matched and target_set:
        state = load_state_from_db() or {}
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
async def api_preview_email_html(filename: str):
    safe_name = filename.replace("/", "").replace("\\", "")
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
async def route_email_notify(req: EmailNotificationRequest):
    res = await run_in_threadpool(send_email_sync, req.eventType, req.model_dump())
    return {"eventType": req.eventType, "recipient": req.candidateEmail, **res}


@app.post("/api/email/notify-deadline")
async def route_email_notify_deadline(req: BatchDeadlineEmailRequest):
    _require_manual_mode()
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
async def route_email_notify_results(req: BatchResultsEmailRequest):
    _require_manual_mode()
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
async def route_email_test(req: TestEmailRequest):
    _require_manual_mode()
    return await run_in_threadpool(send_test_email_sync, req.recipientEmail)


@app.get("/api/state")
async def api_get_state():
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
    return {"state": state, "databaseEngine": get_active_db_engine()}


@app.post("/api/state/sync")
async def api_sync_state(request: Request):
    body = await request.json()
    state = body.get("state")
    if not isinstance(state, dict):
        raise HTTPException(status_code=400, detail="Invalid state payload")
    save_state_to_db(state)
    metrics = compute_database_storage_metrics()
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
    raw_bytes = await request.body()
    if not raw_bytes or len(raw_bytes) < 64:
        raise HTTPException(status_code=400, detail="Empty interview video payload")
    state = load_state_from_db()
    if isinstance(state, dict):
        matched_app = next((a for a in (state.get("applications") or []) if a.get("id") == application_id), None)
        if matched_app:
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
        for a in state.get("applications") or []:
            if a.get("id") == application_id:
                a["videoRecording"] = meta
                a["videoPurged"] = False
                break
        save_state_to_db(state)
    metrics = compute_database_storage_metrics()
    return {"ok": True, "video": meta, "storageMetrics": metrics}


@app.get("/api/media/video/{video_id}")
async def route_stream_interview_video(video_id: str, request: Request):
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
async def route_list_interview_videos():
    _require_manual_mode()
    metrics = compute_database_storage_metrics()
    state = load_state_from_db() or {}
    apps_by_id = {a.get("id"): a for a in (state.get("applications") or []) if a.get("id")}
    roles_by_id = {r.get("id"): r for r in (state.get("roles") or []) if r.get("id")}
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
async def route_delete_interview_videos(req: DeleteVideosRequest):
    _require_manual_mode()
    deleted = await run_in_threadpool(
        delete_interview_videos_db,
        req.videoIds if not req.purgeAll else None,
        None,
        req.purgeAll,
    )
    state = load_state_from_db()
    if isinstance(state, dict):
        target_ids = set(req.videoIds or [])
        for a in state.get("applications") or []:
            vr = a.get("videoRecording")
            if isinstance(vr, dict) and (req.purgeAll or vr.get("videoId") in target_ids):
                a["videoRecording"] = None
                a["videoPurged"] = True
            for ans in a.get("answers") or []:
                if req.purgeAll and ans.get("audioDataUrl"):
                    ans["audioDataUrl"] = None
        save_state_to_db(state)
    metrics = compute_database_storage_metrics()
    return {"ok": True, "deletedCount": deleted, "state": state, "storageMetrics": metrics}


@app.delete("/api/roles/{role_id}")
async def route_delete_completed_role(role_id: str):
    _require_manual_mode()
    res = await run_in_threadpool(delete_completed_role_from_db, role_id)
    if not res.get("ok"):
        raise HTTPException(status_code=res.get("status_code", 400), detail=res.get("error", "Cannot delete role"))
    return res


@app.post("/api/candidate/delete-account")
async def route_delete_candidate_account(req: DeleteCandidateAccountRequest):
    res = await run_in_threadpool(delete_candidate_account_db, req.candidateEmail)
    if not res.get("ok"):
        raise HTTPException(status_code=400, detail=res.get("error", "Failed to delete candidate account"))
    return res


@app.post("/api/admin/reset-portal")
async def route_admin_reset_portal():
    _require_manual_mode()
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
async def route_automatic_process_application(req: AutomaticProcessApplicationRequest):
    if not cfg.is_automatic_mode():
        raise HTTPException(
            status_code=400,
            detail="Automatic screening endpoint is inactive in manual backend mode.",
        )

    state = await run_in_threadpool(load_state_from_db)
    if not isinstance(state, dict):
        raise HTTPException(status_code=404, detail="Portal database is not initialized.")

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
async def route_automatic_finalize_interview(req: AutomaticFinalizeInterviewRequest):
    if not cfg.is_automatic_mode():
        raise HTTPException(
            status_code=400,
            detail="Automatic interview finalization endpoint is inactive in manual backend mode.",
        )

    state = await run_in_threadpool(load_state_from_db)
    if not isinstance(state, dict):
        raise HTTPException(status_code=404, detail="Portal database is not initialized.")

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
async def route_verify_face(req: VerifyFaceRequest):
    return verify_live_camera_frame(req)


@app.post("/api/gemini/tts")
async def route_gemini_tts(req: GeminiTtsRequest):
    if not (req.text or "").strip():
        raise HTTPException(status_code=400, detail="Empty text")
    return generate_studio_tts(req)


@app.post("/api/gemini/transcribe-audio")
async def route_transcribe_audio(req: TranscribeAudioRequest):
    return transcribe_candidate_audio(req)


@app.post("/api/gemini/analyze-resume-match")
async def route_analyze_resume(req: AnalyzeResumeRequest):
    return analyze_resume_and_skills_match(req)


@app.post("/api/gemini/start-interview")
async def route_start_interview(req: StartInterviewRequest):
    return start_dynamic_interview(req)


@app.post("/api/gemini/next-turn")
async def route_next_turn(req: InterviewTurnRequest):
    return process_interview_turn_and_decide(req)


@app.post("/api/gemini/generate-questions")
async def route_generate_questions(req: GenerateQuestionsRequest):
    return generate_batch_questions(req)


@app.post("/api/gemini/evaluate-attempt")
async def route_evaluate_attempt(req: EvaluateAttemptRequest):
    return evaluate_full_attempt(req)


@app.get("/api/admin/reports/summary")
async def api_admin_reports_summary():
    _require_manual_mode()
    state = load_state_from_db() or {}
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
    js_url = json.dumps(redirect_url or "/")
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
  <title>Welcome, {safe_name} | {safe_brand}</title>
  <style>
    *{{box-sizing:border-box;margin:0;padding:0}}
    body{{background:#ffffff;color:#0f172a;font-family:-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,sans-serif;min-height:100vh;display:flex;align-items:center;justify-content:center;padding:24px}}
    .popup{{background:#ffffff;border:1px solid #e2e8f0;border-radius:24px;box-shadow:0 24px 70px rgba(15,23,42,0.11);max-width:480px;width:100%;padding:38px 32px;text-align:center;animation:popIn 0.35s cubic-bezier(0.22,1,0.36,1)}}
    @keyframes popIn{{from{{opacity:0;transform:translateY(14px) scale(0.97)}}to{{opacity:1;transform:translateY(0) scale(1)}}}}
    .check-circle{{width:64px;height:64px;border-radius:50%;margin:0 auto 18px;background:linear-gradient(135deg,#10b981,#059669);color:#ffffff;display:flex;align-items:center;justify-content:center;font-size:30px;font-weight:900;box-shadow:0 10px 24px rgba(16,185,129,0.28)}}
    .pill{{display:inline-block;background:#ecfdf5;color:#047857;border:1px solid #a7f3d0;padding:5px 14px;border-radius:999px;font-size:11.5px;font-weight:800;letter-spacing:0.04em;text-transform:uppercase;margin-bottom:12px}}
    h1{{font-size:25px;font-weight:800;letter-spacing:-0.02em;color:#0f172a;margin-bottom:8px}}
    .subhead{{font-size:15px;font-weight:700;color:#4f46e5;margin-bottom:12px}}
    p{{font-size:13.8px;line-height:1.65;color:#475569;margin-bottom:20px}}
    .redirect-box{{background:#f8fafc;border:1px solid #e2e8f0;border-radius:14px;padding:14px 16px;margin-bottom:18px}}
    .redirect-label{{font-size:13px;font-weight:700;color:#1e293b;margin-bottom:9px}}
    .bar-track{{height:6px;background:#e2e8f0;border-radius:999px;overflow:hidden}}
    .bar-fill{{height:100%;width:0%;background:linear-gradient(90deg,#4f46e5,#10b981);transition:width 0.9s linear}}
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
      <div class="redirect-label">Redirecting back to previous site in <span id="secNum">5</span>s...</div>
      <div class="bar-track"><div id="barFill" class="bar-fill"></div></div>
    </div>
    <a class="btn" href="{safe_url}">Continue Now &rarr;</a>
  </div>
  <script>
    (function() {{
      var targetUrl = {js_url};
      var left = 5;
      var numEl = document.getElementById("secNum");
      var fillEl = document.getElementById("barFill");
      if (fillEl) {{
        setTimeout(function() {{ fillEl.style.width = "100%"; }}, 40);
        fillEl.style.transition = "width 5s linear";
      }}
      var timer = setInterval(function() {{
        left -= 1;
        if (numEl && left >= 0) numEl.textContent = String(left);
        if (left <= 0) {{
          clearInterval(timer);
          window.location.replace(targetUrl);
        }}
      }}, 1000);
    }})();
  </script>
</body>
</html>"""


@app.post("/api/auth/send-verification")
async def route_send_email_verification(req: EmailVerificationRequest, request: Request):
    clean_email = (req.candidateEmail or "").strip().lower()
    if not clean_email or "@" not in clean_email:
        raise HTTPException(status_code=400, detail="Enter a valid candidate email address.")

    clean_name = (req.candidateName or "").strip() or clean_email.split("@")[0]
    with _auth_verify_lock:
        state = load_state_from_db() or {}
        cands = state.setdefault("candidates", {})
        existing = cands.get(clean_email) or {}
        if existing.get("emailVerified") is True:
            return {
                "ok": True,
                "email": clean_email,
                "emailVerified": True,
                "delivered": True,
                "status": "ALREADY_VERIFIED",
                "message": "Account email is already verified.",
            }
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
        save_state_to_db(state)

    base_origin = (req.portalBaseUrl or str(request.base_url)).strip().rstrip("/")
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
    state = load_state_from_db() or {}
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
    base_dest = (return_url or str(request.base_url)).strip() or cfg.PORTAL_PUBLIC_URL
    sep = "&" if "?" in base_dest else "?"

    with _auth_verify_lock:
        state = load_state_from_db() or {}
        cands = state.get("candidates") or {}
        cand = cands.get(clean_email)
        if not cand or not token:
            html_out = _render_white_welcome_verification_page(
                ok=False,
                candidate_name="Candidate",
                candidate_email=clean_email,
                brand_name=cfg.EMAIL_BRAND_NAME,
                redirect_url=base_dest,
                message="Invalid or expired verification link.",
            )
            return HTMLResponse(content=html_out, status_code=400)

        saved_tok = cand.get("verificationToken")
        used_tok = cand.get("verifiedTokenUsed")
        already_ok = cand.get("emailVerified") is True and used_tok == token
        if not already_ok and saved_tok != token:
            html_out = _render_white_welcome_verification_page(
                ok=False,
                candidate_name=cand.get("fullName") or "Candidate",
                candidate_email=clean_email,
                brand_name=cfg.EMAIL_BRAND_NAME,
                redirect_url=base_dest,
                message="Verification token did not match or a newer link was issued.",
            )
            return HTMLResponse(content=html_out, status_code=400)

        cand["emailVerified"] = True
        cand["verifiedAtIso"] = datetime.now().isoformat(timespec="seconds")
        cand["verifiedTokenUsed"] = token
        cand.pop("verificationToken", None)
        cands[clean_email] = cand
        save_state_to_db(state)

    if not already_ok:
        send_email_background(
            "WELCOME_REGISTRATION",
            {
                "candidateEmail": clean_email,
                "candidateName": cand.get("fullName") or clean_email.split("@")[0],
                "roleTitle": "Welcome Member",
            },
        )

    final_redirect = f"{base_dest}{sep}verified=1&verified_email={quote(clean_email)}"
    html_out = _render_white_welcome_verification_page(
        ok=True,
        candidate_name=cand.get("fullName") or clean_email.split("@")[0],
        candidate_email=clean_email,
        brand_name=cfg.EMAIL_BRAND_NAME,
        redirect_url=final_redirect,
    )
    return HTMLResponse(content=html_out)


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
    }
    if cfg.UVICORN_RELOAD:
        run_kwargs["reload_includes"] = ["*.py", "frontend/**/*.html", "frontend/**/*.js", "frontend/**/*.css", ".env"]
    uvicorn.run("server:app", **run_kwargs)
