"""
Stage 1 & Stage 2 Pipeline Services (`src/stage1_2_pipeline.py`):
- Stage 1: Structured resume field parsing + ranked JD-competency shortlist export (`shortlist_<role>.json`).
- Stage 2: Conflict-free slot auto-scheduler (no double-booking across candidates or slots)
  + persistent JSON/HTML confirmation artifact generator (`confirm_<app>.html` / `.json`).
"""

import html
import json
import re
from datetime import datetime, timedelta
from typing import Any, Dict, List, Set

import src.config as cfg
from src.database import load_state_from_db, save_state_to_db
from src.email_service import send_email_sync


def extract_structured_resume_fields(raw_text: str, declared_skills: str = "") -> Dict[str, Any]:
    """Parse raw resume text deterministically into structured sections alongside LLM scoring."""
    text = (raw_text or "").strip()
    lines = [ln.strip() for ln in text.splitlines() if ln.strip()]

    tech_tokens = set()
    for part in re.split(r"[,|;/\n]+", declared_skills or ""):
        clean = part.strip()
        if 1 < len(clean) <= 36:
            tech_tokens.add(clean)

    # Extract skills / tools mentioned after Skills/Stack/Technologies headings
    for ln in lines:
        low = ln.lower()
        if any(k in low for k in ("skill", "stack", "technolog", "tools", "languages")):
            after = ln.split(":", 1)[1] if ":" in ln else ln
            for tok in re.split(r"[,|;/•]+", after):
                t = tok.strip()
                if 1 < len(t) <= 32:
                    tech_tokens.add(t)

    projects = [
        ln
        for ln in lines
        if any(k in ln.lower() for k in ("project", "built", "developed", "implemented", "designed", "architected", "deployed"))
    ][:8]

    experience_lines = [
        ln
        for ln in lines
        if any(k in ln.lower() for k in ("intern", "engineer", "developer", "experience", "worked", "mentored", "led", "year"))
    ][:6]

    education_lines = [
        ln
        for ln in lines
        if any(k in ln.lower() for k in ("b.tech", "b.e", "m.tech", "bachelor", "master", "university", "college", "cgpa", "gpa"))
    ][:4]

    return {
        "parsedAtIso": datetime.now().isoformat(),
        "wordCount": len(text.split()),
        "skillsExtracted": sorted(tech_tokens)[:25],
        "projectsExtracted": projects,
        "experienceHighlights": experience_lines,
        "educationHighlights": education_lines,
    }


def build_ranked_shortlist(role_id: str) -> Dict[str, Any]:
    """Rank all active applicants for `role_id` strictly by objective Stage-1 JD/skill fit and persist JSON artifact."""
    state = load_state_from_db() or {}
    roles = state.get("roles") or []
    apps = state.get("applications") or []
    role = next((r for r in roles if r.get("id") == role_id), None)
    if not role:
        return {"ok": False, "error": f"Role '{role_id}' not found"}

    role_apps = [a for a in apps if a.get("roleId") == role_id and a.get("status") != "REJECTED"]

    def _rank_key(a: Dict[str, Any]):
        fit = a.get("resumeMatchAnalysis") or {}
        return (
            int(fit.get("matchPercentage") or 0),
            int(fit.get("skillCoveragePct") or 0),
            int(fit.get("projectRelevancePct") or 0),
        )

    ranked = sorted(role_apps, key=_rank_key, reverse=True)
    shortlist_entries: List[Dict[str, Any]] = []
    for idx, app in enumerate(ranked, start=1):
        fit = app.get("resumeMatchAnalysis") or {}
        pct = int(fit.get("matchPercentage") or 0)
        tier = "SHORTLISTED" if pct >= 60 else "WAITLIST_REVIEW" if pct >= 45 else "BELOW_BAR"
        shortlist_entries.append({
            "rank": idx,
            "applicationId": app.get("id"),
            "candidateName": app.get("fullName"),
            "candidateEmail": app.get("candidateEmail"),
            "status": app.get("status"),
            "tier": tier,
            "matchPercentage": pct,
            "skillCoveragePct": int(fit.get("skillCoveragePct") or 0),
            "projectRelevancePct": int(fit.get("projectRelevancePct") or 0),
            "matchedSkills": fit.get("matchedSkills") or [],
            "missingSkills": fit.get("missingSkills") or [],
            "competencyScores": fit.get("competencyScores") or [],
            "evidenceJustification": fit.get("matchSummary") or "",
            "scheduledSlot": app.get("scheduledSlot"),
        })

    artifact_name = f"shortlist_{re.sub(r'[^a-zA-Z0-9_-]', '_', role_id)}.json"
    artifact_path = cfg.SCHEDULE_LOGS_DIR / artifact_name
    payload = {
        "generatedAt": datetime.now().isoformat(),
        "roleId": role_id,
        "roleTitle": role.get("title"),
        "difficultyLevel": role.get("level"),
        "requiredSkills": role.get("skills") or [],
        "totalApplicantsEvaluated": len(shortlist_entries),
        "rankedShortlist": shortlist_entries,
    }
    artifact_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    return {"ok": True, "artifactFile": artifact_name, **payload}


