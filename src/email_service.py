"""
Free Automated Email Delivery & HTML Outbox Service (`src/email_service.py`).
Supports:
  1) Brevo Free Transactional HTTP API (`BREVO_API_KEY`, 300 emails/day free, HTTPS port 443)
  2) Generic Free SMTP Relay (`SMTP_HOST`/`SMTP_PORT` — Brevo SMTP, Mailjet, SMTP2GO, or custom SMTP)
  3) Gmail SMTP (`GMAIL_SENDER_EMAIL`/`GMAIL_APP_PASSWORD`)
  4) Local HTML/JSON preview outbox (`email_logs/`) when no credentials are set yet.
"""

import html
import json
import smtplib
import threading
import urllib.error
import urllib.request
from datetime import datetime
from email.mime.multipart import MIMEMultipart
from email.mime.text import MIMEText
from email.utils import formataddr, formatdate, make_msgid
from typing import Any, Dict, List, Optional, Tuple

import src.config as cfg

_email_lock = threading.Lock()
_email_seq = 0


def _wrap_html_layout(title: str, preheader: str, body_html: str) -> str:
    brand = html.escape(cfg.EMAIL_BRAND_NAME)
    portal_url = html.escape(cfg.PORTAL_PUBLIC_URL)
    return f"""<!doctype html>
<html>
<head>
  <meta charset="utf-8" />
  <title>{html.escape(title)}</title>
</head>
<body style="margin:0;padding:0;background-color:#f1f5f9;font-family:'Segoe UI',Roboto,Helvetica,Arial,sans-serif;color:#0f172a;">
  <span style="display:none;max-height:0;overflow:hidden;">{html.escape(preheader)}</span>
  <table role="presentation" width="100%" cellspacing="0" cellpadding="0" style="padding:28px 14px;">
    <tr>
      <td align="center">
        <table role="presentation" width="600" cellspacing="0" cellpadding="0" style="max-width:600px;background:#ffffff;border-radius:16px;overflow:hidden;border:1px solid #e2e8f0;box-shadow:0 8px 28px rgba(15,23,42,0.06);">
          <tr>
            <td style="background:linear-gradient(135deg,#4f46e5,#0ea5e9);padding:24px 28px;color:#ffffff;">
              <div style="font-size:12px;font-weight:700;letter-spacing:0.08em;text-transform:uppercase;opacity:0.9;">{brand}</div>
              <h1 style="margin:6px 0 0;font-size:21px;font-weight:800;line-height:1.3;">{html.escape(title)}</h1>
            </td>
          </tr>
          <tr>
            <td style="padding:26px 28px;font-size:14.5px;line-height:1.65;color:#1e293b;">
              {body_html}
              <div style="margin-top:26px;padding-top:18px;border-top:1px solid #e2e8f0;font-size:13px;color:#475569;">
                Best regards,<br />
                <strong style="color:#0f172a;">{brand}</strong><br />
                <a href="{portal_url}" style="color:#4f46e5;text-decoration:none;font-weight:600;">Open Placement &amp; Interview Portal →</a>
              </div>
            </td>
          </tr>
          <tr>
            <td style="background:#f8fafc;padding:14px 28px;font-size:11.5px;color:#64748b;text-align:center;border-top:1px solid #e2e8f0;">
              This is an automated message from {brand}. Please do not reply directly unless specified.
            </td>
          </tr>
        </table>
      </td>
    </tr>
  </table>
</body>
</html>"""


