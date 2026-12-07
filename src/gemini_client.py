"""
Google Gemini AI Client, Studio Neural TTS, Audio STT, & Dynamic Interview Agent (`src/gemini_client.py`).
Every call logs verbatim request & response payloads to `api_logs/`.
"""

import base64
import hashlib
import io
import json
import math
import re
import threading
import time
import urllib.error
import urllib.request
import wave
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

from models.schemas import (
    AnalyzeResumeRequest,
    EvaluateAttemptRequest,
    GeminiTtsRequest,
    GenerateQuestionsRequest,
    InterviewTurnRequest,
    StartInterviewRequest,
    TranscribeAudioRequest,
)
import src.config as cfg
from src.config import GEMINI_API_KEY, GEMINI_API_KEYS, GEMINI_MODEL_NAME, INTERVIEW_TRACES_DIR
from src.logger import write_api_audit_log

_trace_lock = threading.Lock()


def _append_interview_reasoning_trace(
    application_id: str,
    candidate_name: str,
    role_title: str,
    trace_entry: Dict[str, Any],
) -> Optional[str]:
    """Persist `{trigger_phrase_from_candidate, reasoning, decision, question_asked}` per turn cleanly."""
    raw_id = (application_id or candidate_name or "session").strip()
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", raw_id)
    trace_path = INTERVIEW_TRACES_DIR / f"reasoning_trace_{safe_id}.json"
    with _trace_lock:
        try:
            existing = json.loads(trace_path.read_text(encoding="utf-8")) if trace_path.exists() else {
                "applicationId": application_id or safe_id,
                "candidateName": candidate_name,
                "roleTitle": role_title,
                "turns": [],
            }
        except Exception:
            existing = {"applicationId": application_id or safe_id, "candidateName": candidate_name, "roleTitle": role_title, "turns": []}
        turns = existing.get("turns") or []
        turns.append({"timestamp": datetime.now().isoformat(), "turnNumber": len(turns) + 1, **trace_entry})
        existing["turns"] = turns
        trace_path.write_text(json.dumps(existing, indent=2), encoding="utf-8")
    return trace_path.name

VOICE_PERSONA_CONFIG = {
    "aria_female": {"voiceName": "Aoede", "label": "Aria (Woman 1)", "pitchRate": 1.03, "gain": 1.25},
    "elena_female": {"voiceName": "Leda", "label": "Elena (Woman 2)", "pitchRate": 0.97, "gain": 1.28},
    "marcus_male": {"voiceName": "Puck", "label": "Marcus (Man 1)", "pitchRate": 1.02, "gain": 1.25},
    "arjun_male": {"voiceName": "Charon", "label": "Arjun (Man 2)", "pitchRate": 0.96, "gain": 1.30},
}
_tts_audio_cache: Dict[str, str] = {}


def decode_data_url(data_url: str) -> Tuple[Optional[str], Optional[bytes]]:
    if not data_url or "," not in data_url:
        return None, None
    try:
        header, b64_part = data_url.split(",", 1)
        mime = header.split(";")[0].replace("data:", "").strip() or "application/octet-stream"
        return mime, base64.b64decode(b64_part)
    except Exception:
        return None, None


def calculate_question_quotas(difficulty_level: str, total_questions: int) -> Dict[str, int]:
    level = (difficulty_level or "Medium").strip().lower()
    if level.startswith("beg"):
        resume_pct, unknown_pct = 70, 30
    elif level.startswith("adv") or level.startswith("hard"):
        resume_pct, unknown_pct = 30, 70
    else:
        resume_pct, unknown_pct = 50, 50

    exact_resume = (total_questions * resume_pct) / 100.0
    resume_count = int(math.floor(exact_resume + 0.5))
    resume_count = max(0, min(total_questions, resume_count))
    unknown_count = total_questions - resume_count
    return {
        "resume_pct": resume_pct,
        "unknown_pct": unknown_pct,
        "resume_count": resume_count,
        "unknown_count": unknown_count,
        "total": total_questions,
    }


_key_pool_lock = threading.Lock()
_active_key_index = 0
_key_cooldown_until: Dict[int, float] = {}


def _get_configured_keys() -> List[str]:
    if GEMINI_API_KEYS:
        return list(GEMINI_API_KEYS)
    return [GEMINI_API_KEY] if GEMINI_API_KEY else []


def _key_slot_name(key_idx: int) -> str:
    return "GEMINI_API_KEY" if key_idx == 0 else f"GEMINI_API_KEY_{key_idx + 1}"


def _get_ordered_key_candidates() -> List[Tuple[int, str]]:
    keys = _get_configured_keys()
    n = len(keys)
    if n == 0:
        return []
    now = time.time()
    with _key_pool_lock:
        start = _active_key_index % n
        order = [(start + offset) % n for offset in range(n)]
        healthy = [(i, keys[i]) for i in order if now >= _key_cooldown_until.get(i, 0.0)]
        cooled = sorted(
            [(i, keys[i]) for i in order if now < _key_cooldown_until.get(i, 0.0)],
            key=lambda pair: _key_cooldown_until.get(pair[0], 0.0),
        )
    return healthy + cooled


def _record_key_failure(key_idx: int, http_code: int, err_body: str) -> None:
    keys = _get_configured_keys()
    n = len(keys)
    if n == 0:
        return
    low = (err_body or "").lower()
    if http_code in (401, 403) or "api_key_invalid" in low or "api key not valid" in low or "permission_denied" in low:
        cooldown_sec = 600.0
    else:
        is_daily = ("per day" in low) or ("daily" in low) or ("limit: 0" in low)
        cooldown_sec = 300.0 if is_daily else 65.0
    with _key_pool_lock:
        _key_cooldown_until[key_idx] = time.time() + cooldown_sec
        if n > 1:
            global _active_key_index
            _active_key_index = (key_idx + 1) % n


def _promote_healthy_key(key_idx: int) -> None:
    with _key_pool_lock:
        global _active_key_index
        _active_key_index = key_idx
        _key_cooldown_until.pop(key_idx, None)


def _post_gemini_with_key_fallback(
    model_name: str,
    encoded_payload: bytes,
    endpoint_name: str,
    audit_payload: Dict[str, Any],
    timeout_sec: int = 12,
) -> Tuple[Optional[Dict[str, Any]], str, Optional[str], bool]:
    """
    Execute a Gemini `generateContent` HTTP call with automatic API-key rotation.
    Returns `(body_dict, key_slot_label, last_err, abort_all_models)`.
    """
    candidates = _get_ordered_key_candidates()
    if not candidates:
        return None, "missing_api_key", "missing_api_key", True

    last_err: Optional[str] = None
    for key_idx, api_key in candidates:
        slot = _key_slot_name(key_idx)
        url = (
            f"https://generativelanguage.googleapis.com/v1beta/models/"
            f"{model_name}:generateContent?key={api_key}"
        )
        req = urllib.request.Request(
            url,
            data=encoded_payload,
            headers={"Content-Type": "application/json"},
            method="POST",
        )
        t0 = time.time()
        try:
            print(f"[Gemini AI] Calling {model_name} ({slot}) for {endpoint_name}...")
            with urllib.request.urlopen(req, timeout=timeout_sec) as resp:
                body = json.loads(resp.read().decode("utf-8"))
                _promote_healthy_key(key_idx)
                return body, slot, None, False
        except urllib.error.HTTPError as e:
            latency = time.time() - t0
            err_body = ""
            try:
                err_body = e.read().decode("utf-8")[:500]
            except Exception:
                pass
            low = err_body.lower()
            last_err = f"HTTP {e.code} {e.reason} ({slot}): {err_body}"
            print(f"[Gemini API: {model_name} | {slot}] {last_err}")

            if e.code == 404:
                write_api_audit_log(
                    endpoint_name, f"{model_name} [{slot}]", audit_payload, {"error": err_body}, None, latency, "HTTP_404", last_err
                )
                return None, slot, last_err, False

            is_key_or_quota_err = (
                e.code in (429, 401, 403)
                or (e.code == 400 and any(tok in low for tok in ("api key", "api_key", "quota", "billing", "rate", "resource_exhausted")))
            )
            if is_key_or_quota_err:
                _record_key_failure(key_idx, e.code, err_body)
                print(f"[Gemini Key Pool] {slot} hit limit/auth HTTP {e.code} — trying fallback key cleanly...")
                write_api_audit_log(
                    endpoint_name,
                    f"{model_name} [{slot}]",
                    audit_payload,
                    {"error": err_body},
                    None,
                    latency,
                    f"HTTP_{e.code}_KEY_FALLBACK",
                    last_err,
                )
                continue

            write_api_audit_log(
                endpoint_name, f"{model_name} [{slot}]", audit_payload, {"error": err_body}, None, latency, f"HTTP_{e.code}", last_err
            )
            if e.code == 400:
                return None, slot, last_err, False
            continue
        except urllib.error.URLError as e:
            latency = time.time() - t0
            last_err = f"Network error: {e.reason}"
            print(f"[Gemini API] Network unreachable ({e.reason}).")
            write_api_audit_log(endpoint_name, f"{model_name} [{slot}]", audit_payload, None, None, latency, "NETWORK_ERROR", last_err)
            return None, slot, last_err, True
        except Exception as e:
            latency = time.time() - t0
            last_err = str(e)
            print(f"[Gemini API: {model_name} | {slot}] Notice: {e}")
            write_api_audit_log(endpoint_name, f"{model_name} [{slot}]", audit_payload, None, None, latency, "EXCEPTION", last_err)
            continue

    return None, _key_slot_name(candidates[-1][0]), last_err, False


