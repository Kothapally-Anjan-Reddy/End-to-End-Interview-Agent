/* ==========================================================================
   Shared Helpers: Formatting, Security Hashing, Image Compression & Modals
   ========================================================================== */

export function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function sanitizeSafeUrl(rawUrl, fallback = "#") {
  const clean = String(rawUrl || "").trim();
  if (!clean) return fallback;
  if (clean.startsWith("/") && !clean.startsWith("//")) return clean;
  if (clean.startsWith("#")) return clean;
  try {
    const parsed = new URL(clean, window.location.origin);
    if (["http:", "https:", "mailto:"].includes(parsed.protocol)) {
      return clean;
    }
  } catch {}
  return fallback;
}

export function sanitizeImageUrl(rawUrl, fallback = "") {
  const clean = String(rawUrl || "").trim();
  if (!clean) return fallback;
  if (clean.startsWith("data:image/") || clean.startsWith("blob:")) return clean;
  return sanitizeSafeUrl(clean, fallback);
}

export async function copyTextToClipboard(text, successMsg = "Copied to clipboard.") {
  const value = String(text ?? "");
  if (!value) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === "function") {
      await navigator.clipboard.writeText(value);
      showToast(successMsg);
      return true;
    }
  } catch {}
  try {
    const ta = document.createElement("textarea");
    ta.value = value;
    ta.setAttribute("readonly", "");
    ta.style.position = "fixed";
    ta.style.left = "-9999px";
    document.body.appendChild(ta);
    ta.select();
    document.execCommand("copy");
    document.body.removeChild(ta);
    showToast(successMsg);
    return true;
  } catch {
    showToast("Copy failed on this browser.");
    return false;
  }
}

export function debounce(fn, waitMs = 180) {
  let timerId = null;
  return function (...args) {
    if (timerId) clearTimeout(timerId);
    timerId = setTimeout(() => {
      timerId = null;
      fn.apply(this, args);
    }, waitMs);
  };
}

export function formatSecondsMMSS(totalSec) {
  const s = Math.max(0, Math.floor(totalSec));
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return `${String(m).padStart(2, "0")}:${String(rem).padStart(2, "0")}`;
}

export function formatReplayDurationMs(ms) {
  const totalSec = Math.max(0, Math.floor((Number(ms) || 0) / 1000));
  const m = String(Math.floor(totalSec / 60)).padStart(2, "0");
  const s = String(totalSec % 60).padStart(2, "0");
  return `${m}:${s}`;
}

export function getMinimumSelectableCalendarDate() {
  const d = new Date();
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}`;
}

export function formatCountdownRemaining(deadlineIso) {
  if (!deadlineIso) return "";
  const diffMs = new Date(deadlineIso).getTime() - Date.now();
  if (diffMs <= 0) return "Expired";
  const totalSec = Math.floor(diffMs / 1000);
  const days = Math.floor(totalSec / 86400);
  const hours = Math.floor((totalSec % 86400) / 3600);
  const mins = Math.floor((totalSec % 3600) / 60);
  const secs = totalSec % 60;
  return `${days}d ${String(hours).padStart(2, "0")}h ${String(mins).padStart(2, "0")}m ${String(secs).padStart(2, "0")}s remaining`;
}

let toastTimeoutId = null;
export function showToast(msg) {
  const el = document.getElementById("toastBanner");
  if (!el) return;
  el.textContent = msg;
  el.style.display = "block";
  if (toastTimeoutId) clearTimeout(toastTimeoutId);
  toastTimeoutId = setTimeout(() => {
    el.style.display = "none";
  }, 4500);
}

export function openEmailPreviewModal(
  previewUrl,
  subjectText = "Official Email Notification",
  metaText = "",
  inlineHtml = ""
) {
  const modal = document.getElementById("emailPreviewModalBackdrop");
  const frame = document.getElementById("emailPreviewIframe");
  const subjEl = document.getElementById("emailPreviewModalSubject");
  const metaEl = document.getElementById("emailPreviewModalMeta");
  const linkEl = document.getElementById("emailPreviewOpenTabLink");
  if (!modal || !frame) return;
  if (subjEl) subjEl.textContent = subjectText || "Official Email Notification";
  if (metaEl) metaEl.textContent = metaText || "";
  if (previewUrl) {
    frame.removeAttribute("srcdoc");
    frame.src = previewUrl;
    if (linkEl) {
      linkEl.style.display = "inline-flex";
      linkEl.href = previewUrl;
    }
  } else if (inlineHtml) {
    frame.removeAttribute("src");
    frame.srcdoc = inlineHtml;
    if (linkEl) linkEl.style.display = "none";
  } else {
    frame.removeAttribute("srcdoc");
    frame.src = "about:blank";
    if (linkEl) linkEl.style.display = "none";
  }
  modal.style.display = "flex";
}

export function closeEmailPreviewModal() {
  const modal = document.getElementById("emailPreviewModalBackdrop");
  const frame = document.getElementById("emailPreviewIframe");
  if (frame) {
    frame.removeAttribute("srcdoc");
    frame.src = "about:blank";
  }
  if (modal) modal.style.display = "none";
}

export function computeNameInitials(fullName, fallbackEmail = "") {
  const clean = String(fullName || "").trim();
  if (clean) {
    const parts = clean.split(/\s+/).filter(Boolean);
    if (parts.length >= 2) {
      return `${parts[0][0]}${parts[parts.length - 1][0]}`.toUpperCase();
    }
    return parts[0].slice(0, 2).toUpperCase();
  }
  const emailPrefix = String(fallbackEmail || "").split("@")[0].trim();
  return emailPrefix ? emailPrefix.slice(0, 2).toUpperCase() : "CA";
}

export function createAvatarSvgDataUrl(initials, bgHex) {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="160" viewBox="0 0 160 160">
    <rect width="160" height="160" rx="24" fill="${bgHex}"/>
    <circle cx="80" cy="58" r="28" fill="rgba(255,255,255,0.24)"/>
    <path d="M32 138 C32 104 128 104 128 138" fill="rgba(255,255,255,0.24)"/>
    <text x="80" y="92" text-anchor="middle" fill="#ffffff" font-family="Inter, sans-serif" font-weight="700" font-size="34">${initials}</text>
  </svg>`;
  return "data:image/svg+xml;utf8," + encodeURIComponent(svg);
}