def build_email_content(event_type: str, data: Dict[str, Any]) -> Tuple[str, str, str]:
    brand = cfg.EMAIL_BRAND_NAME
    name = html.escape(data.get("candidateName") or "Candidate")
    role_title = html.escape(data.get("roleTitle") or "Technical Role")
    role_raw = data.get("roleTitle") or "Technical Role"
    level = html.escape(data.get("difficultyLevel") or "Medium")
    deadline = html.escape(data.get("deadlineDate") or "the announced cutoff date")
    portal_url = html.escape(cfg.PORTAL_PUBLIC_URL)

    if event_type == "EMAIL_VERIFICATION":
        verify_url = html.escape(data.get("verificationUrl") or cfg.PORTAL_PUBLIC_URL)
        verify_raw = data.get("verificationUrl") or cfg.PORTAL_PUBLIC_URL
        rec_email = html.escape(data.get("candidateEmail") or "")
        subject = f"Verify Your Email to Activate Your Account | {brand}"
        pre = f"Confirm your email ({data.get('candidateEmail') or ''}) to activate your {brand} candidate account."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you for registering with <strong>{html.escape(brand)}</strong> (<strong>Institute AI &mdash; Placement &amp; Adaptive Interview Studio</strong>).</p>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #4f46e5;padding:15px 16px;border-radius:10px;margin:16px 0;">
          <strong style="display:block;margin-bottom:6px;color:#0f172a;">About This Website &amp; Why You Received This Email:</strong>
          <p style="margin:0 0 8px 0;font-size:13.5px;color:#334155;">
            {html.escape(brand)} is our AI-powered recruitment &amp; interview platform featuring resume screening, biometric identity protection, adaptive conversational voice interviews, live coding evaluations, and automated result feedback.
          </p>
          <p style="margin:0;font-size:13.5px;color:#334155;">
            To protect candidates and prevent automated bots or fake accounts, every new registration for <strong>{rec_email}</strong> must confirm email ownership before signing in.
          </p>
        </div>
        <p style="margin:22px 0;text-align:center;">
          <a href="{verify_url}" style="display:inline-block;background:linear-gradient(135deg,#4f46e5,#10b981);color:#ffffff;padding:13px 28px;border-radius:12px;text-decoration:none;font-weight:800;font-size:14.5px;box-shadow:0 6px 18px rgba(79,70,229,0.28);">
            Verify Email &amp; Activate Account &rarr;
          </a>
        </p>
        <p style="font-size:12px;color:#64748b;">
          If you did not create this account, you can safely ignore this message. Button not working? Open:<br />
          <a href="{verify_url}" style="color:#4f46e5;word-break:break-all;">{verify_url}</a>
        </p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Welcome to {brand} (Institute AI Placement & Adaptive Interview Studio).\n"
            f"We received a registration request for {data.get('candidateEmail', '')}.\n"
            f"To prevent automated bots or unverified accounts, please click the link below to verify your email and activate your workspace:\n\n"
            f"{verify_raw}\n\n"
            f"If you did not request this signup, please ignore this email.\n"
            f"Regards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Verify Your Email — {brand}", pre, body)

    if event_type == "WELCOME_REGISTRATION":
        subject = f"Welcome to {brand} — Candidate Account Ready"
        pre = f"Your candidate placement account on {brand} has been created."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Welcome to <strong>{html.escape(brand)}</strong>! Your candidate account has been registered cleanly.</p>
        <div style="background:#f8fafc;border-left:4px solid #4f46e5;padding:14px 16px;border-radius:8px;margin:16px 0;">
          <strong>Account Email:</strong> {html.escape(data.get('candidateEmail') or '')}<br />
          <strong>Next Step:</strong> Sign in to browse Open Roles, upload your resume, and complete verification for AI interviews.
        </div>
        <p><a href="{portal_url}" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:11px 20px;border-radius:10px;text-decoration:none;font-weight:700;">Explore Open Roles &rarr;</a></p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Welcome to {brand}! Your account ({data.get('candidateEmail', '')}) is active.\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Welcome to {brand}", pre, body)

    if event_type == "IDENTITY_REVIEW_REQUIRED":
        reason_note = html.escape(data.get("violationReason") or "Webcam biometric check paused for administrator review.")
        subject = f"Identity Re-Verification Notice: {role_raw} | {brand}"
        pre = f"Your {role_raw} assessment was paused for identity verification."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Your assessment session for <strong>{role_title}</strong> has been paused and routed to the administrator <strong>Identity Re-Verification Queue</strong>.</p>
        <div style="background:#fffbeb;border:1px solid #fde68a;border-left:4px solid #f59e0b;padding:14px 16px;border-radius:8px;margin:16px 0;color:#78350f;">
          <strong>Gate / Proctoring Note:</strong> {reason_note}<br />
          <strong>Next Step:</strong> Once the administrator clears verification and assigns a new attempt slot, you will receive an approval ticket email immediately.
        </div>
        <p><a href="{portal_url}" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:11px 20px;border-radius:10px;text-decoration:none;font-weight:700;">Open Portal &rarr;</a></p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Your session for {role_raw} was routed for Identity Re-Verification ({data.get('violationReason', '')}).\n"
            f"You will receive an updated invitation once the administrator unlocks your next attempt.\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Identity Re-Verification — {role_raw}", pre, body)

    if event_type == "STAGE1_BELOW_CUTOFF":
        score_val = int(data.get("matchPercentage") or 0)
        min_req = int(data.get("minRequired") or cfg.AUTO_RESUME_MIN_FIT or 40)
        summary_msg = html.escape(data.get("summaryFeedback") or "Resume skills alignment fell below the screening cutoff.")
        subject = f"Screening Update: {role_raw} | {brand}"
        pre = f"Update on your Stage-1 screening for {role_raw} ({score_val}% vs {min_req}% cutoff)."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you for submitting your application for <strong>{role_title}</strong> ({level} Track) with <strong>{html.escape(brand)}</strong>.</p>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #6366f1;border-radius:12px;padding:16px;margin:16px 0;">
          <strong>Stage-1 Resume Match:</strong> {score_val}% (Minimum Screening Cutoff: {min_req}%)<br />
          <div style="margin-top:8px;font-size:13.5px;color:#334155;">{summary_msg}</div>
        </div>
        <p>Do not be discouraged — tailor your resume toward the missing role competencies and try our open Unlimited Practice tracks anytime!</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Thank you for applying to {role_raw} with {brand}.\n"
            f"Stage-1 Resume Match: {score_val}% (Required cutoff: {min_req}%).\n"
            f"Notes: {data.get('summaryFeedback', '')}\n\n"
            f"Update your resume projects & skills or explore our Unlimited Practice roles!\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Screening Update — {role_raw}", pre, body)

    if event_type == "APPLICATION_SUBMITTED":
        subject = f"Application Received: {role_raw} | {brand}"
        pre = f"Thank you for applying for {role_raw} with {brand}."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you for applying for the <strong>{role_title}</strong> position (<em>{level} Level Assessment</em>) with the <strong>{html.escape(brand)}</strong>.</p>
        <div style="background:#f8fafc;border-left:4px solid #4f46e5;padding:14px 16px;border-radius:8px;margin:16px 0;">
          <strong>Application Status:</strong> Submitted &amp; Under Administrator Screening<br />
          <strong>Role Applied:</strong> {role_title}<br />
          <strong>Next Step:</strong> Your resume and profile match are currently being reviewed. Once approved, you will receive an email invitation containing complete instructions to start your AI technical interview.
        </div>
        <p>We appreciate your interest and wish you all the best!</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Thank you for applying for the {role_raw} role ({data.get('difficultyLevel', 'Medium')} level) by {brand}.\n"
            f"Your application is now pending administrator verification. Once approved, you will receive interview instructions via email.\n\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\n"
            f"Regards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Application Received — {role_raw}", pre, body)

    if event_type == "APPLICATION_APPROVED":
        slot_label = data.get("scheduledSlotLabel") or ""
        conf_id = data.get("confirmationId") or ""
        slot_html = (
            f'<div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:12px 16px;border-radius:8px;margin:14px 0;">'
            f'<strong>Confirmed Interview Slot:</strong> {html.escape(slot_label)}<br/>'
            f'<strong>Booking Confirmation ID:</strong> <code>{html.escape(conf_id)}</code> (Conflict-Free Verified)'
            f'</div>'
            if slot_label
            else ""
        )
        subject = f"Interview Approved & Strict Guidelines: {role_raw} | {brand}"
        pre = f"Your application for {role_raw} has been approved! Read detailed closed-environment interview rules."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Congratulations! Your application for <strong>{role_title}</strong> has been approved by the <strong>{html.escape(brand)}</strong>. You are invited to complete your proctored adaptive AI interview.</p>
        {slot_html}
        <div style="background:#ecfdf5;border:1px solid #a7f3d0;padding:14px 16px;border-radius:10px;margin:16px 0;">
          <strong style="color:#065f46;display:block;margin-bottom:8px;">Mandatory Interview Environment &amp; Proctoring Instructions:</strong>
          <ul style="margin:0;padding-left:18px;color:#064e3b;">
            <li><strong>Closed Quiet Room:</strong> Take the interview alone in a well-lit, closed environment with zero background voices or second individuals visible.</li>
            <li><strong>Webcam &amp; Microphone Check:</strong> Enable your camera and microphone before starting. Do not cover the lens; leaving the camera frame or hiding your face for <strong>1 continuous minute</strong> auto-submits and flags the test.</li>
            <li><strong>Continuous Identity Match:</strong> Live video is matched continuously against your submitted application photo.</li>
            <li><strong>Strict Fullscreen Lockout:</strong> The interview runs in mandatory fullscreen. Switching browser tabs, minimizing, or changing windows issues a security strike (<strong>5 strikes = immediate disqualification</strong>).</li>
            <li><strong>Zero External Devices:</strong> Using mobile phones, secondary screens, or reference notes is strictly prohibited and monitored.</li>
            <li><strong>Adaptive Format (10:00 Max Total):</strong> The AI interviewer listens to your spoken answers and adapts follow-up questions live. Say <em>"Repeat question"</em> or <em>"Clarify"</em> verbally anytime if needed.</li>
          </ul>
        </div>
        <p style="margin-top:18px;">
          <a href="{portal_url}" style="display:inline-block;background:#10b981;color:#ffffff;padding:12px 22px;border-radius:10px;text-decoration:none;font-weight:700;">Sign In &amp; Launch Interview →</a>
        </p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Your application for {role_raw} has been approved by {brand}!\n\n"
            f"Please follow these mandatory guidelines:\n"
            f"1. Take the interview in a quiet, closed environment alone.\n"
            f"2. Keep your webcam & microphone on; do not cover the camera (1-min absence auto-submits).\n"
            f"3. Stay in Fullscreen mode with zero tab/window switching (max 5 strikes).\n"
            f"4. No mobile phones or secondary devices.\n"
            f"5. Maximum total duration is 10:00 minutes. Say 'Repeat question' or 'Clarify' aloud if needed.\n\n"
            f"Launch Portal: {cfg.PORTAL_PUBLIC_URL}\n"
            f"Regards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Interview Invitation: {role_raw}", pre, body)

    if event_type == "INTERVIEW_DEADLINE_SET":
        subject = f"URGENT: Interview Deadline Notice ({deadline}) — {role_raw} | {brand}"
        pre = f"Reminder: Complete your {role_raw} interview before {deadline}. Ignore if already completed."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>This is an important notice regarding your interview process for <strong>{role_title}</strong> with the <strong>{html.escape(brand)}</strong>.</p>
        <div style="background:#fffbeb;border:1px solid #fde68a;border-left:4px solid #f59e0b;padding:16px;border-radius:10px;margin:16px 0;">
          <strong style="color:#92400e;font-size:15px;">Final Interview Deadline: {deadline}</strong>
          <p style="margin:8px 0 0;color:#78350f;">
            Please complete your AI technical interview as soon as possible before the cutoff deadline closes. Once the deadline passes, pending interview links will lock automatically and final results will be released.
          </p>
        </div>
        <p style="font-size:13px;color:#475569;font-style:italic;">
          (Note: If you have already completed and submitted your interview for this role, please ignore this reminder.)
        </p>
        <p style="margin-top:16px;">
          <a href="{portal_url}" style="display:inline-block;background:#4f46e5;color:#ffffff;padding:11px 20px;border-radius:10px;text-decoration:none;font-weight:700;">Complete Interview Now →</a>
        </p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"The final deadline for completing your interview for {role_raw} is: {data.get('deadlineDate')}.\n"
            f"Please complete it promptly before access closes. If you have already done and submitted your interview, please ignore this email.\n\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Interview Deadline Reminder: {role_raw}", pre, body)

    if event_type == "INTERVIEW_COMPLETED":
        is_flagged = bool(data.get("flagged", False))
        subject = f"Thank You for Taking the Interview: {role_raw} | {brand}"
        pre = f"Thank you for completing your {role_raw} interview with {brand}."
        note_html = (
            f'<div style="background:#fef2f2;border-left:4px solid #ef4444;padding:12px 16px;border-radius:8px;margin:14px 0;color:#991b1b;"><strong>Proctoring Notice:</strong> This session was terminated due to a security violation ({html.escape(data.get("violationReason") or "Violation")}).</div>'
            if is_flagged
            else '<div style="background:#eff6ff;border-left:4px solid #3b82f6;padding:14px 16px;border-radius:8px;margin:14px 0;color:#1e40af;">Your spoken responses and audio recordings have been safely saved and evaluated by our AI assessment engine. Official results will be sent directly to your email once announced by the hiring panel.</div>'
        )
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you for taking the AI technical interview for <strong>{role_title}</strong> conducted by the <strong>{html.escape(brand)}</strong>.</p>
        {note_html}
        <p>You can sign in to the candidate portal anytime to track result release status.</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Thank you for taking the {role_raw} interview with {brand}.\n"
            f"Your session has been recorded and submitted. You will receive another email as soon as official results are announced.\n\n"
            f"Regards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Thank You — {role_raw} Interview Submitted", pre, body)

    # Default: RESULTS_RELEASED
    is_flagged = bool(data.get("flagged", False))
    score = data.get("totalScore")
    decision_raw = str(data.get("selectionDecision") or ("Flagged (Disqualified)" if is_flagged else "Evaluated")).strip()
    decision_lower = decision_raw.lower()
    is_selected = (not is_flagged) and (
        decision_lower == "selected"
        or decision_lower.startswith("select")
        or decision_lower.startswith("shortlist")
        or decision_lower.startswith("pass")
    )
    is_rejected = is_flagged or decision_lower in ("not selected", "rejected", "declined") or "fail" in decision_lower
    feedback = html.escape(data.get("summaryFeedback") or "Comprehensive rubric evaluation completed across interview turns.")

    if is_selected:
        badge_bg = "#10b981"
        subject = f"Congratulations! You Are Selected — {role_raw} | {brand}"
        pre = f"Great news! You have been selected for the {role_raw} role with {brand}."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p><strong>Congratulations!</strong> On behalf of the hiring and assessment committee at <strong>{html.escape(brand)}</strong>, we are delighted to share that you have been <strong>Selected</strong> for the <strong>{role_title}</strong> ({level} Track).</p>
        <div style="background:#ecfdf5;border:1px solid #a7f3d0;border-left:4px solid #10b981;border-radius:12px;padding:18px;margin:18px 0;">
          <table role="presentation" width="100%">
            <tr>
              <td>
                <div style="font-size:11px;font-weight:700;color:#065f46;text-transform:uppercase;">Final Evaluation Score</div>
                <div style="font-size:30px;font-weight:900;color:#064e3b;">{score if score is not None else 0}/100</div>
              </td>
              <td align="right">
                <span style="display:inline-block;background:{badge_bg};color:#ffffff;padding:8px 16px;border-radius:999px;font-weight:800;font-size:13px;">
                  Selected
                </span>
              </td>
            </tr>
          </table>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid #a7f3d0;font-size:13.5px;color:#064e3b;">
            <strong>Panel Highlights:</strong><br />
            {feedback}
          </div>
        </div>
        <p>Our recruitment team will follow up shortly regarding onboarding formalities and next steps. Log in to the portal anytime to review your complete interview scorecard.</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Congratulations! We are thrilled to inform you that you have been SELECTED for {role_raw} with {brand}.\n"
            f"Final Score: {score if score is not None else 0}/100\n"
            f"Panel Highlights: {data.get('summaryFeedback', '')}\n\n"
            f"Our recruitment team will reach out shortly with next steps.\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Congratulations — Selected for {role_raw}", pre, body)

    if is_flagged:
        badge_bg = "#ef4444"
        reason_text = html.escape(data.get("violationReason") or "Session terminated due to proctoring policy violation.")
        subject = f"Assessment Status Update: {role_raw} | {brand}"
        pre = f"An update regarding your {role_raw} assessment session with {brand}."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you for participating in the assessment process for <strong>{role_title}</strong> with <strong>{html.escape(brand)}</strong>.</p>
        <div style="background:#fef2f2;border:1px solid #fecaca;border-left:4px solid #ef4444;border-radius:12px;padding:18px;margin:18px 0;">
          <table role="presentation" width="100%">
            <tr>
              <td>
                <div style="font-size:11px;font-weight:700;color:#991b1b;text-transform:uppercase;">Session Status</div>
                <div style="font-size:20px;font-weight:800;color:#7f1d1d;">Proctoring Review Flagged</div>
              </td>
              <td align="right">
                <span style="display:inline-block;background:{badge_bg};color:#ffffff;padding:8px 16px;border-radius:999px;font-weight:800;font-size:13px;">
                  {html.escape(decision_raw)}
                </span>
              </td>
            </tr>
          </table>
          <div style="margin-top:12px;padding-top:12px;border-top:1px solid #fecaca;font-size:13.5px;color:#7f1d1d;">
            <strong>Compliance Note:</strong> {reason_text}
          </div>
        </div>
        <p>We appreciate your interest and encourage you to review the proctoring guidelines carefully for future opportunities.</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Update on your {role_raw} assessment with {brand}.\n"
            f"Status: {decision_raw}\nCompliance Note: {data.get('violationReason', '')}\n\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Assessment Update: {role_raw}", pre, body)

    if is_rejected:
        badge_bg = "#64748b"
        subject = f"Update on Your Application for {role_raw} | {brand}"
        pre = f"Thank you for interviewing for {role_raw} at {brand} — an update from our panel."
        body = f"""
        <p>Dear <strong>{name}</strong>,</p>
        <p>Thank you sincerely for investing your time, effort, and talent in interviewing for the <strong>{role_title}</strong> ({level} Track) position with <strong>{html.escape(brand)}</strong>.</p>
        <p>Our panel genuinely appreciates the capability and dedication you demonstrated. Because this hiring cycle attracted an exceptionally competitive pool with very limited seats, we regret to inform you that we are unable to move forward with your candidature at this time.</p>
        <div style="background:#f8fafc;border:1px solid #cbd5e1;border-left:4px solid #6366f1;border-radius:12px;padding:18px;margin:18px 0;">
          <table role="presentation" width="100%">
            <tr>
              <td>
                <div style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;">Recorded Score</div>
                <div style="font-size:26px;font-weight:900;color:#0f172a;">{score if score is not None else 0}/100</div>
              </td>
              <td align="right">
                <span style="display:inline-block;background:{badge_bg};color:#ffffff;padding:8px 16px;border-radius:999px;font-weight:700;font-size:12.5px;">
                  Not Selected This Cycle
                </span>
              </td>
            </tr>
          </table>
          <div style="margin-top:14px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:13.5px;color:#334155;">
            <strong>Constructive Assessment Feedback:</strong><br />
            {feedback}
          </div>
        </div>
        <p>Please do not let this outcome discourage you — hiring decisions in tight cohorts often come down to narrow role-capacity trade-offs rather than potential alone. We truly value your skills and warmly encourage you to apply again for upcoming roles with us.</p>
        """
        plain = (
            f"Dear {data.get('candidateName', 'Candidate')},\n\n"
            f"Thank you sincerely for interviewing for {role_raw} with {brand}.\n"
            f"While we genuinely recognize your skills and potential, this hiring cycle was exceptionally competitive with limited openings and we are unable to advance your application at this stage.\n"
            f"Recorded Score: {score if score is not None else 0}/100\n"
            f"Feedback: {data.get('summaryFeedback', '')}\n\n"
            f"Please keep building on your strengths — we warmly encourage you to apply for upcoming openings.\n"
            f"Portal: {cfg.PORTAL_PUBLIC_URL}\nWarm regards,\n{brand}"
        )
        return subject, plain, _wrap_html_layout(f"Application Update: {role_raw}", pre, body)

    badge_bg = "#4f46e5"
    subject = f"Official Interview Result: {role_raw} ({decision_raw}) | {brand}"
    pre = f"Your official evaluation result for {role_raw} has been released by {brand}."
    body = f"""
    <p>Dear <strong>{name}</strong>,</p>
    <p>The official results for the <strong>{role_title}</strong> ({level} Track) assessment have now been released by <strong>{html.escape(brand)}</strong>.</p>
    <div style="background:#f8fafc;border:1px solid #cbd5e1;border-radius:12px;padding:18px;margin:18px 0;">
      <table role="presentation" width="100%">
        <tr>
          <td>
            <div style="font-size:11px;font-weight:700;color:#64748b;text-transform:uppercase;">Final Score</div>
            <div style="font-size:30px;font-weight:900;color:#0f172a;">{score if score is not None else 0}/100</div>
          </td>
          <td align="right">
            <span style="display:inline-block;background:{badge_bg};color:#ffffff;padding:8px 16px;border-radius:999px;font-weight:800;font-size:13px;">
              {html.escape(decision_raw)}
            </span>
          </td>
        </tr>
      </table>
      <div style="margin-top:14px;padding-top:12px;border-top:1px solid #e2e8f0;font-size:13.5px;color:#334155;">
        <strong>Panel Assessment Summary:</strong><br />
        {feedback}
      </div>
    </div>
    <p>Log in to the portal to view your full question-by-question breakdown report.</p>
    """
    plain = (
        f"Dear {data.get('candidateName', 'Candidate')},\n\n"
        f"Official results for {role_raw} have been announced by {brand}.\n"
        f"Final Score: {score if score is not None else 0}/100\n"
        f"Decision Status: {decision_raw}\n"
        f"Feedback: {data.get('summaryFeedback', '')}\n\n"
        f"View full report: {cfg.PORTAL_PUBLIC_URL}\nRegards,\n{brand}"
    )
    return subject, plain, _wrap_html_layout(f"Official Results Announced: {role_raw}", pre, body)