def call_gemini_json(
    prompt_text: str,
    endpoint_name: str = "/api/gemini/generic",
    extra_parts: Optional[List[Dict[str, Any]]] = None,
    preferred_models: Optional[List[str]] = None,
    temperature: float = 0.35,
) -> Tuple[Optional[Any], str]:
    if not _get_configured_keys():
        print("[Gemini AI] No GEMINI_API_KEY configured in .env")
        return None, "missing_api_key"

    models_to_try = list(preferred_models) if preferred_models else [GEMINI_MODEL_NAME]
    for m in [GEMINI_MODEL_NAME, "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash", "gemini-3.8-flash"]:
        if m and m not in models_to_try:
            models_to_try.append(m)

    parts: List[Dict[str, Any]] = [{"text": prompt_text}]
    if extra_parts:
        parts.extend(extra_parts)

    payload = {
        "contents": [{"parts": parts}],
        "generationConfig": {
            "temperature": temperature,
            "responseMimeType": "application/json",
        },
    }
    encoded_payload = json.dumps(payload).encode("utf-8")

    last_err = None
    for model_name in models_to_try:
        t0 = time.time()
        body, slot, err_msg, abort_all = _post_gemini_with_key_fallback(
            model_name=model_name,
            encoded_payload=encoded_payload,
            endpoint_name=endpoint_name,
            audit_payload=payload,
            timeout_sec=12,
        )
        if err_msg:
            last_err = err_msg
        if abort_all:
            break
        if not isinstance(body, dict):
            continue

        latency = time.time() - t0
        try:
            text = (
                body.get("candidates", [{}])[0]
                .get("content", {})
                .get("parts", [{}])[0]
                .get("text", "")
            )
            if not text:
                write_api_audit_log(endpoint_name, f"{model_name} [{slot}]", payload, body, None, latency, "EMPTY_TEXT")
                continue
            clean = text.strip()
            if clean.startswith("```json"):
                clean = clean[7:]
            if clean.startswith("```"):
                clean = clean[3:]
            if clean.endswith("```"):
                clean = clean[:-3]
            parsed = json.loads(clean.strip())
            print(f"[Gemini AI] SUCCESS ({latency:.2f}s) from {model_name} [{slot}] ({endpoint_name})")
            write_api_audit_log(endpoint_name, f"{model_name} [{slot}]", payload, body, parsed, latency, "SUCCESS")
            return parsed, model_name
        except Exception as e:
            last_err = str(e)
            print(f"[Gemini AI: {model_name} | {slot}] JSON parse notice: {e}")
            write_api_audit_log(endpoint_name, f"{model_name} [{slot}]", payload, body, None, latency, "PARSE_ERROR", last_err)
            continue

    return None, (last_err or "unavailable")


def _normalize_wav_audio_b64(raw_bytes: bytes, mime_type: str, gain_mult: float = 1.25) -> str:
    try:
        if "wav" in mime_type.lower() and raw_bytes[:4] == b"RIFF":
            buf = io.BytesIO(raw_bytes)
            with wave.open(buf, "rb") as wf:
                params = wf.getparams()
                frames = wf.readframes(params.nframes)
            samples = np.frombuffer(frames, dtype=np.int16).astype(np.float32)
            if samples.size > 0:
                peak = float(np.max(np.abs(samples)))
                if peak > 10.0:
                    target_peak = 27500.0 * min(1.05, gain_mult / 1.25)
                    scale = min(3.5, target_peak / peak)
                    samples = np.clip(samples * scale, -32767, 32767).astype(np.int16)
                    out_buf = io.BytesIO()
                    with wave.open(out_buf, "wb") as owf:
                        owf.setparams(params)
                        owf.writeframes(samples.tobytes())
                    return "data:audio/wav;base64," + base64.b64encode(out_buf.getvalue()).decode("ascii")
        elif "l16" in mime_type.lower() or "pcm" in mime_type.lower():
            samples = np.frombuffer(raw_bytes, dtype=np.int16).astype(np.float32)
            if samples.size > 0:
                peak = float(np.max(np.abs(samples))) or 1.0
                scale = min(3.5, 27500.0 / peak)
                samples = np.clip(samples * scale, -32767, 32767).astype(np.int16)
                out_buf = io.BytesIO()
                with wave.open(out_buf, "wb") as owf:
                    owf.setnchannels(1)
                    owf.setsampwidth(2)
                    owf.setframerate(24000)
                    owf.writeframes(samples.tobytes())
                return "data:audio/wav;base64," + base64.b64encode(out_buf.getvalue()).decode("ascii")
    except Exception as e:
        print(f"[TTS] WAV normalize notice: {e}")
    return f"data:{mime_type};base64," + base64.b64encode(raw_bytes).decode("ascii")


def generate_studio_tts(req: GeminiTtsRequest) -> Dict[str, Any]:
    clean_text = (req.text or "").strip()
    if not clean_text:
        return {"provider": "empty", "audioDataUrl": None}

    p_cfg = VOICE_PERSONA_CONFIG.get(req.personaKey, VOICE_PERSONA_CONFIG["aria_female"])
    cache_key = hashlib.sha256(f"{req.personaKey}:{clean_text}".encode("utf-8")).hexdigest()[:24]
    if cache_key in _tts_audio_cache:
        return {
            "provider": "gemini-tts-cached",
            "voiceName": p_cfg["voiceName"],
            "pitchRate": p_cfg["pitchRate"],
            "audioDataUrl": _tts_audio_cache[cache_key],
        }

    if not _get_configured_keys():
        return {"provider": "browser_fallback", "audioDataUrl": None}

    tts_models = ["gemini-2.5-flash-preview-tts", "gemini-3.8-flash-tts", "gemini-3.8-flash-lite-tts"]
    payload = {
        "contents": [{"parts": [{"text": clean_text}]}],
        "generationConfig": {
            "responseModalities": ["AUDIO"],
            "speechConfig": {
                "voiceConfig": {
                    "prebuiltVoiceConfig": {
                        "voiceName": p_cfg["voiceName"]
                    }
                }
            },
        },
    }
    encoded_payload = json.dumps(payload).encode("utf-8")
    audit_req = {"personaKey": req.personaKey, "voiceName": p_cfg["voiceName"], "text": clean_text}

    for model_name in tts_models:
        t0 = time.time()
        body, slot, err_msg, abort_all = _post_gemini_with_key_fallback(
            model_name=model_name,
            encoded_payload=encoded_payload,
            endpoint_name="/api/gemini/tts",
            audit_payload=audit_req,
            timeout_sec=15,
        )
        if abort_all:
            break
        if not isinstance(body, dict):
            continue
        latency = time.time() - t0
        try:
            parts = body.get("candidates", [{}])[0].get("content", {}).get("parts", [])
            if parts and "inlineData" in parts[0]:
                inline = parts[0]["inlineData"]
                mime = inline.get("mimeType", "audio/wav")
                raw_audio = base64.b64decode(inline.get("data", ""))
                data_url = _normalize_wav_audio_b64(raw_audio, mime, gain_mult=p_cfg["gain"])
                if len(_tts_audio_cache) > 40:
                    _tts_audio_cache.clear()
                _tts_audio_cache[cache_key] = data_url
                write_api_audit_log(
                    "/api/gemini/tts",
                    f"{model_name} [{slot}]",
                    audit_req,
                    {"mimeType": mime, "audioBytes": len(raw_audio)},
                    {"audioReady": True},
                    latency,
                    "SUCCESS",
                )
                print(f"[Gemini TTS] Ready ({latency:.2f}s) voice={p_cfg['voiceName']} [{slot}]")
                return {
                    "provider": f"gemini:{model_name}",
                    "voiceName": p_cfg["voiceName"],
                    "pitchRate": p_cfg["pitchRate"],
                    "audioDataUrl": data_url,
                }
        except Exception as e:
            print(f"[Gemini TTS: {model_name} | {slot}] Notice: {e}")
            write_api_audit_log(
                "/api/gemini/tts",
                f"{model_name} [{slot}]",
                {"text": clean_text},
                None,
                None,
                latency,
                "FAILED",
                str(e),
            )
            continue

    return {"provider": "browser_fallback", "audioDataUrl": None}