export function compressPhotoTo160Jpeg(sourceImgOrVideo, callback) {
  try {
    const cv = document.createElement("canvas");
    cv.width = 160;
    cv.height = 160;
    const ctx = cv.getContext("2d");
    ctx.drawImage(sourceImgOrVideo, 0, 0, 160, 160);
    const compressed = cv.toDataURL("image/jpeg", 0.72);
    callback(compressed);
  } catch {
    callback(null);
  }
}

export function computeDifficultyRatioBreakdown(levelStr, totalCount) {
  const lv = String(levelStr || "Medium").toLowerCase();
  let resumePct = 50;
  let unknownPct = 50;
  if (lv.startsWith("beg")) {
    resumePct = 70;
    unknownPct = 30;
  } else if (lv.startsWith("adv") || lv.startsWith("hard")) {
    resumePct = 30;
    unknownPct = 70;
  }
  const resumeCount = Math.min(
    totalCount,
    Math.max(0, Math.floor((totalCount * resumePct) / 100 + 0.5))
  );
  const unknownCount = totalCount - resumeCount;
  return { resumePct, unknownPct, resumeCount, unknownCount, totalCount };
}

export function cleanSpokenTextForTts(raw) {
  return String(raw || "")
    .replace(/[*_`#]+/g, "")
    .replace(/\s+/g, " ")
    .trim();
}

export function bytesToHex(bytes) {
  return Array.from(bytes)
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}

export function generateSaltHex(byteLength = 16) {
  const arr = new Uint8Array(byteLength);
  if (window.crypto && window.crypto.getRandomValues) {
    window.crypto.getRandomValues(arr);
  } else {
    for (let i = 0; i < byteLength; i++) arr[i] = Math.floor(Math.random() * 256);
  }
  return bytesToHex(arr);
}

export async function computePbkdf2Sha256Hash(secretText, saltHex, iterations = 10000) {
  try {
    if (window.crypto && window.crypto.subtle) {
      const enc = new TextEncoder();
      const keyMaterial = await window.crypto.subtle.importKey(
        "raw",
        enc.encode(secretText),
        { name: "PBKDF2" },
        false,
        ["deriveBits"]
      );
      const derivedBits = await window.crypto.subtle.deriveBits(
        {
          name: "PBKDF2",
          salt: enc.encode(saltHex),
          iterations,
          hash: "SHA-256"
        },
        keyMaterial,
        256
      );
      return bytesToHex(new Uint8Array(derivedBits));
    }
  } catch {}
  let h = 2166136261;
  const combo = `${saltHex}:${secretText}`;
  for (let i = 0; i < combo.length; i++) {
    h ^= combo.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return `pbkdf2_fallback_${(h >>> 0).toString(16)}`;
}

export async function computeSha256TokenDigest(inputStr) {
  try {
    if (window.crypto && window.crypto.subtle) {
      const digest = await window.crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(inputStr)
      );
      return bytesToHex(new Uint8Array(digest));
    }
  } catch {}
  return `sha256_fallback_${btoa(unescape(encodeURIComponent(inputStr))).slice(0, 32)}`;
}

export function generateSyntheticWavDataUrl(durationSec = 2) {
  const sampleRate = 4000;
  const numSamples = sampleRate * Math.max(1, Math.min(3, durationSec));
  const buffer = new ArrayBuffer(44 + numSamples * 2);
  const view = new DataView(buffer);
  const writeStr = (offset, s) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };
  writeStr(0, "RIFF");
  view.setUint32(4, 36 + numSamples * 2, true);
  writeStr(8, "WAVE");
  writeStr(12, "fmt ");
  view.setUint32(16, 16, true);
  view.setUint16(20, 1, true);
  view.setUint16(22, 1, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * 2, true);
  view.setUint16(32, 2, true);
  view.setUint16(34, 16, true);
  writeStr(36, "data");
  view.setUint32(40, numSamples * 2, true);
  for (let i = 0; i < numSamples; i++) {
    const t = i / sampleRate;
    const sample = Math.sin(2 * Math.PI * 340 * t) * Math.exp(-t * 0.6) * 0.25;
    view.setInt16(44 + i * 2, sample * 32767, true);
  }
  const bytes = new Uint8Array(buffer);
  let binary = "";
  for (let i = 0; i < bytes.byteLength; i++) binary += String.fromCharCode(bytes[i]);
  return "data:audio/wav;base64," + btoa(binary);
}

export function sanitizeResumeText(raw) {
  const src = String(raw || "").trim();
  if (!src) {
    return { isCorruptedBinary: false, cleanText: "", excerpt: "—" };
  }
  const binaryMarkers = [
    "[Content_Types].xml",
    "word/document.xml",
    "_rels/.rels",
    "docProps/core.xml",
    "stylesWithEffects.xml",
    "PK\u0003\u0004"
  ];
  const hasXmlArchiveMarkers =
    binaryMarkers.some((m) => src.includes(m)) ||
    /word\/[a-zA-Z0-9_-]+\.xml/.test(src);

  // Also check ratio of control/replacement/weird binary chars
  const weirdChars = (src.match(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFD]/g) || []).length;
  if (hasXmlArchiveMarkers || (src.length > 40 && weirdChars / src.length > 0.04)) {
    return {
      isCorruptedBinary: true,
      cleanText:
        "Binary Word (.docx) archive payload detected instead of extracted plain text. Re-upload as PDF, DOCX, or TXT via the resume uploader for full readable text.",
      excerpt: "Uploaded Word document (preview unavailable — click card to view notice)"
    };
  }

  const normalized = src
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  const singleLine = normalized.replace(/\s+/g, " ");
  const excerpt = singleLine.length > 135 ? `${singleLine.slice(0, 132)}...` : singleLine;
  return {
    isCorruptedBinary: false,
    cleanText: normalized,
    excerpt
  };
}

export function formatCandidateOutcomeBadge(app) {
  if (!app) return { label: "Pending", chipClass: "amber", passed: false };
  if (app.flagged || app.status === "ATTEMPT_FLAGGED") {
    return { label: "Fail • Flagged", chipClass: "danger", passed: false };
  }
  if (app.status === "REJECTED" || app.status === "STAGE1_REJECTED_AUTO") {
    return {
      label: app.status === "STAGE1_REJECTED_AUTO" ? "Below Cutoff" : "Rejected",
      chipClass: "danger",
      passed: false
    };
  }
  if (app.status === "ATTEMPT_COMPLETED") {
    const dec = String(app.selectionDecision || "").toLowerCase();
    const scoreNum = typeof app.totalScore === "number" ? app.totalScore : -1;
    const passCutoff = Number(window.__PORTAL_PASS_CUTOFF || 65);
    const isPass =
      dec.includes("select") ||
      dec.includes("pass") ||
      dec.includes("shortlist") ||
      dec.includes("strong") ||
      dec.includes("recommend") ||
      (scoreNum >= passCutoff && !dec.includes("reject") && !dec.includes("not"));
    if (isPass) {
      return {
        label: app.selectionDecision ? `Pass • ${app.selectionDecision}` : "Pass",
        chipClass: "emerald",
        passed: true
      };
    }
    return {
      label: app.selectionDecision ? `Fail • ${app.selectionDecision}` : "Fail • Below Cutoff",
      chipClass: "danger",
      passed: false
    };
  }
  if (app.status === "APPROVED_FOR_INTERVIEW") {
    return { label: "Approved • Awaiting Interview", chipClass: "violet", passed: false };
  }
  if (app.status === "IDENTITY_REVIEW_REQUIRED") {
    return { label: "Identity Review", chipClass: "danger", passed: false };
  }
  return { label: "Pending Verification", chipClass: "amber", passed: false };
}

export function evaluateInterviewAccessWindow(app, role, nowMs = Date.now()) {
  if (!app) {
    return {
      allowed: false,
      mode: "FLEXIBLE",
      state: "MISSING",
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason: "Application record not found."
    };
  }
  if (app.status === "ATTEMPT_COMPLETED") {
    return {
      allowed: false,
      mode: "COMPLETED",
      state: "DONE",
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason: "Single attempt already completed."
    };
  }
  if (app.status === "ATTEMPT_FLAGGED") {
    return {
      allowed: false,
      mode: "COMPLETED",
      state: "FLAGGED",
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason: "Attempt locked due to proctoring violations."
    };
  }
  if (app.status === "REJECTED" || app.status === "STAGE1_REJECTED_AUTO") {
    return {
      allowed: false,
      mode: "FLEXIBLE",
      state: app.status,
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason:
        app.status === "STAGE1_REJECTED_AUTO"
          ? "Stage-1 resume match fell below the 40% cutoff."
          : "Application declined."
    };
  }
  if (app.status !== "APPROVED_FOR_INTERVIEW") {
    return {
      allowed: false,
      mode: "FLEXIBLE",
      state: "WAITING_APPROVAL",
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason: "Awaiting administrator approval."
    };
  }
  if (!role || role.status === "COMPLETED_RESULTS_RELEASED") {
    return {
      allowed: false,
      mode: "TIMED",
      state: "CLOSED_ROLE",
      startIso: null,
      endIso: null,
      countdownTargetIso: null,
      reason: "Assessment window for this role has closed."
    };
  }

  const slot = app.scheduledSlot || null;
  const explicitlyFlexible = slot?.accessMode === "FLEXIBLE" && !role.isTimedInterview;
  const isTimed =
    !explicitlyFlexible &&
    (slot?.accessMode === "TIMED" ||
      Boolean(role.isTimedInterview) ||
      Boolean(slot?.startIso && slot?.endIso));

  if (!isTimed) {
    if (role.status === "APPLICATIONS_CLOSED_COUNTDOWN" && role.deadlineIso) {
      const deadlineMs = Date.parse(role.deadlineIso);
      if (!Number.isNaN(deadlineMs) && nowMs > deadlineMs) {
        return {
          allowed: false,
          mode: "FLEXIBLE",
          state: "EXPIRED",
          startIso: null,
          endIso: role.deadlineIso,
          countdownTargetIso: null,
          reason: "Role cutoff deadline has passed."
        };
      }
    }
    return {
      allowed: true,
      mode: "FLEXIBLE",
      state: "OPEN",
      startIso: null,
      endIso: role.deadlineIso || null,
      countdownTargetIso: role.deadlineIso || null,
      reason: "Open anytime (single attempt)."
    };
  }

  const startIso = slot?.startIso || role.timedStartIso || null;
  const endIso = slot?.endIso || role.timedEndIso || role.deadlineIso || null;
  const startMs = startIso ? Date.parse(startIso) : NaN;
  const endMs = endIso ? Date.parse(endIso) : NaN;

  if (!Number.isNaN(startMs) && nowMs < startMs) {
    return {
      allowed: false,
      mode: "TIMED",
      state: "BEFORE_WINDOW",
      startIso,
      endIso,
      countdownTargetIso: startIso,
      reason: `Ticket activates on ${new Date(startMs).toLocaleString()}.`
    };
  }
  if (!Number.isNaN(endMs) && nowMs > endMs) {
    return {
      allowed: false,
      mode: "TIMED",
      state: "EXPIRED",
      startIso,
      endIso,
      countdownTargetIso: null,
      reason: `Ticket expired on ${new Date(endMs).toLocaleString()}.`
    };
  }

  return {
    allowed: true,
    mode: "TIMED",
    state: "OPEN",
    startIso,
    endIso,
    countdownTargetIso: endIso,
    reason: "Ticket active — ready to launch."
  };
}
