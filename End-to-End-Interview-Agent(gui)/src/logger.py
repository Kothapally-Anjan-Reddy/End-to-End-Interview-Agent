"""
API Audit Logger (`src/logger.py`).
Automatically saves every Gemini API request and exact raw JSON response inside `api_logs/`.
"""

import json
import threading
from datetime import datetime
from typing import Any, Dict, List, Optional

from src.config import API_LOGS_DIR

_log_lock = threading.Lock()
_log_seq = 0


def _sanitize_for_log(obj: Any) -> Any:
    """Truncates large binary base64 audio/image blobs while keeping all prompts and JSON payloads intact."""
    if isinstance(obj, dict):
        out = {}
        for k, v in obj.items():
            if k in ("data", "audioDataUrl", "liveFrameDataUrl", "referencePhotoDataUrl") and isinstance(v, str) and len(v) > 250:
                out[k] = f"<base64 media payload: {len(v)} chars>"
            else:
                out[k] = _sanitize_for_log(v)
        return out
    if isinstance(obj, list):
        return [_sanitize_for_log(item) for item in obj]
    if isinstance(obj, str) and len(obj) > 20000:
        return obj[:3000] + f"... <truncated {len(obj) - 3000} chars>"
    return obj


def write_api_audit_log(
    endpoint: str,
    model_used: str,
    request_payload: Any,
    raw_response: Any,
    parsed_output: Any,
    latency_sec: float,
    status: str = "SUCCESS",
    error: Optional[str] = None,
) -> Optional[str]:
    global _log_seq
    try:
        with _log_lock:
            _log_seq += 1
            seq_num = _log_seq
        ts = datetime.now()
        safe_ep = endpoint.strip("/").replace("/", "_") or "api"
        fname = f"{ts.strftime('%Y%m%d_%H%M%S')}_{seq_num:04d}_{safe_ep}.json"
        fpath = API_LOGS_DIR / fname
        record = {
            "timestamp": ts.isoformat(),
            "endpoint": endpoint,
            "status": status,
            "model_used": model_used,
            "latency_sec": round(latency_sec, 3),
            "error": error,
            "request_sent": _sanitize_for_log(request_payload),
            "raw_api_response": _sanitize_for_log(raw_response),
            "parsed_output": _sanitize_for_log(parsed_output),
        }
        fpath.write_text(json.dumps(record, indent=2, ensure_ascii=False), encoding="utf-8")
        return fname
    except Exception as e:
        print(f"[AuditLog] Warning writing log: {e}")
        return None


def list_recent_api_logs(limit: int = 40) -> Dict[str, Any]:
    files = sorted(API_LOGS_DIR.glob("*.json"), reverse=True)[:limit]
    items: List[Dict[str, Any]] = []
    for f in files:
        try:
            d = json.loads(f.read_text(encoding="utf-8"))
            items.append({
                "file": f.name,
                "timestamp": d.get("timestamp"),
                "endpoint": d.get("endpoint"),
                "model_used": d.get("model_used"),
                "status": d.get("status"),
                "latency_sec": d.get("latency_sec"),
            })
        except Exception:
            pass
    return {"logsDir": str(API_LOGS_DIR), "count": len(items), "recentLogs": items}