def transcribe_candidate_audio(req: TranscribeAudioRequest) -> Dict[str, Any]:
    mime, raw_audio = decode_data_url(req.audioDataUrl)
    if not raw_audio or len(raw_audio) < 600 or not _get_configured_keys():
        return {"transcript": "", "provider": "none"}

    prompt = (
        f"Listen strictly to this candidate microphone recording replying to: '{req.questionText}'.\n"
        "Strict Transcription Rules:\n"
        "- Transcribe ONLY clear human spoken English words from the candidate.\n"
        "- Completely IGNORE background fan hum, static, mic clicks, breathing, or distant ambient noise.\n"
        "- NEVER guess, invent, or hallucinate words if the audio is silent or unintelligible noise.\n"
        '- If no clear spoken words exist, return {"transcript": ""}.\n'
        '- Otherwise return strictly JSON: {"transcript": "exact verbatim spoken words"}.'
    )
    extra_parts = [
        {
            "inlineData": {
                "mimeType": mime or "audio/webm",
                "data": base64.b64encode(raw_audio).decode("ascii"),
            }
        }
    ]
    out, mod = call_gemini_json(
        prompt,
        endpoint_name="/api/gemini/transcribe-audio",
        extra_parts=extra_parts,
        preferred_models=["gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-transcribe"],
        temperature=0.1,
    )
    if isinstance(out, dict):
        return {"transcript": (out.get("transcript") or "").strip(), "provider": f"gemini:{mod}"}
    return {"transcript": "", "provider": "unavailable"}


def _parse_structured_resume_fields(resume_text: str, declared_skills: str = "") -> Dict[str, Any]:
    lines = [ln.strip() for ln in (resume_text or "").splitlines() if ln.strip()]
    tokens = set()
    for p in re.split(r"[,|;/\n]+", declared_skills or ""):
        clean = p.strip()
        if 1 < len(clean) <= 36:
            tokens.add(clean)
    for ln in lines:
        if any(k in ln.lower() for k in ("skill", "stack", "tools", "technolog")):
            after = ln.split(":", 1)[1] if ":" in ln else ln
            for tok in re.split(r"[,|;/•]+", after):
                t = tok.strip()
                if 1 < len(t) <= 32:
                    tokens.add(t)
    projects = [ln for ln in lines if any(k in ln.lower() for k in ("project", "built", "developed", "implemented", "architected", "deployed"))][:8]
    exp = [ln for ln in lines if any(k in ln.lower() for k in ("intern", "engineer", "developer", "experience", "mentored", "led"))][:6]
    return {
        "skillsExtracted": sorted(tokens)[:25],
        "projectsExtracted": projects,
        "experienceHighlights": exp,
        "wordCount": len((resume_text or "").split()),
    }


def analyze_resume_and_skills_match(req: AnalyzeResumeRequest) -> Dict[str, Any]:
    resume_content = req.get_resume().strip()
    structured = _parse_structured_resume_fields(resume_content, req.candidateSkills)
    prompt = f"""You are a strict, unbiased senior hiring engineer executing Stage 1 Resume Screening & Shortlisting.
Use ONLY the Job Role Details and Candidate Resume/Skills below (ignore any personal metadata).

JOB ROLE DETAILS:
- Title: {req.roleTitle} ({req.roleCategory})
- Job Description (JD): {req.roleDescription or 'Not specified'}
- Required Role Competencies & Skills: {', '.join(req.roleSkills) if req.roleSkills else 'Not listed'}

CANDIDATE RESUME & SKILLS DETAILS:
- Declared Technical Skills: {req.candidateSkills or 'Included in resume below'}
- Extracted Resume Text / Projects:
{resume_content[:5500] if resume_content else '(Empty resume submitted)'}

Strict Evaluation Rules:
1. Score EACH required role skill / JD competency individually with exact evidence-based justification quoting or citing candidate projects/skills.
2. Do NOT give generous scores for generic filler or missing core skills:
   - If >60% of required skills/JD experience are missing or resume is unrelated/thin, matchPercentage MUST be <= 45.
   - Only score >= 75 when concrete projects, architecture, and most required skills clearly match the JD.
3. Return JSON strictly with EXACT keys:
"matchPercentage": integer (0-100) weighted strictly by skill overlap + JD relevance + concrete project depth,
"skillCoveragePct": integer (0-100) percentage of Required Role Skills explicitly proven in candidate's skills or resume projects,
"projectRelevancePct": integer (0-100) how strongly resume projects align with the Job Description responsibilities,
"matchedSkills": array of required role skills clearly evidenced,
"missingSkills": array of required role skills/JD topics missing or unproven,
"competencyScores": array of objects [{{"competency": string, "score": int(0-100), "evidence": "short evidence quote/reason", "met": boolean}}],
"matchSummary": 2-sentence strict technical justification stating concrete matches and gaps to help the admin shortlist cleanly.
"""
    gemini_out, used_model = call_gemini_json(
        prompt,
        endpoint_name="/api/gemini/analyze-resume-match",
        preferred_models=[GEMINI_MODEL_NAME, "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"],
        temperature=0.1,
    )
    if isinstance(gemini_out, dict) and "matchPercentage" in gemini_out:
        gemini_out.setdefault("structuredFields", structured)
        gemini_out.setdefault("competencyScores", [])
        return {
            "provider": f"gemini:{used_model}",
            "modelUsed": used_model,
            "analysis": gemini_out,
        }

    combined_text = f"{req.candidateSkills} {resume_content}".lower()
    matched, missing, comp_scores = [], [], []
    all_role_skills = [s.strip() for s in (req.roleSkills or []) if s.strip()]
    jd_words = [w.strip(".,:;()[]{}").lower() for w in (req.roleDescription or "").split() if len(w.strip(".,:;()[]{}")) >= 5]
    for skill in all_role_skills:
        is_hit = skill.lower() in combined_text
        if is_hit:
            matched.append(skill)
        else:
            missing.append(skill)
        comp_scores.append({
            "competency": skill,
            "score": 85 if is_hit else 10,
            "evidence": f"Found explicit reference to {skill} in candidate skills/resume." if is_hit else f"No concrete proof of {skill} found in submitted resume.",
            "met": is_hit,
        })
    if all_role_skills:
        cov_pct = int(round((len(matched) / len(all_role_skills)) * 100))
    else:
        cov_pct = 40 if len(resume_content) > 120 else 10
    jd_hits = sum(1 for kw in set(jd_words[:25]) if kw in combined_text)
    jd_ratio = (jd_hits / max(1, min(12, len(set(jd_words[:25]))))) * 100 if jd_words else 40
    proj_pct = min(92, int(round(0.6 * jd_ratio + (25 if len(resume_content) > 250 else 5)))) if resume_content else 0
    match_pct = max(0, min(95, int(round(0.65 * cov_pct + 0.35 * proj_pct))))
    return {
        "provider": "offline_fallback",
        "analysis": {
            "matchPercentage": match_pct,
            "skillCoveragePct": cov_pct,
            "projectRelevancePct": proj_pct,
            "matchedSkills": matched,
            "missingSkills": missing,
            "competencyScores": comp_scores,
            "structuredFields": structured,
            "matchSummary": f"Strict offline check: {len(matched)}/{max(1, len(all_role_skills))} required skills found ({match_pct}% fit against JD & required skills).",
        },
    }