def _render_confirmation_html(slot_info: Dict[str, Any], role: Dict[str, Any], app: Dict[str, Any]) -> str:
    brand = html.escape(cfg.EMAIL_BRAND_NAME)
    is_flex = str(slot_info.get("accessMode") or "TIMED").upper() == "FLEXIBLE"
    window_note = (
        "Valid Anytime (Single Attempt)"
        if is_flex
        else f"{html.escape(slot_info.get('displayLabel', ''))} ({slot_info.get('slotMinutes', 30)} mins)"
    )
    return f"""<!doctype html>
<html><head><meta charset="utf-8"/><title>Interview Access Ticket — {html.escape(app.get('fullName', 'Candidate'))}</title></head>
<body style="font-family:'Segoe UI',Arial,sans-serif;background:#f8fafc;color:#0f172a;padding:32px;">
  <div style="max-width:620px;margin:0 auto;background:#fff;border:1px solid #cbd5e1;border-radius:14px;overflow:hidden;">
    <div style="background:linear-gradient(135deg,#4f46e5,#10b981);padding:22px 26px;color:#fff;">
      <div style="font-size:12px;font-weight:700;letter-spacing:0.06em;">{brand} &bull; INTERVIEW ACCESS TICKET</div>
      <h1 style="margin:6px 0 0;font-size:20px;">Confirmed Assessment Ticket</h1>
    </div>
    <div style="padding:24px 26px;line-height:1.6;font-size:14px;">
      <p><strong>Ticket ID:</strong> <code>{html.escape(slot_info['confirmationId'])}</code></p>
      <p><strong>Candidate:</strong> {html.escape(app.get('fullName', 'Candidate'))} ({html.escape(app.get('candidateEmail', ''))})</p>
      <p><strong>Role:</strong> {html.escape(role.get('title', 'Role'))} ({html.escape(role.get('level', 'Medium'))})</p>
      <div style="background:#ecfdf5;border-left:4px solid #10b981;padding:12px 16px;border-radius:8px;margin:14px 0;">
        <strong>Access Window:</strong> {window_note}<br/>
        <strong>Attempts Allowed:</strong> 1 (Single Session)
      </div>
      <p style="font-size:12.5px;color:#475569;">
        Please enter using this ticket strictly within your active window. Live camera verification will match your registered photo before starting.
      </p>
    </div>
  </div>
</body></html>"""


