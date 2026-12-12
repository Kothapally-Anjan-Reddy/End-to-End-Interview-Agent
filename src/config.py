"""
Unified Environment & Directory Configuration (`src/config.py`).
Loads `.env` credentials, PostgreSQL connection settings, Gemini AI models, and paths.
"""

import hashlib
import os
import re
from pathlib import Path
from typing import List
from dotenv import load_dotenv

BASE_DIR = Path(__file__).resolve().parent.parent
ENV_FILE_PATH = BASE_DIR / ".env"
load_dotenv(ENV_FILE_PATH)

API_LOGS_DIR = BASE_DIR / "api_logs"
API_LOGS_DIR.mkdir(exist_ok=True)

IDENTITY_LOGS_DIR = BASE_DIR / "identity_logs"
IDENTITY_LOGS_DIR.mkdir(exist_ok=True)

SCHEDULE_LOGS_DIR = BASE_DIR / "schedule_logs"
SCHEDULE_LOGS_DIR.mkdir(exist_ok=True)

INTERVIEW_TRACES_DIR = BASE_DIR / "interview_traces"
INTERVIEW_TRACES_DIR.mkdir(exist_ok=True)

MEDIA_RECORDINGS_DIR = BASE_DIR / "media_recordings"
MEDIA_RECORDINGS_DIR.mkdir(exist_ok=True)

MODELS_DIR = BASE_DIR / "models"
MODELS_DIR.mkdir(exist_ok=True)
BLAZEFACE_MODEL_PATH = MODELS_DIR / "blaze_face_short_range.tflite"
EFFICIENTDET_MODEL_PATH = MODELS_DIR / "efficientdet_lite0.tflite"

FRONTEND_DIR = BASE_DIR / "frontend"
FRONTEND_DIR.mkdir(exist_ok=True)
STATIC_DIR = FRONTEND_DIR

def load_gemini_api_keys() -> List[str]:
    """
    Collect all configured Gemini API keys in ordered priority:
    1) GEMINI_API_KEY
    2) GEMINI_API_KEY_1, GEMINI_API_KEY_2, GEMINI_API_KEY_3, ... (sorted numerically)
    3) Comma-separated entries inside GEMINI_API_KEYS (optional)
    Deduplicates while preserving exact priority order.
    """
    raw_candidates: List[str] = []
    primary = os.getenv("GEMINI_API_KEY", "").strip()
    if primary:
        raw_candidates.append(primary)

    numbered_vars = []
    for k, v in os.environ.items():
        m = re.fullmatch(r"GEMINI_API_KEY_(\d+)", k.strip())
        if m and (v or "").strip():
            numbered_vars.append((int(m.group(1)), v.strip()))
    numbered_vars.sort(key=lambda item: item[0])
    for _, val in numbered_vars:
        raw_candidates.append(val)

    csv_keys = os.getenv("GEMINI_API_KEYS", "").strip()
    if csv_keys:
        for part in csv_keys.split(","):
            if part.strip():
                raw_candidates.append(part.strip())

    deduped: List[str] = []
    seen = set()
    for key in raw_candidates:
        if key and key not in seen:
            seen.add(key)
            deduped.append(key)
    return deduped


GEMINI_API_KEYS: List[str] = load_gemini_api_keys()
GEMINI_API_KEY = GEMINI_API_KEYS[0] if GEMINI_API_KEYS else ""
GEMINI_MODEL_NAME = os.getenv("GEMINI_MODEL_NAME", "gemini-3.5-flash-lite").strip() or "gemini-3.5-flash-lite"

DATABASE_URL = os.getenv("DATABASE_URL", "").strip()

GOOGLE_CLIENT_ID = os.getenv("GOOGLE_CLIENT_ID", "").strip()
ADMIN_EMAIL = os.getenv("ADMIN_EMAIL", "admin@interview-agent.dev").strip()
ADMIN_INITIAL_PASSWORD = os.getenv("ADMIN_INITIAL_PASSWORD", "Admin@2026").strip()

MAX_STORAGE_MB = int(os.getenv("MAX_STORAGE_MB", "1024"))
STORAGE_WARN_THRESHOLD_PCT = int(os.getenv("STORAGE_WARN_THRESHOLD_PCT", "80"))
PORT = int(os.getenv("PORT", "3000"))
UVICORN_RELOAD = os.getenv("UVICORN_RELOAD", "false").strip().lower() in ("1", "true", "yes", "on")