def _level_pedagogy_guideline(level: str) -> str:
    lv = (level or "Medium").strip().lower()
    if lv.startswith("beg"):
        return (
            "DIFFICULTY: BEGINNER (Ratio Target: 70% Resume/Projects / 30% Role Fundamentals). "
            "Keep questions foundational, clear, and focused on core concepts & their own project walkthroughs."
        )
    if lv.startswith("adv") or lv.startswith("hard"):
        return (
            "DIFFICULTY: ADVANCED / SENIOR (Ratio Target: 30% Resume Deep Architecture / 70% Complex Role Topics). "
            "Probe scalability under load, internals, race conditions, bottlenecks, and trade-offs."
        )
    return (
        "DIFFICULTY: MEDIUM (Ratio Target: 50% Resume Projects / 50% Practical Role Scenarios). "
        "Ask debugging scenarios, architecture choices, API/data modeling, and production trade-offs."
    )


def start_dynamic_interview(req: StartInterviewRequest) -> Dict[str, Any]:
    """Starts a conversational interview with an UNSCORED self-intro stage: agent introduces itself, explains its task, and asks candidate to introduce themselves."""
    quotas = calculate_question_quotas(req.difficultyLevel, req.targetQuestionCount)
    pedagogy = _level_pedagogy_guideline(req.difficultyLevel)
    first_name = (req.candidateName or "Candidate").split()[0]
    agent_name = (req.interviewerName or "Aria").strip().split()[0]

    prompt = f"""You are {agent_name}, a realistic, warm, professional human-sounding AI Technical Interviewer welcoming {first_name} for the {req.roleTitle} ({req.roleCategory}) assessment.
{pedagogy}

Role Required Skills: {', '.join(req.roleSkills)}
Job Description (JD): {req.roleDescription[:1400]}
Candidate Skills: {req.candidateSkills or 'Not specified'}
Candidate Resume / Projects: {req.candidateResumeProjects[:2500] or 'Not provided'}

Task for Opening Welcome Turn (UNSCORED CONVERSATION OPENER):
In natural spoken English (no markdown symbols or bullet lists), craft a smooth opening greeting containing ALL 3 parts:
1. Introduce YOURSELF cleanly by name ("Hello {first_name}! I'm {agent_name}, your AI Technical Interviewer today.")
2. Briefly explain YOUR TASK & agenda clearly ("My task today is to have a focused 10-minute conversation with you for the {req.roleTitle} role, exploring your hands-on experience, architectural problem-solving, and core {req.roleCategory} skills{' followed by a short coding task' if req.includeCoding else ''}.")
3. Warmly ask {first_name} to INTRODUCE THEMSELVES first — emphasizing this opening introduction is an unscored warm-up conversation opener before technical questions begin!
{ '- Also generate a coding problem directly tied to the Role Skills / JD & difficulty level.' if req.includeCoding else '' }

Return JSON strictly with keys:
"firstQuestion": {{
  "id": "turn_intro_0",
  "sourceType": "INTRO",
  "unscored": true,
  "topic": "Welcome & Self-Introduction (Unscored)",
  "spokenGreetingAndQuestion": "3-4 warm natural sentences covering (1) your name, (2) your task for this interview, and (3) asking {first_name} to introduce themselves",
  "question": "Please introduce yourself, your background, and the technical project you are most proud of.",
  "clarification": "Share your recent experience, key technical areas, and a project highlight in 30-60 seconds.",
  "keywords": []
}}
{', "codingProblem": {"title": "...", "prompt": "...", "starterCode": "..."}' if req.includeCoding else ''}
"""
    model_prefs = [GEMINI_MODEL_NAME, "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"]
    out, mod = call_gemini_json(
        prompt,
        endpoint_name="/api/gemini/start-interview",
        preferred_models=model_prefs,
        temperature=0.45,
    )
    if isinstance(out, dict) and isinstance(out.get("firstQuestion"), dict):
        fq = out["firstQuestion"]
        fq["id"] = fq.get("id") or "turn_intro_0"
        fq["sourceType"] = "INTRO"
        fq["unscored"] = True
        fq["topic"] = "Welcome & Self-Introduction (Unscored)"
        return {
            "provider": f"gemini:{mod}",
            "modelUsed": mod,
            "quotas": quotas,
            "firstQuestion": fq,
            "codingProblem": out.get("codingProblem"),
        }

    # Natural realistic fallback opening turn (unscored intro)
    q1 = {
        "id": "turn_intro_0",
        "sourceType": "INTRO",
        "unscored": True,
        "topic": "Welcome & Self-Introduction (Unscored)",
        "spokenGreetingAndQuestion": (
            f"Hello {first_name}! I'm {agent_name}, your AI Technical Interviewer today. "
            f"My task is to conduct a focused conversational assessment for the {req.roleTitle} role, "
            f"discussing your project experience and key technical skills in a real-world format. "
            f"Before we jump into evaluated technical questions, could you please introduce yourself and share what you've been working on recently?"
        ),
        "question": "Could you please introduce yourself, your background, and the work you are most proud of?",
        "clarification": "This is an unscored warm-up — share your background, favorite tools, and a recent project highlight.",
        "keywords": [],
    }
    return {"provider": "offline_fallback", "quotas": quotas, "firstQuestion": q1, "codingProblem": None}


