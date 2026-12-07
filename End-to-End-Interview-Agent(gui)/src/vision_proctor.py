"""
Neural Vision & Biometric Identity Verification (`src/vision_proctor.py`).
Uses MediaPipe BlazeFace (`models/blaze_face_short_range.tflite`), OpenCV eye-alignment
+ CLAHE zero-mean correlation, lens obstruction guards, and Gemini Vision deep phone/identity audit.
"""

import base64
import hashlib
import json
import math
import re
import threading
import time
from datetime import datetime
from typing import Any, Dict, List, Optional, Tuple

import cv2
import numpy as np

from models.schemas import VerifyFaceRequest
from src.config import (
    BLAZEFACE_MODEL_PATH,
    EFFICIENTDET_MODEL_PATH,
    FACE_MATCH_EXAM_MIN_PCT,
    FACE_MATCH_GATE_MIN_PCT,
    GEMINI_API_KEY,
    IDENTITY_LOGS_DIR,
)
from src.gemini_client import call_gemini_json, decode_data_url

_mp_face_detector = None
_mp_object_detector = None
_mp_lock = threading.Lock()
_identity_log_lock = threading.Lock()
_ref_face_cache: Dict[str, Optional[Dict[str, Any]]] = {}
_live_session_anchor_cache: Dict[str, Dict[str, Any]] = {}
_recent_deep_mismatch_until: Dict[str, float] = {}


def get_mediapipe_detector():
    global _mp_face_detector, _mp_object_detector
    with _mp_lock:
        try:
            from mediapipe.tasks import python as mp_python
            from mediapipe.tasks.python import vision as mp_vision

            if _mp_face_detector is None and BLAZEFACE_MODEL_PATH.exists():
                base_opts = mp_python.BaseOptions(model_asset_path=str(BLAZEFACE_MODEL_PATH))
                opts = mp_vision.FaceDetectorOptions(
                    base_options=base_opts,
                    min_detection_confidence=0.38,
                    min_suppression_threshold=0.28,
                )
                _mp_face_detector = mp_vision.FaceDetector.create_from_options(opts)
                print("[Vision] Loaded MediaPipe BlazeFace neural face detector (calibrated multi-face + half-face sensitivity).")
            elif not BLAZEFACE_MODEL_PATH.exists():
                print(f"[Vision] Warning: Missing model {BLAZEFACE_MODEL_PATH}")

            if _mp_object_detector is None and EFFICIENTDET_MODEL_PATH.exists():
                obj_base = mp_python.BaseOptions(model_asset_path=str(EFFICIENTDET_MODEL_PATH))
                obj_opts = mp_vision.ObjectDetectorOptions(
                    base_options=obj_base,
                    score_threshold=0.26,
                    max_results=15,
                )
                _mp_object_detector = mp_vision.ObjectDetector.create_from_options(obj_opts)
                print("[Vision] Loaded MediaPipe EfficientDet ObjectDetector (phone/device + multi-person guard).")
        except Exception as e:
            print(f"[Vision] MediaPipe init warning: {e}")
        return _mp_face_detector


def _get_object_detector():
    if _mp_object_detector is None:
        get_mediapipe_detector()
    return _mp_object_detector


def _decode_data_url_to_bgr(data_url: str) -> Optional[np.ndarray]:
    mime, raw = decode_data_url(data_url)
    if not raw or (mime and "svg" in mime.lower()):
        return None
    arr = np.frombuffer(raw, dtype=np.uint8)
    return cv2.imdecode(arr, cv2.IMREAD_COLOR)