PORTAL_OPERATION_MODE = (
    "manual"
    if os.getenv("PORTAL_OPERATION_MODE", "automatic").strip().lower() == "manual"
    else "automatic"
)
AUTO_RESUME_MIN_FIT = max(0, min(100, int(os.getenv("AUTO_RESUME_MIN_FIT", "40") or "40")))
PASS_SCORE_CUTOFF = max(0, min(100, int(os.getenv("PASS_SCORE_CUTOFF", "65") or "65")))


def is_automatic_mode() -> bool:
    return PORTAL_OPERATION_MODE == "automatic"


_RAW_SESSION_SECRET = os.getenv("PORTAL_SESSION_SECRET", "").strip()
PORTAL_SESSION_SECRET: str = (
    _RAW_SESSION_SECRET
    or hashlib.sha256(
        f"{ADMIN_INITIAL_PASSWORD}|{DATABASE_URL}|{GEMINI_API_KEY}|{BASE_DIR}".encode("utf-8")
    ).hexdigest()
)
SESSION_COOKIE_NAME = "portal_session"
SESSION_MAX_AGE_SECONDS = 60 * 60 * 24 * 7

CORS_ALLOWED_ORIGINS: List[str] = [
    origin.strip().rstrip("/")
    for origin in os.getenv("CORS_ALLOWED_ORIGINS", "").split(",")
    if origin.strip()
]

FACE_MATCH_GATE_MIN_PCT = max(30.0, min(85.0, float(os.getenv("FACE_MATCH_GATE_MIN_PCT", "50.0") or "50.0")))
FACE_MATCH_EXAM_MIN_PCT = max(25.0, min(80.0, float(os.getenv("FACE_MATCH_EXAM_MIN_PCT", "40.0") or "40.0")))

MAX_INTERVIEW_DURATION_SECONDS = 600  # Strict 10-minute global cap for dynamic interviews

EMAIL_LOGS_DIR = BASE_DIR / "email_logs"
EMAIL_LOGS_DIR.mkdir(exist_ok=True)
EMAIL_PROVIDER = (os.getenv("EMAIL_PROVIDER", "auto").strip().lower() or "auto")
BREVO_API_KEY = os.getenv("BREVO_API_KEY", "").strip()
SMTP_HOST = os.getenv("SMTP_HOST", "").strip()
try:
    SMTP_PORT = int(os.getenv("SMTP_PORT", "587").strip() or "587")
except ValueError:
    SMTP_PORT = 587
SMTP_USERNAME = os.getenv("SMTP_USERNAME", "").strip()
SMTP_PASSWORD = os.getenv("SMTP_PASSWORD", "").strip()
SMTP_SENDER_EMAIL = os.getenv("SMTP_SENDER_EMAIL", "").strip()
GMAIL_SENDER_EMAIL = os.getenv("GMAIL_SENDER_EMAIL", "").strip()
GMAIL_APP_PASSWORD = os.getenv("GMAIL_APP_PASSWORD", "").strip()
EMAIL_BRAND_NAME = os.getenv("EMAIL_BRAND_NAME", "End-to-End Interview Agent").strip() or "End-to-End Interview Agent"
PORTAL_PUBLIC_URL = os.getenv("PORTAL_PUBLIC_URL", f"http://localhost:{PORT}").strip()


def get_effective_sender_email() -> str:
    """Return the active fixed From-address across Brevo/SMTP/Gmail configs."""
    return (SMTP_SENDER_EMAIL or GMAIL_SENDER_EMAIL or "").strip()


def get_active_email_provider() -> str:
    """Determine which automated email transport will be used at runtime."""
    sender = get_effective_sender_email()
    mode = (EMAIL_PROVIDER or "auto").strip().lower()
    if mode == "brevo_api" and BREVO_API_KEY and sender:
        return "brevo_api"
    if mode == "smtp" and SMTP_HOST and SMTP_USERNAME and SMTP_PASSWORD and sender:
        return "smtp"
    if mode == "gmail" and GMAIL_SENDER_EMAIL and GMAIL_APP_PASSWORD:
        return "gmail"
    if mode == "auto":
        if BREVO_API_KEY and sender:
            return "brevo_api"
        if SMTP_HOST and SMTP_USERNAME and SMTP_PASSWORD and sender:
            return "smtp"
        if GMAIL_SENDER_EMAIL and GMAIL_APP_PASSWORD:
            return "gmail"
    return "outbox"