def _save_email_log(event_type: str, recipient: str, subject: str, html_body: str, status: str, error: Optional[str]) -> str:
    global _email_seq
    with _email_lock:
        _email_seq += 1
        seq = _email_seq
    ts = datetime.now()
    safe_rec = "".join(c if c.isalnum() or c in ("-", "_", ".") else "_" for c in recipient.split("@")[0])[:24]
    base_name = f"{ts.strftime('%Y%m%d_%H%M%S')}_{seq:04d}_{event_type.lower()}_{safe_rec}"
    html_path = cfg.EMAIL_LOGS_DIR / f"{base_name}.html"
    json_path = cfg.EMAIL_LOGS_DIR / f"{base_name}.json"
    html_path.write_text(html_body, encoding="utf-8")
    json_path.write_text(
        json.dumps(
            {
                "timestamp": ts.isoformat(),
                "eventType": event_type,
                "provider": cfg.get_active_email_provider(),
                "sender": cfg.get_effective_sender_email() or "not_configured",
                "recipient": recipient,
                "subject": subject,
                "status": status,
                "error": error,
                "previewHtmlFile": html_path.name,
            },
            indent=2,
        ),
        encoding="utf-8",
    )
    return base_name


def _send_via_brevo_api(
    api_key: str,
    brand_name: str,
    sender_email: str,
    recipient: str,
    subject: str,
    plain_text: str,
    html_body: str,
) -> Dict[str, Any]:
    """Send transactional email via Brevo v3 HTTPS API (300/day free, works over port 443)."""
    payload = {
        "sender": {"name": brand_name, "email": sender_email},
        "to": [{"email": recipient}],
        "replyTo": {"name": brand_name, "email": sender_email},
        "subject": subject,
        "htmlContent": html_body,
        "textContent": plain_text,
    }
    req = urllib.request.Request(
        "https://api.brevo.com/v3/smtp/email",
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "accept": "application/json",
            "api-key": api_key,
            "content-type": "application/json",
            "user-agent": "Institute-AI-Interview-Agent/1.0",
        },
        method="POST",
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            raw = resp.read().decode("utf-8", errors="ignore")
            parsed = json.loads(raw) if raw else {}
            return {"ok": True, "messageId": parsed.get("messageId")}
    except urllib.error.HTTPError as e:
        detail = e.read().decode("utf-8", errors="ignore")
        raise RuntimeError(f"Brevo API HTTP {e.code}: {detail}") from e