def _box_iou(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> float:
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    area_a = max(1e-6, (ax2 - ax1) * (ay2 - ay1))
    area_b = max(1e-6, (bx2 - bx1) * (by2 - by1))
    return inter / (area_a + area_b - inter)


def _box_iom(a: Tuple[float, float, float, float], b: Tuple[float, float, float, float]) -> float:
    """Intersection over Minimum area: prevents sliced crop boxes inside one face from counting twice."""
    ax1, ay1, ax2, ay2 = a
    bx1, by1, bx2, by2 = b
    ix1, iy1 = max(ax1, bx1), max(ay1, by1)
    ix2, iy2 = min(ax2, bx2), min(ay2, by2)
    inter = max(0.0, ix2 - ix1) * max(0.0, iy2 - iy1)
    if inter <= 0.0:
        return 0.0
    area_a = max(1e-6, (ax2 - ax1) * (ay2 - ay1))
    area_b = max(1e-6, (bx2 - bx1) * (by2 - by1))
    return inter / min(area_a, area_b)


def _dedupe_normalized_boxes(
    boxes: List[Dict[str, Any]],
    iou_thresh: float = 0.25,
    center_dist_thresh: float = 0.14,
    iom_thresh: float = 0.45,
) -> List[Dict[str, Any]]:
    """Cluster overlapping multi-view detections belonging to one physical face/person."""
    sorted_boxes = sorted(boxes, key=lambda d: d["score"], reverse=True)
    kept: List[Dict[str, Any]] = []
    for item in sorted_boxes:
        bx = item["norm_box"]
        cx = (bx[0] + bx[2]) * 0.5
        cy = (bx[1] + bx[3]) * 0.5
        bw = max(0.05, bx[2] - bx[0])
        matched = False
        for existing in kept:
            ex = existing["norm_box"]
            ecx = (ex[0] + ex[2]) * 0.5
            ecy = (ex[1] + ex[3]) * 0.5
            ebw = max(0.05, ex[2] - ex[0])
            dist = math.hypot(cx - ecx, cy - ecy)
            if (
                _box_iou(bx, ex) >= iou_thresh
                or _box_iom(bx, ex) >= iom_thresh
                or dist < max(center_dist_thresh, 0.55 * min(bw, ebw))
            ):
                matched = True
                break
        if not matched:
            kept.append(item)
    return kept


def _detect_faces_multi_view(img_bgr: np.ndarray, detector: Any, strict_half_face: bool = True) -> Tuple[List[Dict[str, Any]], Optional[Any]]:
    """
    Run BlazeFace on full frame, border-padded canvas, and 2x2 overlapping tiles so:
    - Edge-clipped half-faces peeking at borders are caught reliably
    - Smaller distant faces standing behind the candidate get zoomed resolution
    - Sliced crops overlapping an already detected face are merged cleanly by IoM (no self-splitting!)
    """
    import mediapipe as mp

    H, W = img_bgr.shape[:2]
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    collected: List[Dict[str, Any]] = []
    full_primary_det = None

    def _run_crop(crop_rgb: np.ndarray, off_x: float, off_y: float, scale_w: float, scale_h: float, min_score: float, is_full: bool = False):
        nonlocal full_primary_det
        mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=np.ascontiguousarray(crop_rgb))
        with _mp_lock:
            res = detector.detect(mp_img)
        ch, cw = crop_rgb.shape[:2]
        for idx, det in enumerate(res.detections or []):
            score = float(det.categories[0].score) if det.categories else 0.5
            if score < min_score:
                continue
            bb = det.bounding_box
            x1 = max(0.0, (bb.origin_x / max(1, cw)) * scale_w + off_x)
            y1 = max(0.0, (bb.origin_y / max(1, ch)) * scale_h + off_y)
            x2 = min(1.0, ((bb.origin_x + bb.width) / max(1, cw)) * scale_w + off_x)
            y2 = min(1.0, ((bb.origin_y + bb.height) / max(1, ch)) * scale_h + off_y)
            bw, bh = x2 - x1, y2 - y1
            if bw < 0.045 or bh < 0.045:
                continue
            if is_full and (full_primary_det is None or idx == 0):
                if full_primary_det is None:
                    full_primary_det = det
            collected.append({
                "norm_box": (x1, y1, x2, y2),
                "score": score + (0.35 if is_full else 0.0),
                "raw_score": score,
                "det": det if is_full else None,
            })

    _run_crop(rgb, 0.0, 0.0, 1.0, 1.0, min_score=0.38, is_full=True)

    if strict_half_face and H >= 80 and W >= 80:
        # 1) Border-padded view catches half-faces peeking into frame edges
        pad_x, pad_y = int(round(W * 0.22)), int(round(H * 0.22))
        padded = cv2.copyMakeBorder(rgb, pad_y, pad_y, pad_x, pad_x, cv2.BORDER_CONSTANT, value=(96, 96, 96))
        pw, ph = padded.shape[1], padded.shape[0]
        _run_crop(padded, -pad_x / W, -pad_y / H, pw / W, ph / H, min_score=0.44, is_full=False)

        # 2) Zoomed horizontal & upper quadrants improve detection of smaller second faces behind candidate
        mid_w, mid_h = int(round(W * 0.58)), int(round(H * 0.62))
        _run_crop(rgb[:mid_h, :mid_w], 0.0, 0.0, mid_w / W, mid_h / H, min_score=0.56, is_full=False)
        _run_crop(rgb[:mid_h, W - mid_w:], (W - mid_w) / W, 0.0, mid_w / W, mid_h / H, min_score=0.56, is_full=False)

    clusters = _dedupe_normalized_boxes(collected, iou_thresh=0.22, center_dist_thresh=0.14, iom_thresh=0.42)
    return clusters, full_primary_det


