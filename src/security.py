"""
Security, Signed Cookie Sessions, Sliding-Window Rate Limiting & State Scrubbing (`src/security.py`).
"""

from __future__ import annotations

import base64
from collections import deque
from copy import deepcopy
import hashlib
import hmac
import json
import secrets
import threading
import time
from typing import Any, Deque, Dict, Optional, Tuple
from urllib.parse import urlparse

from fastapi import HTTPException, Request, Response

from src.config import (
    ADMIN_EMAIL,
    ADMIN_INITIAL_PASSWORD,
    PASS_SCORE_CUTOFF,
    PORTAL_OPERATION_MODE,
    PORTAL_PUBLIC_URL,
    PORTAL_SESSION_SECRET,
    SESSION_COOKIE_NAME,
    SESSION_MAX_AGE_SECONDS,
    AUTO_RESUME_MIN_FIT,
)


def _b64url_encode(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode("ascii")


def _b64url_decode(encoded: str) -> bytes:
    pad = "=" * (-len(encoded) % 4)
    return base64.urlsafe_b64decode((encoded + pad).encode("ascii"))


def hash_password_pbkdf2(password: str, iterations: int = 120000) -> str:
    """Hash a plaintext secret with PBKDF2-HMAC-SHA256 and a random salt."""
    salt = secrets.token_hex(16)
    digest = hashlib.pbkdf2_hmac(
        "sha256",
        password.encode("utf-8"),
        salt.encode("utf-8"),
        iterations,
    ).hex()
    return f"pbkdf2_sha256${iterations}${salt}${digest}"


def verify_pbkdf2_hex(secret_text: str, salt_hex: str, expected_hex: str, iterations: int = 10000) -> bool:
    """Verify a raw PBKDF2-HMAC-SHA256 hex digest matching frontend legacy admin format."""
    if not (secret_text and salt_hex and expected_hex):
        return False
    derived = hashlib.pbkdf2_hmac(
        "sha256",
        secret_text.encode("utf-8"),
        salt_hex.encode("utf-8"),
        iterations,
    ).hex()
    return hmac.compare_digest(derived.lower(), expected_hex.strip().lower())


def verify_candidate_password(email: str, password: str, stored_hash: str) -> Tuple[bool, bool]:
    """Verify candidate password against stored hash; returns (matched, needs_upgrade)."""
    if not password or not stored_hash:
        return False, False

    if stored_hash.startswith("pbkdf2_sha256$"):
        parts = stored_hash.split("$")
        if len(parts) != 4:
            return False, False
        try:
            iterations = max(1000, int(parts[1]))
        except ValueError:
            return False, False
        salt = parts[2]
        expected_hex = parts[3]
        derived = hashlib.pbkdf2_hmac(
            "sha256",
            password.encode("utf-8"),
            salt.encode("utf-8"),
            iterations,
        ).hex()
        return hmac.compare_digest(derived, expected_hex), iterations < 100000

    clean_email = email.strip().lower()
    legacy_candidates = (
        hashlib.sha256(f"auth_cand_{clean_email}_{password}".encode("utf-8")).hexdigest(),
        hashlib.sha256(f"{clean_email}:AI_PORTAL_SALT_V1:{password}".encode("utf-8")).hexdigest(),
        hashlib.sha256(f"{clean_email}::{password}".encode("utf-8")).hexdigest(),
        hashlib.sha256(f"{password}:{clean_email}".encode("utf-8")).hexdigest(),
        hashlib.sha256(f"{clean_email}|portal_auth|{password}".encode("utf-8")).hexdigest(),
        hashlib.sha256(password.encode("utf-8")).hexdigest(),
    )
    stored_lower = stored_hash.strip().lower()
    for candidate_hex in legacy_candidates:
        if hmac.compare_digest(candidate_hex, stored_lower):
            return True, True
    return False, False


def verify_admin_password(email: str, password: str, admin_record: Dict[str, Any]) -> bool:
    """Verify admin credentials against persisted PBKDF2 record or `.env` bootstrap config."""
    clean_email = (email or "").strip().lower()
    expected_email = str(admin_record.get("email") or ADMIN_EMAIL or "admin@interview-agent.dev").strip().lower()
    if not clean_email or not hmac.compare_digest(clean_email, expected_email):
        return False

    pw_hash = str(admin_record.get("passwordHash") or "").strip()
    salt_hex = str(admin_record.get("saltHex") or admin_record.get("salt") or "").strip()
    if pw_hash.startswith("pbkdf2_sha256$"):
        matched, _ = verify_candidate_password(clean_email, password, pw_hash)
        if matched:
            return True
    elif pw_hash and salt_hex:
        if verify_pbkdf2_hex(password, salt_hex, pw_hash, iterations=10000):
            return True

    if ADMIN_INITIAL_PASSWORD and hmac.compare_digest(password, ADMIN_INITIAL_PASSWORD):
        return True
    return False


def create_session_token(
    role: str,
    email: str,
    fingerprint: str = "",
    ttl_seconds: int = SESSION_MAX_AGE_SECONDS,
) -> str:
    """Issue a signed HMAC-SHA256 stateless session token."""
    payload = {
        "role": role.upper(),
        "email": email.strip().lower(),
        "fp": fingerprint[:32],
        "exp": int(time.time()) + max(60, int(ttl_seconds)),
    }
    raw_payload = json.dumps(payload, separators=(",", ":"), sort_keys=True).encode("utf-8")
    b64_payload = _b64url_encode(raw_payload)
    sig = hmac.new(
        PORTAL_SESSION_SECRET.encode("utf-8"),
        b64_payload.encode("ascii"),
        hashlib.sha256,
    ).digest()
    return f"{b64_payload}.{_b64url_encode(sig)}"


def verify_session_token(token: str) -> Optional[Dict[str, Any]]:
    """Validate token signature and expiry; returns parsed payload dict or None."""
    if not token or "." not in token:
        return None
    try:
        b64_payload, b64_sig = token.strip().split(".", 1)
        expected_sig = hmac.new(
            PORTAL_SESSION_SECRET.encode("utf-8"),
            b64_payload.encode("ascii"),
            hashlib.sha256,
        ).digest()
        provided_sig = _b64url_decode(b64_sig)
        if not hmac.compare_digest(expected_sig, provided_sig):
            return None
        payload = json.loads(_b64url_decode(b64_payload).decode("utf-8"))
        if int(payload.get("exp", 0)) < int(time.time()):
            return None
        role = str(payload.get("role") or "").upper()
        email = str(payload.get("email") or "").strip().lower()
        if role not in ("CANDIDATE", "ADMIN") or not email:
            return None
        return {"role": role, "email": email, "fp": str(payload.get("fp") or ""), "exp": int(payload["exp"])}
    except Exception:
        return None


def _is_https_request(request: Request) -> bool:
    xf_proto = (request.headers.get("x-forwarded-proto") or "").split(",")[0].strip().lower()
    if xf_proto == "https" or request.url.scheme == "https":
        return True
    return PORTAL_PUBLIC_URL.lower().startswith("https://")


def _cookie_policy_for_request(request: Request) -> Tuple[bool, str]:
    is_https = _is_https_request(request)
    origin = (request.headers.get("origin") or "").strip()
    host = (request.headers.get("host") or "").split(":")[0].strip().lower()
    if is_https and origin:
        origin_host = (urlparse(origin).hostname or "").strip().lower()
        if origin_host and host and origin_host != host:
            return True, "none"
    return is_https, "lax"


def set_session_cookie(request: Request, response: Response, role: str, email: str, fingerprint: str = "") -> str:
    """Attach signed HttpOnly session cookie to response and return token string."""
    token = create_session_token(role, email, fingerprint=fingerprint)
    secure, samesite = _cookie_policy_for_request(request)
    response.set_cookie(
        key=SESSION_COOKIE_NAME,
        value=token,
        max_age=SESSION_MAX_AGE_SECONDS,
        httponly=True,
        secure=secure,
        samesite=samesite,
        path="/",
    )
    return token


def clear_session_cookie(request: Request, response: Response) -> None:
    """Expire the signed HttpOnly session cookie."""
    secure, samesite = _cookie_policy_for_request(request)
    response.delete_cookie(
        key=SESSION_COOKIE_NAME,
        path="/",
        secure=secure,
        samesite=samesite,
        httponly=True,
    )


def get_session_from_request(request: Request) -> Optional[Dict[str, Any]]:
    """Read and validate signed session token from HttpOnly cookie."""
    cookie_token = request.cookies.get(SESSION_COOKIE_NAME, "")
    if not cookie_token:
        return None
    return verify_session_token(cookie_token)


def require_authenticated_session(request: Request, required_role: Optional[str] = None) -> Dict[str, Any]:
    """Enforce authenticated session and optional exact role check."""
    session = get_session_from_request(request)
    if not session:
        raise HTTPException(status_code=401, detail="Authentication session required. Please sign in again.")
    if required_role and session["role"] != required_role.upper():
        raise HTTPException(status_code=403, detail=f"{required_role.title()} privileges required.")
    return session


def get_client_ip(request: Request) -> str:
    """Resolve client IP honoring reverse-proxy X-Forwarded-For cleanly."""
    xff = (request.headers.get("x-forwarded-for") or "").strip()
    if xff:
        return xff.split(",")[0].strip()
    return request.client.host if request.client else "unknown"


class SlidingWindowRateLimiter:
    """Thread-safe in-memory sliding-window rate limiter with stale bucket cleanup."""

    def __init__(self) -> None:
        self._lock = threading.Lock()
        self._buckets: Dict[str, Deque[float]] = {}
        self._last_prune = time.time()

    def check_limit(self, key: str, limit: int, window_sec: int) -> Tuple[bool, int]:
        now = time.time()
        cutoff = now - max(1, window_sec)
        with self._lock:
            if now - self._last_prune > 300:
                stale_keys = [k for k, q in self._buckets.items() if not q or q[-1] < now - 3600]
                for k in stale_keys:
                    self._buckets.pop(k, None)
                self._last_prune = now

            q = self._buckets.setdefault(key, deque())
            while q and q[0] <= cutoff:
                q.popleft()
            if len(q) >= limit:
                retry_after = max(1, int(q[0] + window_sec - now) + 1)
                return False, retry_after
            q.append(now)
            return True, 0


rate_limiter = SlidingWindowRateLimiter()


def enforce_rate_limit(
    request: Request,
    bucket: str,
    limit: int,
    window_sec: int,
    subject: str = "",
) -> None:
    """Apply per-IP/subject sliding-window rate limit and return HTTP 429 on overflow."""
    client_ip = get_client_ip(request)
    scoped_key = f"{bucket}:{client_ip}:{subject.strip().lower()}" if subject else f"{bucket}:{client_ip}"
    allowed, retry_after = rate_limiter.check_limit(scoped_key, limit, window_sec)
    if not allowed:
        raise HTTPException(
            status_code=429,
            detail=f"Too many requests. Please wait {retry_after}s and try again.",
            headers={"Retry-After": str(retry_after)},
        )


def _strip_candidate_secrets(candidate: Dict[str, Any]) -> Dict[str, Any]:
    clean = deepcopy(candidate) if isinstance(candidate, dict) else {}
    clean.pop("oauthTokenHash", None)
    clean["hasPassword"] = bool(candidate.get("oauthTokenHash")) if isinstance(candidate, dict) else False
    return clean


def sanitize_state_for_session(full_state: Dict[str, Any], session: Optional[Dict[str, Any]]) -> Dict[str, Any]:
    """Return a strictly session-scoped copy of portal state with all credential hashes removed."""
    roles = deepcopy(full_state.get("roles") or {})
    candidates_raw = full_state.get("candidates") or {}
    applications_raw = full_state.get("applications") or []
    admin_raw = full_state.get("admin") or {}

    base_meta = {
        "operationMode": PORTAL_OPERATION_MODE,
        "cutoffs": {
            "autoResumeMinFit": AUTO_RESUME_MIN_FIT,
            "passScoreCutoff": PASS_SCORE_CUTOFF,
        },
    }

    if not session:
        return {
            **base_meta,
            "roles": roles,
            "candidates": {},
            "applications": [],
            "admin": {"email": ""},
            "authSession": {"authenticated": False, "role": None, "email": None},
        }

    role = session["role"]
    email = session["email"]

    if role == "ADMIN":
        safe_candidates = {
            k: _strip_candidate_secrets(v)
            for k, v in candidates_raw.items()
            if isinstance(v, dict)
        }
        return {
            **base_meta,
            "roles": roles,
            "candidates": safe_candidates,
            "applications": deepcopy(applications_raw),
            "admin": {
                "email": str(admin_raw.get("email") or ADMIN_EMAIL),
                "hasPassword": True,
            },
            "authSession": {"authenticated": True, "role": "ADMIN", "email": email},
        }

    own_candidate = candidates_raw.get(email)
    safe_candidates = {email: _strip_candidate_secrets(own_candidate)} if isinstance(own_candidate, dict) else {}
    own_apps = [
        deepcopy(app)
        for app in applications_raw
        if isinstance(app, dict) and str(app.get("candidateEmail") or "").strip().lower() == email
    ]
    return {
        **base_meta,
        "roles": roles,
        "candidates": safe_candidates,
        "applications": own_apps,
        "admin": {"email": ""},
        "authSession": {"authenticated": True, "role": "CANDIDATE", "email": email},
    }