def _smtp_send_message(
    host: str,
    port: int,
    username: str,
    password: str,
    sender_email: str,
    recipient: str,
    msg_str: str,
) -> None:
    """Send message over STARTTLS (port 587/2525) or SMTP_SSL (port 465)."""
    if int(port) == 465:
        with smtplib.SMTP_SSL(host, 465, timeout=15) as server:
            server.ehlo()
            server.login(username, password)
            server.sendmail(sender_email, [recipient], msg_str)
            return

    try:
        with smtplib.SMTP(host, int(port), timeout=15) as server:
            server.ehlo()
            server.starttls()
            server.ehlo()
            server.login(username, password)
            server.sendmail(sender_email, [recipient], msg_str)
            return
    except smtplib.SMTPAuthenticationError:
        raise
    except Exception:
        if host == "smtp.gmail.com":
            with smtplib.SMTP_SSL(host, 465, timeout=15) as server:
                server.ehlo()
                server.login(username, password)
                server.sendmail(sender_email, [recipient], msg_str)
        else:
            raise


def send_email_sync(event_type: str, data: Dict[str, Any]) -> Dict[str, Any]:
    recipient = (data.get("candidateEmail") or "").strip()
    if not recipient or "@" not in recipient:
        return {"ok": False, "delivered": False, "status": "INVALID_EMAIL", "error": "Invalid recipient email"}

    subject, plain_text, html_body = build_email_content(event_type, data)
    provider = cfg.get_active_email_provider()
    sender = cfg.get_effective_sender_email()

    if provider == "outbox" or not sender:
        log_name = _save_email_log(
            event_type,
            recipient,
            subject,
            html_body,
            "SAVED_TO_OUTBOX_NO_EMAIL_CREDS",
            "No live email provider configured in .env or Admin Settings (Brevo API / SMTP Relay / Gmail).",
        )
        print(f"[Email Outbox] Saved '{event_type}' preview for {recipient} -> email_logs/{log_name}.html")
        return {
            "ok": True,
            "delivered": False,
            "status": "SAVED_TO_OUTBOX",
            "provider": "outbox",
            "logFile": f"{log_name}.html",
            "message": "Saved in email_logs/ only. Configure free Brevo API (300/day), SMTP Relay, or Gmail in Admin Settings -> Settings & Database or .env.",
        }

    if provider == "brevo_api":
        try:
            res = _send_via_brevo_api(
                cfg.BREVO_API_KEY,
                cfg.EMAIL_BRAND_NAME,
                sender,
                recipient,
                subject,
                plain_text,
                html_body,
            )
            log_name = _save_email_log(event_type, recipient, subject, html_body, "SENT_VIA_BREVO_API", None)
            print(f"[Brevo API] SUCCESS: Sent '{event_type}' email to {recipient} from {cfg.EMAIL_BRAND_NAME} <{sender}>")
            return {
                "ok": True,
                "delivered": True,
                "status": "SENT_VIA_BREVO_API",
                "provider": "brevo_api",
                "messageId": res.get("messageId"),
                "logFile": f"{log_name}.html",
                "message": f"Delivered live to {recipient} via Brevo API ({sender}).",
            }
        except Exception as e:
            err_str = str(e)
            log_name = _save_email_log(event_type, recipient, subject, html_body, "BREVO_API_ERROR", err_str)
            print(f"[Brevo API] FAILED sending '{event_type}' to {recipient}: {err_str}")
            return {
                "ok": False,
                "delivered": False,
                "status": "BREVO_API_ERROR",
                "provider": "brevo_api",
                "error": err_str,
                "message": err_str,
                "logFile": f"{log_name}.html",
            }

    if provider == "smtp":
        smtp_host = cfg.SMTP_HOST
        smtp_port = cfg.SMTP_PORT
        smtp_user = cfg.SMTP_USERNAME
        smtp_pass = cfg.SMTP_PASSWORD
        ok_status = "SENT_VIA_SMTP_RELAY"
    else:
        smtp_host = "smtp.gmail.com"
        smtp_port = 587
        smtp_user = cfg.GMAIL_SENDER_EMAIL
        smtp_pass = (cfg.GMAIL_APP_PASSWORD or "").replace(" ", "").strip()
        ok_status = "SENT_VIA_GMAIL_SMTP"

    msg = MIMEMultipart("alternative")
    msg["Subject"] = subject
    msg["From"] = formataddr((cfg.EMAIL_BRAND_NAME, sender))
    msg["Reply-To"] = formataddr((cfg.EMAIL_BRAND_NAME, sender))
    msg["To"] = recipient
    msg["Date"] = formatdate(localtime=True)
    domain_part = sender.split("@", 1)[1].strip() if "@" in sender else "institute.local"
    msg["Message-ID"] = make_msgid(domain=domain_part)
    msg["X-Mailer"] = "Institute-AI-Placement-Studio/1.0"
    msg.attach(MIMEText(plain_text, "plain", "utf-8"))
    msg.attach(MIMEText(html_body, "html", "utf-8"))

    try:
        _smtp_send_message(smtp_host, smtp_port, smtp_user, smtp_pass, sender, recipient, msg.as_string())
        log_name = _save_email_log(event_type, recipient, subject, html_body, ok_status, None)
        print(f"[{provider.upper()}] SUCCESS: Sent '{event_type}' email to {recipient} ({subject})")
        return {
            "ok": True,
            "delivered": True,
            "status": ok_status,
            "provider": provider,
            "logFile": f"{log_name}.html",
            "message": f"Delivered live to {recipient} via {smtp_host} ({sender}).",
        }
    except smtplib.SMTPAuthenticationError as e:
        if provider == "gmail":
            err_msg = (
                f"Gmail SMTP Authentication Failed for {sender}. Google requires 2-Step Verification ON "
                f"and a 16-character App Password (myaccount.google.com/apppasswords). ({e})"
            )
        else:
            err_msg = f"SMTP Authentication Failed on {smtp_host}:{smtp_port} for user '{smtp_user}'. Verify SMTP_USERNAME and SMTP_PASSWORD. ({e})"
        log_name = _save_email_log(event_type, recipient, subject, html_body, "SMTP_AUTH_ERROR", err_msg)
        print(f"[{provider.upper()}] AUTH FAILED -> {recipient}: {e}")
        return {"ok": False, "delivered": False, "status": "SMTP_AUTH_ERROR", "provider": provider, "error": err_msg, "message": err_msg, "logFile": f"{log_name}.html"}
    except Exception as e:
        err_str = str(e)
        log_name = _save_email_log(event_type, recipient, subject, html_body, "SMTP_ERROR", err_str)
        print(f"[{provider.upper()}] FAILED sending '{event_type}' to {recipient}: {err_str}")
        return {"ok": False, "delivered": False, "status": "SMTP_ERROR", "provider": provider, "error": err_str, "message": f"SMTP error: {err_str}", "logFile": f"{log_name}.html"}