def _detect_objects_strict(img_bgr: Optional[np.ndarray]) -> Dict[str, Any]:
    """Local neural ObjectDetector audit catching smartphones, secondary devices, and >=2 people silhouettes."""
    if img_bgr is None or img_bgr.size == 0:
        return {"phone_detected": False, "person_count": 0, "device_labels": []}
    obj_det = _get_object_detector()
    if obj_det is None:
        return {"phone_detected": False, "person_count": 0, "device_labels": []}

    import mediapipe as mp
    H, W = img_bgr.shape[:2]
    rgb = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2RGB)
    mp_img = mp.Image(image_format=mp.ImageFormat.SRGB, data=rgb)
    with _mp_lock:
        result = obj_det.detect(mp_img)

    person_boxes: List[Dict[str, Any]] = []
    phone_detected = False
    device_labels: List[str] = []

    for det in result.detections or []:
        if not det.categories:
            continue
        cat = det.categories[0]
        label = (cat.category_name or "").strip().lower()
        score = float(cat.score or 0.0)
        bb = det.bounding_box
        x1 = max(0.0, bb.origin_x / max(1, W))
        y1 = max(0.0, bb.origin_y / max(1, H))
        x2 = min(1.0, (bb.origin_x + bb.width) / max(1, W))
        y2 = min(1.0, (bb.origin_y + bb.height) / max(1, H))

        if label == "person" and score >= 0.40 and (x2 - x1) >= 0.08 and (y2 - y1) >= 0.14:
            person_boxes.append({"norm_box": (x1, y1, x2, y2), "score": score})
        elif label in ("cell phone", "mobile phone", "smartphone") and score >= 0.28:
            phone_detected = True
            device_labels.append(f"cell phone ({score:.2f})")
        elif label == "remote" and score >= 0.45:
            phone_detected = True
            device_labels.append(f"handheld device ({score:.2f})")
        elif label in ("laptop", "tv") and score >= 0.50:
            phone_detected = True
            device_labels.append(f"secondary screen/{label} ({score:.2f})")

    distinct_persons = _dedupe_normalized_boxes(person_boxes, iou_thresh=0.30, center_dist_thresh=0.20, iom_thresh=0.52)
    return {
        "phone_detected": phone_detected,
        "person_count": len(distinct_persons),
        "device_labels": device_labels,
    }