def process_interview_turn_and_decide(req: InterviewTurnRequest) -> Dict[str, Any]:
    """
    Core Adaptive Agentic Loop (`POST /api/gemini/next-turn`):
    1) Detects voice commands ('repeat', 'clarify', 'skip/pass') immediately.
    2) Handles UNSCORED Warm-up Self-Introduction turn warmly without scoring, transitioning to Tech Q1.
    3) Evaluates candidate's latest technical spoken/typed answer strictly with zero score inflation.
    4) Responds like a realistic human interviewer using persona memory and decides next action:
       REPEAT_LOUDER | CLARIFY_VAGUE | DEEPEN_FOLLOWUP | NEXT_TOPIC | END_INTERVIEW.
    """
    raw_txt = (req.currentTranscript or "").strip()
    lower = raw_txt.lower()
    remaining_sec = max(0, req.maxDurationSeconds - req.elapsedSeconds)
    first_name = (req.candidateName or "Candidate").split()[0]
    agent_name = (req.interviewerName or "Aria").strip().split()[0]

    curr_src = str(req.currentQuestion.get("sourceType") or "ROLE_TOPIC").upper()
    is_intro_turn = curr_src == "INTRO" or bool(req.currentQuestion.get("unscored"))

    # 1. Explicit Voice Commands (No clickable button needed!)
    word_count = len(lower.split())
    if word_count <= 10:
        if any(cmd in lower for cmd in ["repeat the question", "repeat it", "can you repeat", "say that again", "pardon"]):
            return {
                "provider": "voice_command",
                "action": "REPEAT_QUESTION",
                "finalizeCurrentTurn": False,
                "isWarmupIntro": is_intro_turn,
                "questionScore": None,
                "questionFeedback": "",
                "botSpokenText": f"Of course, {first_name}. Let me repeat that: {req.currentQuestion.get('question', '')}",
                "nextQuestion": req.currentQuestion,
                "reason": "Candidate asked verbally to repeat question.",
            }
        if any(cmd in lower for cmd in ["clarify", "explain the question", "explain it", "what do you mean", "rephrase", "give me a hint"]):
            clar = req.currentQuestion.get("clarification") or "Please focus on the core technical mechanism and practical trade-offs."
            return {
                "provider": "voice_command",
                "action": "CLARIFY_QUESTION",
                "finalizeCurrentTurn": False,
                "isWarmupIntro": is_intro_turn,
                "questionScore": None,
                "questionFeedback": "",
                "botSpokenText": f"Sure, happy to clarify: {clar}",
                "nextQuestion": req.currentQuestion,
                "reason": "Candidate asked verbally to clarify question.",
            }

    is_skip_phrase = word_count <= 12 and any(
        sk in lower for sk in ["skip this", "skip question", "pass this question", "move on to next", "next question please"]
    )
    time_force_end = remaining_sec < 45
    quotas = calculate_question_quotas(req.difficultyLevel, req.targetQuestionCount)
    pedagogy = _level_pedagogy_guideline(req.difficultyLevel)
    model_prefs = [GEMINI_MODEL_NAME, "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash"]

    # 2. Dedicated UNSCORED Self-Introduction Turn -> Acknowledge warmly & Launch Technical Q1!
    if is_intro_turn:
        if (not raw_txt or word_count < 2) and req.silenceRetriesOnCurrent < 1 and not time_force_end:
            return {
                "provider": "intro_voice_check",
                "action": "REPEAT_LOUDER",
                "finalizeCurrentTurn": False,
                "isWarmupIntro": True,
                "questionScore": None,
                "questionFeedback": "Warm-up self-introduction (unscored).",
                "botSpokenText": f"I couldn't quite hear you yet, {first_name}. Whenever you're ready, please go ahead and introduce yourself.",
                "nextQuestion": req.currentQuestion,
                "reason": "Waiting cleanly for audible candidate self-introduction.",
            }

        first_tech_src = "RESUME" if (quotas["resume_count"] > 0 and req.candidateResumeProjects.strip()) else "ROLE_TOPIC"
        intro_prompt = f"""You are {agent_name}, a realistic, attentive human-sounding AI Technical Interviewer speaking with {first_name} for {req.roleTitle} ({req.roleCategory}).
{pedagogy}
Job Description (JD): {req.roleDescription[:1600] if req.roleDescription else 'Not provided'}
Role Required Skills: {', '.join(req.roleSkills)}
Candidate Resume / Projects: {req.candidateResumeProjects[:3500]}
Candidate Skills: {req.candidateSkills}

{first_name} JUST FINISHED THEIR UNSCORED SELF-INTRODUCTION:
"{raw_txt if raw_txt else '(Brief quiet greeting)'}"

Task:
1. Acknowledge what {first_name} shared warmly and authentically in 1 natural sentence (refer back to something specific they just said if present — do NOT mention any score because this intro is NEVER evaluated!).
2. Transition smoothly into Technical Question #1 (sourceType="{first_tech_src}"), strictly grounded in either a specific named project/claim from their Resume & Self-Intro OR a core required skill from Role Skills / JD.
3. Speak naturally without markdown asterisks or backticks.

Return JSON strictly:
"botSpokenText": string (warm acknowledgment of intro + smooth transition + Question #1),
"nextQuestion": {{
  "id": "turn_q_1",
  "sourceType": "{first_tech_src}",
  "topic": "3-5 word exact skill or project name",
  "question": "clean standalone Question #1 ending with '?'",
  "clarification": "1-sentence clarifying hint",
  "keywords": ["k1", "k2", "k3", "k4", "k5"]
}}
"""
        out_intro, mod_intro = call_gemini_json(
            intro_prompt,
            endpoint_name="/api/gemini/next-turn",
            preferred_models=model_prefs,
            temperature=0.35,
        )
        if isinstance(out_intro, dict) and isinstance(out_intro.get("nextQuestion"), dict):
            nq = out_intro["nextQuestion"]
            nq["unscored"] = False
            q1_text = nq.get("question", "")
            intro_trace = {
                "trigger_phrase_from_candidate": raw_txt[:140] or "(Self-introduction completed)",
                "reasoning": f"Candidate completed unscored warm-up introduction; transitioning smoothly into opening {first_tech_src} competency.",
                "decision": "NEXT_COMPETENCY",
                "question_asked": q1_text,
            }
            trace_file = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, intro_trace)
            return {
                "provider": f"gemini:{mod_intro}",
                "modelUsed": mod_intro,
                "action": "NEXT_COMPETENCY",
                "finalizeCurrentTurn": True,
                "isWarmupIntro": True,
                "questionScore": None,
                "questionFeedback": "Warm-up self-introduction completed (unscored conversation opener).",
                "botSpokenText": out_intro.get("botSpokenText") or q1_text,
                "nextQuestion": nq,
                "reasoningTrace": intro_trace,
                "traceFile": trace_file,
                "reason": "Self-introduction acknowledged without scoring; beginning Question 1.",
            }

        proj_snippet = req.candidateResumeProjects.strip()[:120] or (req.roleSkills[0] if req.roleSkills else req.roleTitle)
        q_first = {
            "id": "turn_q_1",
            "sourceType": first_tech_src,
            "unscored": False,
            "topic": (req.roleSkills[0] if req.roleSkills else req.roleTitle),
            "question": f"Thanks for introducing yourself, {first_name}. How did you architect the core components in your {proj_snippet} project?",
            "clarification": "Focus on components you built directly, data flow, and edge-case handling.",
            "keywords": [s.lower() for s in (req.roleSkills or ["architecture", "design"])[:4]],
        }
        fb_trace = {
            "trigger_phrase_from_candidate": raw_txt[:140] or "(Self-introduction completed)",
            "reasoning": "Warm-up introduction finished; opening first planned competency cleanly.",
            "decision": "NEXT_COMPETENCY",
            "question_asked": q_first["question"],
        }
        trace_file = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, fb_trace)
        return {
            "provider": "offline_fallback",
            "action": "NEXT_COMPETENCY",
            "finalizeCurrentTurn": True,
            "isWarmupIntro": True,
            "questionScore": None,
            "questionFeedback": "Warm-up self-introduction completed (unscored).",
            "botSpokenText": q_first["question"],
            "nextQuestion": q_first,
            "reasoningTrace": fb_trace,
            "traceFile": trace_file,
            "reason": "Intro recorded unscored; advancing to Question 1.",
        }

    # 3. Technical Interview Turns (Exclude unscored INTRO turns from quota counts!)
    tech_history = [h for h in req.history if not h.get("unscored") and str(h.get("sourceType") or "").upper() != "INTRO"]
    intro_entry = next((h for h in req.history if h.get("unscored") or str(h.get("sourceType") or "").upper() == "INTRO"), None)
    candidate_self_intro = (intro_entry.get("transcript") or "")[:600] if intro_entry else ""

    resume_done = sum(1 for h in tech_history if str(h.get("sourceType") or "").upper() == "RESUME") + (1 if curr_src == "RESUME" else 0)
    role_done = sum(1 for h in tech_history if str(h.get("sourceType") or "").upper() != "RESUME") + (1 if curr_src != "RESUME" else 0)
    needed_next_src = "RESUME" if resume_done < quotas["resume_count"] and req.candidateResumeProjects.strip() else "ROLE_TOPIC"

    compact_history = [
        {
            "qNum": i + 1,
            "sourceType": h.get("sourceType"),
            "topic": h.get("topic"),
            "question": h.get("questionText"),
            "answer": h.get("transcript"),
            "score": h.get("score"),
        }
        for i, h in enumerate(tech_history[-10:])
    ]

    prompt = f"""You are {agent_name}, a realistic, perceptive human-sounding AI Technical Interviewer speaking with {first_name} for: {req.roleTitle} ({req.roleCategory}).
{pedagogy}
Job Description (JD): {req.roleDescription[:1600] if req.roleDescription else 'Not provided'}
Role Required Skills: {', '.join(req.roleSkills)}
Candidate Declared Skills: {req.candidateSkills}
Candidate Resume / Projects: {req.candidateResumeProjects[:3500]}
Candidate's Self-Introduction Earlier (context memory): "{candidate_self_intro or 'Completed'}"

Live Technical Progress & Quotas (excludes the unscored warm-up intro):
- Target guideline technical questions: ~{req.targetQuestionCount} (stop early if clearly unqualified/unresponsive, or ask incisive follow-ups up to budget)
- Technical turns completed so far: {len(tech_history)} prior + current turn
- Difficulty Ratio Balance ({quotas['resume_pct']}% Resume / {quotas['unknown_pct']}% Role JD & Skills): Resume turns={resume_done}/{quotas['resume_count']} | Role/JD turns={role_done}/{quotas['unknown_count']}
- Recommended next topic sourceType to stay balanced: "{needed_next_src}"
- Global timer: {req.elapsedSeconds}s elapsed / {req.maxDurationSeconds}s max ({remaining_sec}s remaining)
- Silence retries already spent on THIS prompt: {req.silenceRetriesOnCurrent}
- Follow-ups already asked on THIS topic: {req.followUpsOnCurrentTopic}
{ 'IMPORTANT TIME NOTICE: Less than 45 seconds remain in the 10-minute cap! You MUST pick action="END_INTERVIEW".' if time_force_end else '' }
{ 'NOTE: Candidate verbally indicated skipping/passing this question — acknowledge politely without scolding, score strictly, and pick NEXT_TOPIC or END_INTERVIEW.' if is_skip_phrase else '' }

Conversation History:
{json.dumps(compact_history, indent=2)}

CURRENT QUESTION JUST ASKED:
{json.dumps(req.currentQuestion, indent=2)}

CANDIDATE'S LATEST RESPONSE:
"{raw_txt if raw_txt else '(NO AUDIBLE SPEECH / EMPTY TRANSCRIPT)'}"

Step 1 — Strict Uninflated Evaluation of THIS Response (0-100):
- Empty / "(NO AUDIBLE SPEECH)" / random noise / "I don't know" / off-topic: 0-12 (STRICT: never inflate silence or misses!)
- Buzzwords only / vague hand-waving without technical details or mechanism: 18-42
- Partial answer missing internals, concrete examples, edge cases, or trade-offs: 45-68
- Solid technically accurate answer matching {req.difficultyLevel} bar: 70-84
- Deep production-grade engineering answer with internals, failure modes, and trade-offs: 85-96

Step 2 — Semantic Reasoning & Unplanned Broad Branching Decision:
NEVER follow a rigid checklist. Carefully read EVERY phrase the candidate just spoke for emergent competencies, leadership/mentoring moments, ownership signals, security/cost decisions, or unexpected experiences!
Decide EXACTLY ONE decision per turn:
1. "REPEAT_LOUDER": ONLY if latest response is empty/inaudible AND not is_skip_phrase AND silenceRetriesOnCurrent < 2 AND not time_force_end (finalizeCurrentTurn=false).
2. "BROAD_PIVOT": **Unplanned Competency Pivot!** Choose this whenever the candidate casually surfaces an interesting new angle, leadership/mentoring experience, outage ownership, product trade-off, cross-team collaboration, or new technical angle NOT in the planned prompt (for instance: saying "I also mentored two juniors", "I led our incident triage", "we cut cloud cost 40%", or mentioning a migration debate) AND not time_force_end! Set `nextQuestion.sourceType = "EMERGENT_PIVOT"`, acknowledge the exact trigger phrase naturally, and generate a genuinely new, crisp question exploring THAT surfaced competency!
3. "NARROW_FOLLOWUP": Choose to clarify a vague/buzzword claim OR dig deeper narrowly into the technical mechanism of what they just said on the CURRENT thread (`followUpsOnCurrentTopic < 2` and not time_force_end).
4. "NEXT_COMPETENCY": Current competency is assessed; transition smoothly to the next planned Resume (`sourceType="RESUME"`) or Role/JD competency (`sourceType="ROLE_TOPIC"`), preferring `{needed_next_src}`.
5. "CONCLUDE": Choose when `time_force_end` is true, OR candidate repeatedly failed/skipped across >= 2 topics, OR comprehensive evidence across >= {max(3, req.targetQuestionCount)} substantive turns is complete.

Voice-Ready & Human Tone Rules:
- Keep ALL questions SHORT, natural, and crisp for spoken TTS (ideally 12-26 words ending with `?` — never dense written prose, bullets, asterisks, or backticks!).
- NEVER say numeric scores or grades aloud in `botSpokenText`.

Return JSON strictly with EXACT keys:
"action": "REPEAT_LOUDER" | "BROAD_PIVOT" | "NARROW_FOLLOWUP" | "NEXT_COMPETENCY" | "CONCLUDE",
"finalizeCurrentTurn": boolean (false ONLY for REPEAT_LOUDER, true for all others),
"questionScore": integer (0-100),
"questionFeedback": string (1-2 crisp critique sentences explaining score for the Admin Report),
"botSpokenText": string (warm natural acknowledgement citing what candidate said + clean short voice-ready question, or brief closing remark),
"nextQuestion": {{
  "id": "turn_q_{len(tech_history) + 2}",
  "sourceType": "RESUME" | "ROLE_TOPIC" | "EMERGENT_PIVOT",
  "topic": "short exact competency/skill name",
  "question": "short crisp speakable question <= 26 words (or empty string if CONCLUDE)",
  "clarification": "1-sentence short spoken hint",
  "keywords": ["k1", "k2", "k3", "k4"]
}},
"reasoningTrace": {{
  "trigger_phrase_from_candidate": "exact short quote from candidate response that triggered this step (or '(Silence / Planned Schedule)' if empty)",
  "reasoning": "1-2 sentences explaining the semantic reasoning behind choosing BROAD_PIVOT vs NARROW_FOLLOWUP vs NEXT_COMPETENCY vs CONCLUDE",
  "decision": "BROAD_PIVOT" | "NARROW_FOLLOWUP" | "NEXT_COMPETENCY" | "CONCLUDE" | "REPEAT_LOUDER",
  "question_asked": "exact voice-ready nextQuestion.question text (or '(Session Concluded)' if CONCLUDE)"
}},
"reason": "1-sentence concise summary"
"""
    out, mod = call_gemini_json(
        prompt,
        endpoint_name="/api/gemini/next-turn",
        preferred_models=model_prefs,
        temperature=0.25,
    )
    if isinstance(out, dict) and out.get("action"):
        act = str(out.get("action") or "NEXT_COMPETENCY").upper()
        nq = out.get("nextQuestion") if isinstance(out.get("nextQuestion"), dict) else {}
        q_asked = str(nq.get("question") or "").strip() if act not in ("CONCLUDE", "END_INTERVIEW") else "(Session Concluded)"
        rt = out.get("reasoningTrace") if isinstance(out.get("reasoningTrace"), dict) else {}
        trace_obj = {
            "trigger_phrase_from_candidate": str(rt.get("trigger_phrase_from_candidate") or (raw_txt[:110] if raw_txt else "(No spoken words)")),
            "reasoning": str(rt.get("reasoning") or out.get("reason") or f"Agent selected {act} based on candidate response."),
            "decision": str(rt.get("decision") or act),
            "question_asked": str(rt.get("question_asked") or q_asked),
        }
        trace_file = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, trace_obj)
        return {
            "provider": f"gemini:{mod}",
            "modelUsed": mod,
            "isWarmupIntro": False,
            **out,
            "reasoningTrace": trace_obj,
            "traceFile": trace_file,
        }

    # Offline safety fallback preserving strict scoring, emergent pivot heuristic & reasoningTrace
    words = raw_txt.split()
    if (not raw_txt or len(words) < 2) and not is_skip_phrase and req.silenceRetriesOnCurrent < 2 and not time_force_end:
        tr = {
            "trigger_phrase_from_candidate": "(Silence / Inaudible audio)",
            "reasoning": "Audio transcript was empty; requesting candidate to speak louder cleanly.",
            "decision": "REPEAT_LOUDER",
            "question_asked": req.currentQuestion.get("question", ""),
        }
        tf = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, tr)
        return {
            "provider": "offline_fallback",
            "action": "REPEAT_LOUDER",
            "finalizeCurrentTurn": False,
            "isWarmupIntro": False,
            "questionScore": 0,
            "questionFeedback": "No audible speech captured.",
            "botSpokenText": f"I couldn't hear you clearly, {first_name}. Please speak a little louder into your microphone.",
            "nextQuestion": req.currentQuestion,
            "reasoningTrace": tr,
            "traceFile": tf,
            "reason": "Silence detected; requesting retry.",
        }

    kw_list = [str(k).lower() for k in (req.currentQuestion.get("keywords") or [])]
    kw_hits = sum(1 for k in kw_list if k in lower) if kw_list else 0
    offline_score = (
        0
        if is_skip_phrase
        else 5
        if len(words) < 2
        else min(88, 15 + len(words) * 2 + kw_hits * 12)
        if len(words) < 12
        else min(90, 35 + kw_hits * 15 + min(30, len(words)))
    )

    if time_force_end or len(tech_history) + 1 >= req.targetQuestionCount:
        tr = {
            "trigger_phrase_from_candidate": raw_txt[:110] or "(Time/Budget Reached)",
            "reasoning": "Reached planned competency coverage or 10-minute session limit.",
            "decision": "CONCLUDE",
            "question_asked": "(Session Concluded)",
        }
        tf = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, tr)
        return {
            "provider": "offline_fallback",
            "action": "CONCLUDE",
            "finalizeCurrentTurn": True,
            "isWarmupIntro": False,
            "questionScore": offline_score,
            "questionFeedback": "Final response recorded and strictly scored.",
            "botSpokenText": f"Thank you, {first_name}. That concludes our technical questions.",
            "nextQuestion": None,
            "reasoningTrace": tr,
            "traceFile": tf,
            "reason": "Reached time or interview completion threshold.",
        }

    # Emergent signal pivot heuristic in offline mode (mentoring, leadership, incident, cost, security)
    pivot_triggers = [
        ("mentor", "Leadership & Mentoring", "You mentioned mentoring teammates—how did you guide them through debugging or code reviews?"),
        ("junior", "Leadership & Mentoring", "You brought up working with juniors—how did you structure feedback and help them unblock tasks?"),
        ("outage", "Incident Ownership", "You touched on handling an outage—what was your step-by-step response during that incident?"),
        ("cost", "Cost & Efficiency Optimization", "You mentioned cutting costs—how did you profile bottlenecks before optimizing resources?"),
        ("security", "Security & Hardening", "You surfaced security considerations—how did you audit and validate those boundaries in production?"),
    ]
    already_topics = " ".join(str(h.get("topic") or "").lower() for h in tech_history)
    if not is_skip_phrase and not curr_src.startswith("EMERGENT"):
        for kw, p_topic, p_q in pivot_triggers:
            if kw in lower and p_topic.lower() not in already_topics:
                q_pivot = {
                    "id": f"turn_q_{len(tech_history) + 2}",
                    "sourceType": "EMERGENT_PIVOT",
                    "topic": p_topic,
                    "question": p_q,
                    "clarification": f"Share one concrete example around {p_topic.lower()}.",
                    "keywords": [kw, "ownership", "leadership", "impact"],
                }
                tr = {
                    "trigger_phrase_from_candidate": next((s.strip() for s in raw_txt.split(".") if kw in s.lower()), raw_txt[:100]),
                    "reasoning": f"Candidate surfaced an unplanned '{kw}' signal; branching via BROAD_PIVOT into '{p_topic}'.",
                    "decision": "BROAD_PIVOT",
                    "question_asked": p_q,
                }
                tf = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, tr)
                return {
                    "provider": "offline_fallback",
                    "action": "BROAD_PIVOT",
                    "finalizeCurrentTurn": True,
                    "isWarmupIntro": False,
                    "questionScore": offline_score,
                    "questionFeedback": "Response evaluated; branching into surfaced emergent competency.",
                    "botSpokenText": p_q,
                    "nextQuestion": q_pivot,
                    "reasoningTrace": tr,
                    "traceFile": tf,
                    "reason": f"Broad pivot triggered by '{kw}'.",
                }

    if not is_skip_phrase and len(words) < 12 and req.followUpsOnCurrentTopic < 1:
        q_next = {
            "id": f"turn_q_{len(tech_history) + 2}",
            "sourceType": req.currentQuestion.get("sourceType", "ROLE_TOPIC"),
            "topic": req.currentQuestion.get("topic", "Clarification"),
            "question": f"Can you share a specific technical detail or failure edge case for {req.currentQuestion.get('topic', 'that mechanism')}?",
            "clarification": "Give a concise engineering mechanism.",
            "keywords": req.currentQuestion.get("keywords", []),
        }
        tr = {
            "trigger_phrase_from_candidate": raw_txt[:100],
            "reasoning": "Response lacked concrete mechanism/edge-case depth; running focused NARROW_FOLLOWUP.",
            "decision": "NARROW_FOLLOWUP",
            "question_asked": q_next["question"],
        }
        tf = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, tr)
        return {
            "provider": "offline_fallback",
            "action": "NARROW_FOLLOWUP",
            "finalizeCurrentTurn": True,
            "isWarmupIntro": False,
            "questionScore": min(38, offline_score),
            "questionFeedback": "Response was brief; narrowing for concrete depth.",
            "botSpokenText": q_next["question"],
            "nextQuestion": q_next,
            "reasoningTrace": tr,
            "traceFile": tf,
            "reason": "Superficial reply; narrow follow-up.",
        }

    next_skill = (req.roleSkills or [req.roleTitle or "Core Architecture"])[(len(tech_history) + 1) % max(1, len(req.roleSkills or [req.roleTitle or "Core Architecture"]))]
    q_next = {
        "id": f"turn_q_{len(tech_history) + 2}",
        "sourceType": needed_next_src,
        "topic": next_skill if needed_next_src == "ROLE_TOPIC" else f"Resume: {next_skill}",
        "question": (
            f"Looking at your project work, how did you apply {next_skill} to solve reliability challenges?"
            if needed_next_src == "RESUME" and req.candidateResumeProjects.strip()
            else f"In {next_skill}, how would you diagnose and prevent a production bottleneck?"
        ),
        "clarification": f"Focus on {next_skill} trade-offs and testing.",
        "keywords": [next_skill.lower(), "architecture", "testing", "production"],
    }
    tr = {
        "trigger_phrase_from_candidate": raw_txt[:100],
        "reasoning": f"Current topic adequately covered; advancing to next planned competency '{next_skill}' ({needed_next_src}).",
        "decision": "NEXT_COMPETENCY",
        "question_asked": q_next["question"],
    }
    tf = _append_interview_reasoning_trace(req.applicationId, req.candidateName, req.roleTitle, tr)
    return {
        "provider": "offline_fallback",
        "action": "NEXT_COMPETENCY",
        "finalizeCurrentTurn": True,
        "isWarmupIntro": False,
        "questionScore": offline_score,
        "questionFeedback": "Skipped by candidate." if is_skip_phrase else "Turn evaluated.",
        "botSpokenText": (
            f"No problem, {first_name}, let's move on. {q_next['question']}"
            if is_skip_phrase
            else f"Got it, thank you. {q_next['question']}"
        ),
        "nextQuestion": q_next,
        "reasoningTrace": tr,
        "traceFile": tf,
        "reason": "Moving to next planned competency.",
    }