def _persist_env_updates(updates: dict) -> None:
    lines = ENV_FILE_PATH.read_text(encoding="utf-8").splitlines() if ENV_FILE_PATH.exists() else []
    seen = set()
    out_lines = []
    for line in lines:
        stripped = line.strip()
        if stripped and not stripped.startswith("#") and "=" in line:
            key = line.split("=", 1)[0].strip()
            if key in updates:
                out_lines.append(f"{key}={updates[key]}")
                seen.add(key)
                continue
        out_lines.append(line)
    for k, v in updates.items():
        if k not in seen:
            out_lines.append(f"{k}={v}")
    ENV_FILE_PATH.write_text("\n".join(out_lines) + "\n", encoding="utf-8")


def update_email_runtime_config(
    provider: str = "auto",
    sender_email: str = "",
    brand_name: str = "",
    brevo_api_key: str = "",
    smtp_host: str = "",
    smtp_port: int = 587,
    smtp_username: str = "",
    smtp_password: str = "",
    gmail_app_password: str = "",
) -> None:
    """Persist email provider credentials (Brevo API / Generic SMTP / Gmail) to `.env` and hot-reload runtime config."""
    global EMAIL_PROVIDER, BREVO_API_KEY, SMTP_HOST, SMTP_PORT, SMTP_USERNAME, SMTP_PASSWORD
    global SMTP_SENDER_EMAIL, GMAIL_SENDER_EMAIL, GMAIL_APP_PASSWORD, EMAIL_BRAND_NAME

    clean_provider = (provider or "auto").strip().lower() or "auto"
    clean_sender = (sender_email or "").strip()
    clean_brand = (brand_name or "").strip() or EMAIL_BRAND_NAME
    clean_brevo = (brevo_api_key or "").strip()
    clean_host = (smtp_host or "").strip()
    clean_user = (smtp_username or "").strip()
    clean_smtp_pw = (smtp_password or "").strip()
    clean_gmail_pw = (gmail_app_password or "").replace(" ", "").strip()
    try:
        clean_port = int(smtp_port or 587)
    except (TypeError, ValueError):
        clean_port = 587

    EMAIL_PROVIDER = clean_provider
    EMAIL_BRAND_NAME = clean_brand
    updates = {
        "EMAIL_PROVIDER": clean_provider,
        "EMAIL_BRAND_NAME": clean_brand,
    }

    if clean_sender:
        SMTP_SENDER_EMAIL = clean_sender
        updates["SMTP_SENDER_EMAIL"] = clean_sender
    if clean_brevo:
        BREVO_API_KEY = clean_brevo
        updates["BREVO_API_KEY"] = clean_brevo
    if clean_host:
        SMTP_HOST = clean_host
        SMTP_PORT = clean_port
        updates["SMTP_HOST"] = clean_host
        updates["SMTP_PORT"] = str(clean_port)
    if clean_user:
        SMTP_USERNAME = clean_user
        updates["SMTP_USERNAME"] = clean_user
    if clean_smtp_pw:
        SMTP_PASSWORD = clean_smtp_pw
        updates["SMTP_PASSWORD"] = clean_smtp_pw
    if clean_gmail_pw:
        if clean_sender:
            GMAIL_SENDER_EMAIL = clean_sender
            updates["GMAIL_SENDER_EMAIL"] = clean_sender
        GMAIL_APP_PASSWORD = clean_gmail_pw
        updates["GMAIL_APP_PASSWORD"] = clean_gmail_pw

    for k, v in updates.items():
        os.environ[k] = v
    _persist_env_updates(updates)


def update_gmail_runtime_config(sender_email: str, app_password: str, brand_name: str = "") -> None:
    """Backward-compatible wrapper to persist Gmail SMTP credentials to `.env` and hot-reload runtime config."""
    update_email_runtime_config(
        provider="gmail",
        sender_email=sender_email,
        brand_name=brand_name,
        gmail_app_password=app_password,
    )