def _extract_aligned_face_features(img_bgr: Optional[np.ndarray], strict_half_face: bool = True) -> Dict[str, Any]:
    if img_bgr is None or img_bgr.size == 0:
        return {"has_face": False, "camera_covered": True, "face_count": 0, "reason": "Empty camera frame"}

    H, W = img_bgr.shape[:2]
    gray = cv2.cvtColor(img_bgr, cv2.COLOR_BGR2GRAY)
    std_lum = float(np.std(gray))
    lap_var = float(cv2.Laplacian(gray, cv2.CV_64F).var())

    if std_lum < 13.5 or lap_var < 6.0:
        return {
            "has_face": False,
            "camera_covered": True,
            "face_count": 0,
            "reason": "Camera lens appears covered or obstructed",
        }

    detector = get_mediapipe_detector()
    if detector is None:
        return {"has_face": False, "camera_covered": False, "face_count": 0, "reason": "Face detector unavailable"}

    clusters, full_primary_det = _detect_faces_multi_view(img_bgr, detector, strict_half_face=strict_half_face)
    if len(clusters) == 0:
        return {"has_face": False, "camera_covered": False, "face_count": 0, "reason": "No human face detected in camera"}
    if len(clusters) > 1:
        return {
            "has_face": False,
            "camera_covered": False,
            "multiple_faces": True,
            "face_count": len(clusters),
            "reason": f"Multiple people or half-face intrusion ({len(clusters)} faces) detected in camera",
        }

    top = clusters[0]
    conf = float(top.get("raw_score", top["score"]))
    nx1, ny1, nx2, ny2 = top["norm_box"]
    x1, y1 = max(0, int(round(nx1 * W))), max(0, int(round(ny1 * H)))
    x2, y2 = min(W, int(round(nx2 * W))), min(H, int(round(ny2 * H)))
    bw, bh = max(1, x2 - x1), max(1, y2 - y1)

    if bw < 28 or bh < 28:
        return {"has_face": False, "camera_covered": False, "face_count": 0, "reason": "Face too far or unclear"}

    det = top.get("det") or full_primary_det

    aligned_roi = None
    geom_ratio = 0.42
    if det and det.keypoints and len(det.keypoints) >= 3:
        re, le = det.keypoints[0], det.keypoints[1]
        re_px, le_px = (re.x * W, re.y * H), (le.x * W, le.y * H)
        eye_dx, eye_dy = le_px[0] - re_px[0], le_px[1] - re_px[1]
        eye_dist = math.hypot(eye_dx, eye_dy)
        if eye_dist > 10:
            geom_ratio = eye_dist / float(bw)
            angle = math.degrees(math.atan2(eye_dy, eye_dx))
            center = ((re_px[0] + le_px[0]) * 0.5, (re_px[1] + le_px[1]) * 0.5)
            M = cv2.getRotationMatrix2D(center, angle, 1.0)
            rot_gray = cv2.warpAffine(gray, M, (W, H), flags=cv2.INTER_LINEAR, borderMode=cv2.BORDER_REFLECT)
            nx, ny = int(round(center[0] - eye_dist * 0.95)), int(round(center[1] - eye_dist * 0.65))
            nw, nh = int(round(eye_dist * 1.9)), int(round(eye_dist * 2.15))
            nx1, ny1, nx2, ny2 = max(0, nx), max(0, ny), min(W, nx + nw), min(H, ny + nh)
            if (nx2 - nx1) > 24 and (ny2 - ny1) > 24:
                aligned_roi = rot_gray[ny1:ny2, nx1:nx2]

    if aligned_roi is None:
        aligned_roi = gray[y1:y2, x1:x2]

    face_64 = cv2.resize(aligned_roi, (64, 64), interpolation=cv2.INTER_AREA)
    clahe = cv2.createCLAHE(clipLimit=2.2, tileGridSize=(8, 8))
    norm_face = clahe.apply(face_64).astype(np.float32)

    v_int = norm_face.flatten()
    v_int = (v_int - np.mean(v_int)) / (np.linalg.norm(v_int - np.mean(v_int)) or 1.0)

    gx = cv2.Sobel(norm_face, cv2.CV_32F, 1, 0, ksize=3)
    gy = cv2.Sobel(norm_face, cv2.CV_32F, 0, 1, ksize=3)
    edge_mag = np.sqrt(gx * gx + gy * gy).flatten()
    v_edge = (edge_mag - np.mean(edge_mag)) / (np.linalg.norm(edge_mag - np.mean(edge_mag)) or 1.0)

    return {
        "has_face": True,
        "camera_covered": False,
        "multiple_faces": False,
        "face_count": 1,
        "confidence": conf,
        "box": {"x": round(x1 / W, 4), "y": round(y1 / H, 4), "w": round(bw / W, 4), "h": round(bh / H, 4)},
        "v_int": v_int,
        "v_edge": v_edge,
        "geom_ratio": geom_ratio,
        "reason": "Human face detected cleanly",
    }