def send_email_background(event_type: str, data: Dict[str, Any]) -> None:
    t = threading.Thread(target=send_email_sync, args=(event_type, data), daemon=True)
    t.start()


def send_test_email_sync(recipient: str) -> Dict[str, Any]:
    return send_email_sync(
        "APPLICATION_SUBMITTED",
        {
            "candidateEmail": recipient,
            "candidateName": "Test Candidate",
            "roleTitle": "Automated Email Connectivity Test",
            "difficultyLevel": "Medium",
        },
    )


def list_email_logs(limit: int = 40) -> Dict[str, Any]:
    files = sorted(cfg.EMAIL_LOGS_DIR.glob("*.json"), reverse=True)[:limit]
    items: List[Dict[str, Any]] = []
    for f in files:
        try:
            items.append(json.loads(f.read_text(encoding="utf-8")))
        except Exception:
            pass
    provider = cfg.get_active_email_provider()
    configured = provider != "outbox"
    return {
        "emailLogsDir": str(cfg.EMAIL_LOGS_DIR),
        "emailProvider": provider,
        "emailConfigured": configured,
        "gmailConfigured": configured,
        "senderEmail": cfg.get_effective_sender_email() or None,
        "smtpHost": cfg.SMTP_HOST or ("smtp.gmail.com" if provider == "gmail" else None),
        "brandName": cfg.EMAIL_BRAND_NAME,
        "count": len(items),
        "recentEmails": items,
    }