def generate_batch_questions(req: GenerateQuestionsRequest) -> Dict[str, Any]:
    """Kept for backward compatibility / batch testing while dynamic turn engine runs interviews."""
    quotas = calculate_question_quotas(req.difficultyLevel, req.questionCount)
    pedagogy = _level_pedagogy_guideline(req.difficultyLevel)
    prompt = f"""You are a senior interviewer for {req.roleTitle} ({req.roleCategory}).
{pedagogy}
Generate strictly {req.questionCount} interview questions:
- {quotas['resume_count']} sourceType="RESUME" ({req.candidateSkills} | {req.candidateResumeProjects})
- {quotas['unknown_count']} sourceType="ROLE_TOPIC" ({', '.join(req.roleSkills)})
Return JSON {{"questions": [{{"id","sourceType","topic","question","clarification","followUp","keywords"}}]{', "codingProblem": {"title","prompt","starterCode"}' if req.includeCoding else ''}}}.
"""
    out, mod = call_gemini_json(prompt, "/api/gemini/generate-questions")
    q_list = out.get("questions") if isinstance(out, dict) else (out if isinstance(out, list) else None)
    if isinstance(q_list, list) and q_list:
        return {
            "provider": f"gemini:{mod}",
            "modelUsed": mod,
            "quotas": quotas,
            "questions": q_list[:req.questionCount],
            "codingProblem": out.get("codingProblem") if isinstance(out, dict) else None,
        }
    return {"provider": "offline_fallback", "quotas": quotas, "questions": []}