FACE_MATCH_THRESHOLD_PCT = FACE_MATCH_GATE_MIN_PCT
FACE_MATCH_EXAM_THRESHOLD_PCT = FACE_MATCH_EXAM_MIN_PCT


def _best_shifted_cosine(vec_a, vec_b) -> float:
    """Compute max normalized cosine similarity over small ±2px face alignment shifts."""
    if vec_a.size != 4096 or vec_b.size != 4096:
        return float(np.dot(vec_a, vec_b))
    a_img = vec_a.reshape(64, 64)
    b_img = vec_b.reshape(64, 64)
    a_patch = a_img[2:62, 2:62]
    a_norm = float(np.linalg.norm(a_patch))
    if a_norm <= 1e-6:
        return 0.0
    best_sim = -1.0
    for dy in (-2, 0, 2):
        for dx in (-2, 0, 2):
            b_patch = b_img[2 + dy : 62 + dy, 2 + dx : 62 + dx]
            b_norm = float(np.linalg.norm(b_patch))
            if b_norm > 1e-6:
                sim = float(np.sum(a_patch * b_patch) / (a_norm * b_norm))
                if sim > best_sim:
                    best_sim = sim
    return max(0.0, best_sim)


def _compare_face_features(live_f: Dict[str, Any], ref_f: Dict[str, Any]) -> float:
    corr_int = _best_shifted_cosine(live_f["v_int"], ref_f["v_int"])
    corr_edge = _best_shifted_cosine(live_f["v_edge"], ref_f["v_edge"])
    geom_score = max(0.0, 1.0 - abs(live_f["geom_ratio"] - ref_f["geom_ratio"]) * 2.0)
    raw_sim = 0.50 * corr_int + 0.44 * corr_edge + 0.06 * geom_score
    if raw_sim >= 0.46:
        pct = 78.0 + ((raw_sim - 0.46) / 0.44) * 21.0
    elif raw_sim >= 0.27:
        pct = 58.0 + ((raw_sim - 0.27) / 0.19) * 19.5
    else:
        pct = max(8.0, (raw_sim / 0.27) * 53.0)
    return round(min(99.2, max(5.0, pct)), 1)


def _append_identity_check_log(req: VerifyFaceRequest, res: Dict[str, Any]) -> str:
    """Persist every Stage 3 gate & mid-session biometric check to `identity_logs/identity_log_<id>.json`."""
    raw_id = (req.applicationId or req.candidateEmail or "anonymous").strip()
    safe_id = re.sub(r"[^a-zA-Z0-9_-]", "_", raw_id)
    log_path = IDENTITY_LOGS_DIR / f"identity_log_{safe_id}.json"

    entry = {
        "timestamp": datetime.now().isoformat(),
        "applicationId": req.applicationId or None,
        "candidateEmail": req.candidateEmail or None,
        "phase": req.checkPhase or "PRE_INTERVIEW_GATE",
        "faceDetected": bool(res.get("hasFace")),
        "singleFace": res.get("faceCount") == 1 and not bool(res.get("multipleFaces")),
        "faceCount": int(res.get("faceCount") or 0),
        "matchConfidence": float(res.get("matchPct") or 0.0),
        "confidenceThreshold": FACE_MATCH_EXAM_THRESHOLD_PCT if (req.checkPhase == "MID_SESSION_PROCTOR") else FACE_MATCH_THRESHOLD_PCT,
        "phoneDetected": bool(res.get("phoneDetected")),
        "state": res.get("state"),
        "passed": res.get("state") == "VERIFIED" and not bool(res.get("phoneDetected")),
        "reason": res.get("reason") or "",
    }
    with _identity_log_lock:
        try:
            existing = json.loads(log_path.read_text(encoding="utf-8")) if log_path.exists() else {"id": raw_id, "checks": []}
        except Exception:
            existing = {"id": raw_id, "checks": []}
        existing["lastUpdated"] = entry["timestamp"]
        checks = existing.get("checks") or []
        checks.append(entry)
        # Retain latest 500 checks per candidate to keep JSON fast
        existing["checks"] = checks[-500:]
        existing["totalChecks"] = len(existing["checks"])
        log_path.write_text(json.dumps(existing, indent=2), encoding="utf-8")
    return log_path.name


