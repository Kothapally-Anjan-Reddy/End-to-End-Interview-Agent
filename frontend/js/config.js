/* ==========================================================================
   Frontend Constants, API Endpoint Resolver, Voice Personas & Proctor Maps
   ========================================================================== */

export const STORAGE_KEY_V7 = "END_TO_END_INTERVIEW_AGENT_STATE_V8";
export const AUTH_SESSION_KEY = "END_TO_END_INTERVIEW_AGENT_SESSION_V8";
export const DEVICE_ACCOUNTS_KEY = "END_TO_END_INTERVIEW_AGENT_ACCOUNTS_V8";
export const THEME_STORAGE_KEY = "PORTAL_THEME_V8";

export const QUESTION_ANSWER_DURATION_SECONDS = 105; // 01:45 turn timer per question
export const MAX_INTERVIEW_DURATION_SECONDS = 600; // Strict 10:00 total dynamic interview cap
export const CONTINUOUS_VIOLATION_LIMIT_SECONDS = 60; // 01:00 continuous absence/violation limit
export const MAX_TAB_SWITCH_STRIKES = 5;
export const MAX_IDENTITY_GATE_TRIALS = 5;

export const REQUIRED_CLOSING_SPEECH =
  "Thank you for attending the test. All of your responses have been recorded cleanly, and your further details and official results will be notified here in the app as well as through email.";

export const PROCTOR_COUNTER_MAP = {
  tab_switch: "tabSwitchCount",
  window_blur: "windowBlurCount",
  fullscreen_exit: "fullscreenExitCount",
  multiple_faces: "multipleFacesCount",
  phone_detected: "phoneDetectedCount",
  camera_covered: "cameraCoveredCount",
  not_in_camera: "notInCameraCount",
  identity_mismatch: "identityMismatchCount",
  copy_paste: "copyPasteAttemptCount"
};

export const PROCTOR_LABEL_MAP = {
  tab_switch: "Out of Tab / Tab Switch",
  window_blur: "Window Focus Lost",
  fullscreen_exit: "Fullscreen Exited",
  multiple_faces: "Multiple Faces / Half-Face",
  phone_detected: "Phone / Secondary Device",
  camera_covered: "Camera Lens Covered",
  not_in_camera: "Not Visible in Camera",
  identity_mismatch: "Biometric Identity Mismatch",
  copy_paste: "Copy / Paste Attempt"
};

export const VOICE_PERSONAS = {
  aria_female: {
    id: "aria_female",
    gender: "female",
    label: "Aria (Woman 1 • Natural Warm)",
    pitch: 1.06,
    rate: 1.0,
    geminiVoice: "Aoede",
    preferredNames: ["Aria", "Jenny", "Google US English", "Samantha", "Zira", "Female"]
  },
  elena_female: {
    id: "elena_female",
    gender: "female",
    label: "Elena (Woman 2 • Crisp Executive)",
    pitch: 0.96,
    rate: 0.96,
    geminiVoice: "Leda",
    preferredNames: ["Google UK English Female", "Sonia", "Libby", "Karen", "Victoria", "Hazel", "Susan"]
  },
  marcus_male: {
    id: "marcus_male",
    gender: "male",
    label: "Marcus (Man 1 • Confident Baritone)",
    pitch: 0.92,
    rate: 0.99,
    geminiVoice: "Puck",
    preferredNames: ["Guy", "Christopher", "Google UK English Male", "Mark", "Alex", "Daniel"]
  },
  arjun_male: {
    id: "arjun_male",
    gender: "male",
    label: "Arjun (Man 2 • Deep Tech Lead)",
    pitch: 0.82,
    rate: 0.94,
    geminiVoice: "Charon",
    preferredNames: ["Rishi", "Prabhat", "David", "George", "Sean", "Ravi"]
  }
};

export function getApiBaseUrl() {
  const globalOverride = typeof window !== "undefined" ? String(window.PORTAL_API_BASE || "").trim() : "";
  if (globalOverride) return globalOverride.replace(/\/+$/, "");

  const metaEl = typeof document !== "undefined" ? document.querySelector('meta[name="portal-api-base"]') : null;
  const metaVal = metaEl ? String(metaEl.getAttribute("content") || "").trim() : "";
  if (metaVal) return metaVal.replace(/\/+$/, "");

  if (typeof window !== "undefined" && window.location?.origin?.startsWith("http")) {
    return window.location.origin;
  }
  return "";
}

export function apiUrl(endpointPath) {
  if (!endpointPath) return getApiBaseUrl();
  if (/^https?:\/\//i.test(endpointPath)) return endpointPath;
  const base = getApiBaseUrl();
  const normalized = endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`;
  return `${base}${normalized}`;
}