def auto_schedule_shortlisted_candidates(
    role_id: str,
    date_str: str = "",
    start_time_str: str = "",
    end_date_str: str = "",
    end_time_str: str = "",
    access_mode: str = "TIMED",
    slot_minutes: int = 30,
    min_match_score: int = 50,
    max_slots: int = 45,
    max_per_day: int = 15,
) -> Dict[str, Any]:
    """
    Conflict-Free Assessment Scheduler:
    - Supports TIMED windows (with start/end dates & times, auto-capping at <= 15 interviews/day)
      and FLEXIBLE (untimed single-attempt access anytime).
    - Prevents panel slot double-booking and candidate overlaps.
    """
    state = load_state_from_db() or {}
    roles = state.get("roles") or []
    apps = state.get("applications") or []
    is_all_roles = str(role_id or "").strip().upper() == "ALL"
    role_map = {r.get("id"): r for r in roles if r.get("id")}
    role = roles[0] if (is_all_roles and roles) else role_map.get(role_id)
    if not role and not is_all_roles:
        return {"ok": False, "error": f"Role '{role_id}' not found"}

    clean_mode = "FLEXIBLE" if str(access_mode or "TIMED").strip().upper() == "FLEXIBLE" else "TIMED"
    now_dt = datetime.now().replace(second=0, microsecond=0)

    def _is_reverify_or_pending(a: Dict[str, Any]) -> bool:
        st = a.get("status")
        if st == "IDENTITY_REVIEW_REQUIRED":
            return True
        return st == "PENDING_ADMIN_VERIFICATION" and not a.get("scheduledSlot")

    eligible = [
        a
        for a in apps
        if (is_all_roles or a.get("roleId") == role_id)
        and role_map.get(a.get("roleId")) is not None
        and _is_reverify_or_pending(a)
        and int((a.get("resumeMatchAnalysis") or {}).get("matchPercentage") or 0) >= min_match_score
    ]
    eligible.sort(
        key=lambda a: (
            int((a.get("resumeMatchAnalysis") or {}).get("matchPercentage") or 0),
            int((a.get("resumeMatchAnalysis") or {}).get("skillCoveragePct") or 0),
        ),
        reverse=True,
    )

    if clean_mode == "FLEXIBLE":
        if is_all_roles:
            for app in eligible:
                r = role_map.get(app.get("roleId"))
                if r:
                    r["isTimedInterview"] = False
                    r["timedStartIso"] = ""
                    r["timedEndIso"] = ""
        elif role:
            role["isTimedInterview"] = False
            role["timedStartIso"] = ""
            role["timedEndIso"] = ""
        scheduled_results: List[Dict[str, Any]] = []
        for app in eligible[: max(1, min(100, int(max_slots or 45)))]:
            app_role = role_map.get(app.get("roleId")) or role or {}
            c_email = str(app.get("candidateEmail") or "").lower()
            safe_aid = re.sub(r"[^a-zA-Z0-9_-]", "_", str(app.get("id")))
            conf_id = f"FLEX-{now_dt.strftime('%Y%m%d')}-{safe_aid[-4:].upper()}"
            json_name = f"confirm_{safe_aid}.json"
            html_name = f"confirm_{safe_aid}.html"
            slot_obj = {
                "confirmationId": conf_id,
                "accessMode": "FLEXIBLE",
                "startIso": None,
                "endIso": None,
                "slotMinutes": slot_minutes,
                "displayLabel": "Any Time (Single Attempt)",
                "confirmationJsonFile": json_name,
                "confirmationHtmlFile": html_name,
                "assignedAtIso": datetime.now().isoformat(timespec="seconds"),
            }
            (cfg.SCHEDULE_LOGS_DIR / json_name).write_text(
                json.dumps({**slot_obj, "roleId": app_role.get("id"), "roleTitle": app_role.get("title"), "applicationId": app.get("id"), "candidateEmail": c_email, "candidateName": app.get("fullName")}, indent=2),
                encoding="utf-8",
            )
            (cfg.SCHEDULE_LOGS_DIR / html_name).write_text(_render_confirmation_html(slot_obj, app_role, app), encoding="utf-8")

            app["scheduledSlot"] = slot_obj
            app["status"] = "APPROVED_FOR_INTERVIEW"
            app["flagged"] = False
            app["violationReason"] = ""
            app["verifiedAtIso"] = datetime.now().isoformat(timespec="seconds")

            email_res = send_email_sync(
                "APPLICATION_APPROVED",
                {
                    "candidateEmail": c_email,
                    "candidateName": app.get("fullName") or "Candidate",
                    "roleTitle": app_role.get("title") or "Technical Role",
                    "difficultyLevel": app_role.get("level") or "Medium",
                    "scheduledSlotLabel": "Any Time (Single Attempt)",
                    "confirmationId": conf_id,
                },
            )
            scheduled_results.append({
                "applicationId": app.get("id"),
                "candidateName": app.get("fullName"),
                "candidateEmail": c_email,
                "matchScore": int((app.get("resumeMatchAnalysis") or {}).get("matchPercentage") or 0),
                "slot": slot_obj,
                "emailDelivered": bool(email_res.get("delivered")),
            })
        save_state_to_db(state)
        return {
            "ok": True,
            "accessMode": "FLEXIBLE",
            "roleId": role_id,
            "roleTitle": "All Roles" if is_all_roles else (role or {}).get("title"),
            "scheduledCount": len(scheduled_results),
            "skippedDoubleBookingConflicts": 0,
            "skippedWindowCap": 0,
            "maxPerDay": 15,
            "scheduled": scheduled_results,
        }

    # TIMED scheduling: resolve Start & Optional End Date/Time starting from now when omitted
    try:
        if date_str.strip() and start_time_str.strip():
            start_dt = datetime.strptime(f"{date_str.strip()} {start_time_str.strip()}", "%Y-%m-%d %H:%M")
        elif date_str.strip():
            start_dt = datetime.strptime(f"{date_str.strip()} 09:00", "%Y-%m-%d %H:%M")
        else:
            # Start from now (rounded up to next 5 min)
            add_mins = (5 - (now_dt.minute % 5)) % 5
            start_dt = now_dt + timedelta(minutes=add_mins)
    except ValueError:
        return {"ok": False, "error": "Invalid start date or time format (expected YYYY-MM-DD and HH:MM)"}

    end_dt = None
    if end_date_str.strip() or end_time_str.strip():
        resolved_end_date = end_date_str.strip() or start_dt.strftime("%Y-%m-%d")
        resolved_end_time = end_time_str.strip() or "23:59"
        try:
            end_dt = datetime.strptime(f"{resolved_end_date} {resolved_end_time}", "%Y-%m-%d %H:%M")
        except ValueError:
            return {"ok": False, "error": "Invalid end date or time format (expected YYYY-MM-DD and HH:MM)"}
        if end_dt <= start_dt:
            return {"ok": False, "error": "End date/time must be strictly after start date/time."}

    slot_minutes = max(15, min(180, int(slot_minutes or 30)))
    max_slots = max(1, min(100, int(max_slots or 45)))
    per_day_limit = max(1, min(15, int(max_per_day or 15)))

    if is_all_roles:
        for app in eligible:
            r = role_map.get(app.get("roleId"))
            if r:
                r["isTimedInterview"] = True
                r["timedStartIso"] = start_dt.isoformat(timespec="seconds")
                r["timedEndIso"] = end_dt.isoformat(timespec="seconds") if end_dt else ""
    elif role:
        role["isTimedInterview"] = True
        role["timedStartIso"] = start_dt.isoformat(timespec="seconds")
        role["timedEndIso"] = end_dt.isoformat(timespec="seconds") if end_dt else ""

    # Track occupied panel windows, candidate overlaps, and 15/day load count
    eligible_ids = {a.get("id") for a in eligible}
    occupied_panel_windows: Set[str] = set()
    candidate_windows: Dict[str, Set[str]] = {}
    day_slot_counts: Dict[str, int] = {}
    for a in apps:
        if a.get("id") in eligible_ids:
            continue
        slot = a.get("scheduledSlot")
        if isinstance(slot, dict) and slot.get("startIso"):
            s_iso = str(slot["startIso"])
            occupied_panel_windows.add(s_iso)
            day_key = s_iso[:10]
            day_slot_counts[day_key] = day_slot_counts.get(day_key, 0) + 1
            c_email = str(a.get("candidateEmail") or "").lower()
            candidate_windows.setdefault(c_email, set()).add(s_iso)

    cursor_dt = start_dt
    daily_anchor_hour = start_dt.hour
    daily_anchor_min = start_dt.minute
    scheduled_results = []
    skipped_conflicts = 0
    skipped_window_cap = 0

    for app in eligible[:max_slots]:
        c_email = str(app.get("candidateEmail") or "").lower()
        attempts = 0
        chosen_start = None
        while attempts < 400:
            day_key = cursor_dt.strftime("%Y-%m-%d")
            # Enforce max 15 interviews per day load protection
            if day_slot_counts.get(day_key, 0) >= per_day_limit:
                next_day = (cursor_dt + timedelta(days=1)).replace(
                    hour=daily_anchor_hour, minute=daily_anchor_min, second=0, microsecond=0
                )
                cursor_dt = next_day
                attempts += 1
                continue

            if end_dt and (cursor_dt + timedelta(minutes=slot_minutes)) > end_dt:
                chosen_start = None
                break

            iso_candidate = cursor_dt.isoformat(timespec="seconds")
            cand_busy = iso_candidate in candidate_windows.get(c_email, set())
            panel_busy = iso_candidate in occupied_panel_windows
            if not panel_busy and not cand_busy:
                chosen_start = cursor_dt
                cursor_dt = cursor_dt + timedelta(minutes=slot_minutes)
                break
            if cand_busy and not panel_busy:
                skipped_conflicts += 1
            cursor_dt = cursor_dt + timedelta(minutes=slot_minutes)
            attempts += 1

        if chosen_start is None:
            if end_dt and (cursor_dt + timedelta(minutes=slot_minutes)) > end_dt:
                skipped_window_cap += 1
            continue

        chosen_end = chosen_start + timedelta(minutes=slot_minutes)
        start_iso = chosen_start.isoformat(timespec="seconds")
        day_key = chosen_start.strftime("%Y-%m-%d")
        day_slot_counts[day_key] = day_slot_counts.get(day_key, 0) + 1
        occupied_panel_windows.add(start_iso)
        candidate_windows.setdefault(c_email, set()).add(start_iso)

        safe_aid = re.sub(r"[^a-zA-Z0-9_-]", "_", str(app.get("id")))
        conf_id = f"SLOT-{chosen_start.strftime('%Y%m%d-%H%M')}-{safe_aid[-4:].upper()}"
        display_lbl = f"{chosen_start.strftime('%b %d, %Y %I:%M %p')} – {chosen_end.strftime('%I:%M %p')}"
        json_name = f"confirm_{safe_aid}.json"
        html_name = f"confirm_{safe_aid}.html"

        slot_obj = {
            "confirmationId": conf_id,
            "accessMode": "TIMED",
            "startIso": start_iso,
            "endIso": chosen_end.isoformat(timespec="seconds"),
            "windowStartIso": start_dt.isoformat(timespec="seconds"),
            "windowEndIso": end_dt.isoformat(timespec="seconds") if end_dt else chosen_end.isoformat(timespec="seconds"),
            "slotMinutes": slot_minutes,
            "displayLabel": display_lbl,
            "confirmationJsonFile": json_name,
            "confirmationHtmlFile": html_name,
            "assignedAtIso": datetime.now().isoformat(timespec="seconds"),
        }

        app_role = role_map.get(app.get("roleId")) or role or {}
        (cfg.SCHEDULE_LOGS_DIR / json_name).write_text(
            json.dumps({**slot_obj, "roleId": app_role.get("id"), "roleTitle": app_role.get("title"), "applicationId": app.get("id"), "candidateEmail": c_email, "candidateName": app.get("fullName")}, indent=2),
            encoding="utf-8",
        )
        (cfg.SCHEDULE_LOGS_DIR / html_name).write_text(_render_confirmation_html(slot_obj, app_role, app), encoding="utf-8")

        app["scheduledSlot"] = slot_obj
        app["status"] = "APPROVED_FOR_INTERVIEW"
        app["flagged"] = False
        app["violationReason"] = ""
        app["verifiedAtIso"] = datetime.now().isoformat(timespec="seconds")

        email_res = send_email_sync(
            "APPLICATION_APPROVED",
            {
                "candidateEmail": c_email,
                "candidateName": app.get("fullName") or "Candidate",
                "roleTitle": app_role.get("title") or "Technical Role",
                "difficultyLevel": app_role.get("level") or "Medium",
                "scheduledSlotLabel": display_lbl,
                "confirmationId": conf_id,
            },
        )
        scheduled_results.append({
            "applicationId": app.get("id"),
            "candidateName": app.get("fullName"),
            "candidateEmail": c_email,
            "matchScore": int((app.get("resumeMatchAnalysis") or {}).get("matchPercentage") or 0),
            "slot": slot_obj,
            "emailDelivered": bool(email_res.get("delivered")),
        })

    save_state_to_db(state)

    return {
        "ok": True,
        "accessMode": "TIMED",
        "roleId": role_id,
        "roleTitle": role.get("title"),
        "scheduledCount": len(scheduled_results),
        "skippedDoubleBookingConflicts": skipped_conflicts,
        "skippedWindowCap": skipped_window_cap,
        "maxPerDay": per_day_limit,
        "scheduled": scheduled_results,
    }