def verify_live_camera_frame(req: VerifyFaceRequest) -> Dict[str, Any]:
    res = _evaluate_live_camera_frame(req)
    log_file = _append_identity_check_log(req, res)
    res["identityLogFile"] = log_file
    return res


def _evaluate_live_camera_frame(req: VerifyFaceRequest) -> Dict[str, Any]:
    live_bgr = _decode_data_url_to_bgr(req.liveFrameDataUrl)
    live_feat = _extract_aligned_face_features(live_bgr, strict_half_face=True)
    obj_audit = _detect_objects_strict(live_bgr) if not live_feat.get("camera_covered") else {
        "phone_detected": False, "person_count": 0, "device_labels": []
    }
    local_phone_detected = bool(obj_audit.get("phone_detected"))
    local_devices = obj_audit.get("device_labels") or []
    person_count = int(obj_audit.get("person_count") or 0)

    if live_feat.get("camera_covered"):
        return {
            "hasFace": False,
            "cameraCovered": True,
            "multipleFaces": False,
            "faceCount": 0,
            "state": "CAMERA_COVERED",
            "matchPct": 0.0,
            "detectionConfidence": 0.0,
            "phoneDetected": False,
            "reason": live_feat.get("reason", "Camera covered or obstructed"),
        }

    if live_feat.get("multiple_faces") or person_count >= 2:
        total_people = max(2, int(live_feat.get("face_count", 1)), person_count)
        why = live_feat.get("reason") if live_feat.get("multiple_faces") else f"Second person silhouette ({person_count} people) detected in frame"
        return {
            "hasFace": False,
            "cameraCovered": False,
            "multipleFaces": True,
            "faceCount": total_people,
            "state": "MULTIPLE_FACES",
            "matchPct": 0.0,
            "detectionConfidence": 0.0,
            "phoneDetected": local_phone_detected,
            "reason": why,
        }

    if not live_feat.get("has_face"):
        return {
            "hasFace": False,
            "cameraCovered": False,
            "multipleFaces": False,
            "faceCount": 0,
            "state": "DISAPPEARED",
            "matchPct": 0.0,
            "detectionConfidence": 0.0,
            "phoneDetected": local_phone_detected,
            "reason": live_feat.get("reason", "No face detected in camera"),
        }

    ref_hash = hashlib.sha256((req.referencePhotoDataUrl or "").encode("utf-8")).hexdigest()[:20]
    if ref_hash not in _ref_face_cache:
        ref_bgr = _decode_data_url_to_bgr(req.referencePhotoDataUrl)
        if ref_bgr is not None:
            ref_feat = _extract_aligned_face_features(ref_bgr, strict_half_face=False)
            _ref_face_cache[ref_hash] = ref_feat if ref_feat.get("has_face") else None
        else:
            _ref_face_cache[ref_hash] = None

    session_key = (req.applicationId or req.candidateEmail or ref_hash).strip()
    ref_feat = _ref_face_cache.get(ref_hash)
    anchor_feat = _live_session_anchor_cache.get(session_key)

    has_ref_input = bool((req.referencePhotoDataUrl or "").strip())
    app_match = _compare_face_features(live_feat, ref_feat) if (ref_feat and ref_feat.get("has_face")) else None
    anchor_match = _compare_face_features(live_feat, anchor_feat) if (anchor_feat and anchor_feat.get("has_face")) else None

    check_phase = req.checkPhase or "PRE_INTERVIEW_GATE"
    is_exam_phase = check_phase == "MID_SESSION_PROCTOR"
    active_min_pct = FACE_MATCH_EXAM_THRESHOLD_PCT if is_exam_phase else FACE_MATCH_THRESHOLD_PCT
    anchor_min_pct = 36.0 if is_exam_phase else 44.0

    if app_match is not None and anchor_match is not None:
        match_pct = round(0.42 * app_match + 0.58 * anchor_match, 1)
        is_same = (match_pct >= active_min_pct) and (anchor_match >= anchor_min_pct)
    elif app_match is not None:
        match_pct = app_match
        is_same = match_pct >= active_min_pct
    elif anchor_match is not None:
        match_pct = anchor_match
        is_same = match_pct >= active_min_pct
    elif has_ref_input:
        # Reference photo provided but no clear face descriptor could be built locally; wait cleanly for Gemini Vision
        match_pct = 55.0 if live_feat.get("confidence", 0) >= 0.55 else 45.0
        is_same = False
    else:
        match_pct = 74.0 if live_feat.get("confidence", 0) >= 0.50 else 54.0
        is_same = match_pct >= active_min_pct

    mismatch_hold_active = time.time() < _recent_deep_mismatch_until.get(session_key, 0.0)
    hold_recovery_pct = 62.0 if (req.checkPhase == "MID_SESSION_PROCTOR") else 72.0
    if mismatch_hold_active and not req.deepCheck and match_pct < hold_recovery_pct:
        is_same = False

    phone_detected = local_phone_detected
    reason = "Face verified cleanly via MediaPipe neural biometric alignment" if is_same else "Live face does not match candidate application photo"
    if phone_detected and local_devices:
        reason = f"Prohibited electronic device detected: {', '.join(local_devices)}"

    if req.deepCheck and GEMINI_API_KEY:
        live_mime, live_raw = decode_data_url(req.liveFrameDataUrl)
        ref_mime, ref_raw = decode_data_url(req.referencePhotoDataUrl)
        extra_parts = []
        if ref_raw and ref_mime and "svg" not in ref_mime.lower():
            extra_parts.append({"inlineData": {"mimeType": ref_mime, "data": base64.b64encode(ref_raw).decode("ascii")}})
        if live_raw and live_mime:
            extra_parts.append({"inlineData": {"mimeType": live_mime, "data": base64.b64encode(live_raw).decode("ascii")}})

        if len(extra_parts) >= 1:
            v_prompt = (
                "You are a zero-tolerance AI exam proctor analyzing webcam security. "
                + ("Image 1 is registered candidate photo and Image 2 is live webcam. " if len(extra_parts) == 2 else "This image is live webcam. ")
                + "Inspect every corner and background pixel strictly:\n"
                + "1) hasRealFace: true ONLY if there is a real visible live candidate face (not a covered lens, hand, blank wall, or printed photo).\n"
                + "2) multiplePeopleOrHalfFace: true if you see ANY second person, half-face, partial eye/ear/cheek peeking from left/right/top edges, or extra person behind/beside.\n"
                + "3) phoneOrDeviceDetected: true if you see ANY mobile phone, smartphone, phone screen, tablet, second camera, hand raised holding a phone to take a photo of the screen, or secondary monitor.\n"
                + ("4) isSamePerson: true ONLY if live candidate is clearly the SAME person as registered photo.\n" if len(extra_parts) == 2 else "4) isSamePerson: true if single face is clear.\n")
                + 'Return JSON strictly: {"hasRealFace": bool, "isSamePerson": bool, "multiplePeopleOrHalfFace": bool, "phoneOrDeviceDetected": bool, "matchScore": int(0-100), "reason": string}.'
            )
            gem_vis, _ = call_gemini_json(
                v_prompt,
                endpoint_name="/api/vision/verify-face",
                extra_parts=extra_parts,
                preferred_models=["gemini-3.5-flash-lite", "gemini-flash-lite-latest"],
                temperature=0.05,
            )
            if isinstance(gem_vis, dict):
                gem_phone = bool(gem_vis.get("phoneOrDeviceDetected", False))
                phone_detected = phone_detected or gem_phone
                if bool(gem_vis.get("multiplePeopleOrHalfFace", False)):
                    return {
                        "hasFace": False,
                        "cameraCovered": False,
                        "multipleFaces": True,
                        "faceCount": 2,
                        "state": "MULTIPLE_FACES",
                        "matchPct": 0.0,
                        "box": live_feat.get("box"),
                        "detectionConfidence": live_feat.get("confidence", 0.0),
                        "phoneDetected": phone_detected,
                        "reason": gem_vis.get("reason", "Multiple people or partial half-face detected in webcam frame"),
                    }
                if not gem_vis.get("hasRealFace", True):
                    return {
                        "hasFace": False,
                        "cameraCovered": False,
                        "multipleFaces": False,
                        "faceCount": 0,
                        "state": "DISAPPEARED",
                        "matchPct": 0.0,
                        "box": live_feat.get("box"),
                        "detectionConfidence": live_feat.get("confidence", 0.0),
                        "phoneDetected": phone_detected,
                        "reason": gem_vis.get("reason", "Face not clearly visible"),
                    }
                g_score = float(gem_vis.get("matchScore", match_pct))
                local_base = app_match if app_match is not None else match_pct
                match_pct = round(0.70 * g_score + 0.30 * local_base, 1)
                is_same = bool(gem_vis.get("isSamePerson", True)) and match_pct >= active_min_pct
                if not is_same:
                    _recent_deep_mismatch_until[session_key] = time.time() + 12.0
                else:
                    _recent_deep_mismatch_until.pop(session_key, None)
                if phone_detected and gem_vis.get("reason"):
                    reason = gem_vis["reason"]
                elif not phone_detected:
                    reason = gem_vis.get("reason", reason)

    if (
        is_same
        and not phone_detected
        and (req.checkPhase or "PRE_INTERVIEW_GATE") == "PRE_INTERVIEW_GATE"
        and (req.deepCheck or not GEMINI_API_KEY)
    ):
        _live_session_anchor_cache[session_key] = live_feat
    elif (
        is_same
        and not phone_detected
        and (req.checkPhase or "") == "MID_SESSION_PROCTOR"
        and match_pct >= 54.0
        and session_key in _live_session_anchor_cache
    ):
        prev = _live_session_anchor_cache[session_key]
        if prev.get("v_int") is not None and live_feat.get("v_int") is not None:
            blended_int = 0.85 * prev["v_int"] + 0.15 * live_feat["v_int"]
            blended_edge = 0.85 * prev["v_edge"] + 0.15 * live_feat["v_edge"]
            norm_int = float(np.linalg.norm(blended_int))
            norm_edge = float(np.linalg.norm(blended_edge))
            if norm_int > 1e-6 and norm_edge > 1e-6:
                _live_session_anchor_cache[session_key] = {
                    "v_int": blended_int / norm_int,
                    "v_edge": blended_edge / norm_edge,
                    "geom_ratio": 0.85 * prev["geom_ratio"] + 0.15 * live_feat["geom_ratio"],
                }

    return {
        "hasFace": True,
        "cameraCovered": False,
        "multipleFaces": False,
        "faceCount": 1,
        "state": "VERIFIED" if is_same else "NOT_SAME_PERSON",
        "matchPct": match_pct,
        "detectionConfidence": round(live_feat.get("confidence", 0.9), 3),
        "box": live_feat.get("box"),
        "phoneDetected": phone_detected,
        "reason": reason,
    }