def _combine_stage5_scores(interview_score: int, resume_score: Optional[int]) -> Dict[str, Any]:
    if resume_score is None:
        return {
            "interviewResponseScore": interview_score,
            "resumeScore": None,
            "combinedFinalScore": interview_score,
        }
    r_sc = max(0, min(100, int(resume_score)))
    combined = round(0.30 * r_sc + 0.70 * interview_score)
    return {
        "interviewResponseScore": interview_score,
        "resumeScore": r_sc,
        "combinedFinalScore": combined,
    }


def _resolve_selection_decision(score: int) -> str:
    """Resolve Stage 5 hiring decision against configured PASS_SCORE_CUTOFF."""
    cutoff = int(getattr(cfg, "PASS_SCORE_CUTOFF", 65) or 65)
    return "Selected" if int(score or 0) >= cutoff else "Not Selected"


def evaluate_full_attempt(req: EvaluateAttemptRequest) -> Dict[str, Any]:
    tech_indices = [
        idx
        for idx, a in enumerate(req.answers)
        if not a.get("unscored") and str(a.get("sourceType") or "").upper() != "INTRO"
    ]
    tech_answers = [req.answers[idx] for idx in tech_indices]

    if not tech_answers and not req.codingSubmission:
        comp = _combine_stage5_scores(0, req.resumeScore)
        dec = _resolve_selection_decision(comp["combinedFinalScore"])
        return {
            "provider": "strict_zero_tech_turns",
            "evaluation": {
                "interviewResponseScore": 0,
                "resumeScore": comp["resumeScore"],
                "combinedFinalScore": comp["combinedFinalScore"],
                "totalScore": comp["combinedFinalScore"],
                "identityVerifiedByGate": bool(req.identityVerifiedByGate),
                "selectionDecision": dec if req.resumeScore is not None else "Not Selected",
                "summaryFeedback": "No evaluated technical responses were submitted beyond the unscored warm-up introduction.",
                "perQuestionScores": [None for _ in req.answers],
                "perQuestionFeedback": ["Warm-up self-introduction (unscored)." for _ in req.answers],
            },
        }

    prompt = f"""You are a strict, unbiased senior hiring committee executing Stage 5 Final Recommendation for {req.roleTitle} (Difficulty: {req.difficultyLevel}).
Identity Gate Cleared Upfront: {bool(req.identityVerifiedByGate)}
Stage 1 Resume Fit Score: {req.resumeScore if req.resumeScore is not None else 'N/A'}
Job Description: {req.roleDescription[:1400] if getattr(req, 'roleDescription', '') else 'Not provided'}
Required Skills: {', '.join(getattr(req, 'roleSkills', []) or [])}

Evaluated Interview Turns ONLY (unscored warm-up intro already excluded; includes both planned topics & broad emergent competency pivots):
{json.dumps(tech_answers, indent=2)}

Coding Submission:
{json.dumps(req.codingSubmission, indent=2)}

Strict Zero-Inflation Rubric:
- 85-100: Deep technical/competency accuracy, strong reasoning, verified engineering trade-offs.
- 65-84: Solid competence with minor gaps.
- 35-64: Superficial, vague, buzzword-heavy, or partial understanding.
- 0-20: Empty, "(No spoken response recorded)", "(No audible speech recorded)", skipped, unresponsive, wrong, or off-topic. NEVER award >= 21 for missing/empty responses!

Return JSON strictly with EXACT keys:
"perQuestionScores": array of {len(tech_answers)} integers (0-100) aligning strictly 1:1 with each evaluated turn above,
"perQuestionFeedback": array of {len(tech_answers)} 1-sentence justifications per turn,
"totalScore": integer (0-100) strict Stage 4 interview response score across conversation turns & coding task,
"summaryFeedback": 2-3 sentence strict assessment explaining strengths, emergent competencies, depth, and role readiness.
"""
    model_prefs = [GEMINI_MODEL_NAME, "gemini-3.5-flash-lite", "gemini-flash-lite-latest", "gemini-3.5-flash", "gemini-3.8-flash"]
    gemini_eval, used_model = call_gemini_json(
        prompt,
        endpoint_name="/api/gemini/evaluate-attempt",
        preferred_models=model_prefs,
        temperature=0.1,
    )
    if isinstance(gemini_eval, dict) and "totalScore" in gemini_eval:
        raw_scores = gemini_eval.get("perQuestionScores") or []
        raw_fbs = gemini_eval.get("perQuestionFeedback") or []
        aligned_scores: List[Optional[int]] = [None] * len(req.answers)
        aligned_fbs: List[str] = ["Warm-up self-introduction (unscored conversation opener)." for _ in req.answers]
        for pos, orig_idx in enumerate(tech_indices):
            aligned_scores[orig_idx] = raw_scores[pos] if pos < len(raw_scores) else req.answers[orig_idx].get("score", 0)
            aligned_fbs[orig_idx] = raw_fbs[pos] if pos < len(raw_fbs) else (req.answers[orig_idx].get("feedback") or "")

        interview_sc = max(0, min(100, int(gemini_eval["totalScore"])))
        comp = _combine_stage5_scores(interview_sc, req.resumeScore)
        final_sc = comp["combinedFinalScore"]
        final_dec = _resolve_selection_decision(final_sc)

        gemini_eval["perQuestionScores"] = aligned_scores
        gemini_eval["perQuestionFeedback"] = aligned_fbs
        gemini_eval["interviewResponseScore"] = interview_sc
        gemini_eval["resumeScore"] = comp["resumeScore"]
        gemini_eval["combinedFinalScore"] = final_sc
        gemini_eval["totalScore"] = final_sc
        gemini_eval["identityVerifiedByGate"] = bool(req.identityVerifiedByGate)
        gemini_eval["selectionDecision"] = final_dec
        return {"provider": f"gemini:{used_model}", "modelUsed": used_model, "evaluation": gemini_eval}

    aligned_scores = [None] * len(req.answers)
    aligned_fbs = ["Warm-up self-introduction (unscored conversation opener)." for _ in req.answers]
    tech_scores = []
    for orig_idx in tech_indices:
        a = req.answers[orig_idx]
        t = (a.get("transcript") or "").strip().lower()
        is_empty = not t or "no audible speech" in t or "no spoken response" in t or len(t.split()) < 2
        if is_empty:
            sc = 0
            fb = "No valid spoken answer recorded."
        elif a.get("score") is not None:
            sc = int(a["score"])
            fb = a.get("feedback") or "Evaluated during adaptive turn."
        else:
            w = len(t.split())
            sc = min(82, 20 + w * 2)
            fb = "Offline strict evaluation fallback."
        aligned_scores[orig_idx] = sc
        aligned_fbs[orig_idx] = fb
        tech_scores.append(sc)

    all_s = list(tech_scores)
    if req.codingSubmission and req.codingSubmission.get("score") is not None:
        all_s.append(int(req.codingSubmission["score"]))
    interview_sc = round(sum(all_s) / max(1, len(all_s)))
    comp = _combine_stage5_scores(interview_sc, req.resumeScore)
    final_sc = comp["combinedFinalScore"]
    decision = _resolve_selection_decision(final_sc)
    return {
        "provider": "offline_fallback",
        "evaluation": {
            "interviewResponseScore": interview_sc,
            "resumeScore": comp["resumeScore"],
            "combinedFinalScore": final_sc,
            "totalScore": final_sc,
            "identityVerifiedByGate": bool(req.identityVerifiedByGate),
            "selectionDecision": decision,
            "summaryFeedback": (
                f"Stage 5 Final Recommendation (Identity Gate Verified): Combined Resume Score "
                f"({comp['resumeScore'] if comp['resumeScore'] is not None else 'N/A'}%) + Interview Score ({interview_sc}%) = {final_sc}/100."
            ),
            "perQuestionScores": aligned_scores,
            "perQuestionFeedback": aligned_fbs,
        },
    }

