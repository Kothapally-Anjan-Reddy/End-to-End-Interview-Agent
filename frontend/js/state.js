/* ==========================================================================
   Central Application State, Session Persistence (Reload Fix) & Telemetry
   ========================================================================== */

import {
  AUTH_SESSION_KEY,
  DEVICE_ACCOUNTS_KEY,
  PROCTOR_COUNTER_MAP,
  PROCTOR_LABEL_MAP,
  QUESTION_ANSWER_DURATION_SECONDS,
  THEME_STORAGE_KEY
} from "./config.js";
import { computeNameInitials, formatSecondsMMSS } from "./utils.js";

export function createEmptyProctorTelemetry() {
  return {
    tabSwitchCount: 0,
    windowBlurCount: 0,
    fullscreenExitCount: 0,
    multipleFacesCount: 0,
    phoneDetectedCount: 0,
    cameraCoveredCount: 0,
    notInCameraCount: 0,
    identityMismatchCount: 0,
    copyPasteAttemptCount: 0,
    maxContinuousAbsenceSec: 0,
    totalViolationsCount: 0,
    timeline: [],
    milestones: []
  };
}

export const portalSyncBus =
  typeof BroadcastChannel !== "undefined" ? new BroadcastChannel("AI_PORTAL_REALTIME_BUS") : null;

export const appState = {
  portalState: null,
  serverConfig: {
    geminiModelName: "gemini-2.5-flash",
    geminiKeyConfigured: false,
    databaseEngine: "postgresql_ready",
    databaseUrlMasked: "localhost:5432/end_to_end_interview_agent",
    storageUsedMb: 0.04,
    maxStorageMb: 1024,
    storageWarnThresholdPct: 80,
    portalMode: "automatic",
    isAutomaticMode: true,
    autoResumeMinFit: 40,
    passScoreCutoff: 65
  },

  activePortalRole: null, // "CANDIDATE" | "ADMIN" | null
  currentCandidateEmail: null,
  currentCandidateSessionHash: null,
  rememberMeOnDevice: true,
  sidebarCollapsed: false,
  candidateAppFilterStatus: "ALL",
  candidateRoleCategoryFilter: "ALL",
  candidateRoleSearchQuery: "",
  candidateNotificationsCache: [],
  adminNotificationsCache: [],
  isNotifPopoverOpen: false,

  activeCandidateRoute: "roles",
  activeAdminRoute: "dashboard",
  adminAppFilterRole: "ALL",
  adminVerifyAttemptFilter: "ALL",
  adminVerifyMinFitPct: 40,
  adminReportScoreCutoff: 65,
  adminReportFilterEnabled: true,
  adminReportSelectedByRole: {},
  routeHistoryStack: [],

  selectedAdminReportRoleId: null,
  selectedAdminCompletedRoleId: null,
  selectedCandidateAttemptId: null,

  appFormStream: null,
  pendingAppPhotoDataUrl: "",
  hasUploadedOrCapturedAppPhoto: false,

  // Live Interview Session State
  activeInterviewAppId: null,
  activeInterviewRole: null,
  sessionQuestions: [],
  currentQuestionIndex: 0,
  currentSessionAnswers: [],
  isCodingStageActive: false,
  currentCodingSubmission: null,
  isInterviewRunning: false,
  onboardingActive: false,
  onboardingSlideIndex: 1,
  permissionsGranted: false,
  examMediaStream: null,

  // Turn & Timer State
  isBotCurrentlySpeaking: false,
  botSpeechIntervalId: null,
  answerTimerSecondsLeft: QUESTION_ANSWER_DURATION_SECONDS,
  isAnswerTimerTicking: false,
  answerTimerIntervalId: null,
  hasAnswerTimerStartedForCurrentQ: false,
  interviewStartTimestampMs: 0,
  globalInterviewClockIntervalId: null,
  currentDynamicQuestion: null,
  silenceRetriesOnCurrent: 0,
  followUpsOnCurrentTopic: 0,
  targetGuidelineCount: 5,
  totalAdaptiveTurns: 0,
  isSubmittingQuestion: false,

  // Proctoring State
  tabSwitchStrikes: 0,
  faceProctorState: "VERIFIED",
  continuousViolationSeconds: 0,
  proctoringIntervalId: null,
  liveCameraAnimFrameId: null,
  examProctorGraceUntilMs: 0,
  windowBlurConfirmTimerId: null,
  fullscreenExitConfirmTimerId: null,
  lastVisionAlertToastAt: 0,
  currentLiveBiometricMatchPct: 0.0,
  latestDetectedFaceBox: null,
  latestVisionStatusReason: "Initializing camera verification...",
  lastBackendVisionCheckAt: 0,
  lastDeepVisionCheckAt: 0,
  visionCheckInFlight: false,
  lastProctorViolationTimestamp: 0,
  latestPhoneDetected: false,
  preGateFailureCount: 0,
  lastCapturedGateFrameUrl: "",
  sessionReasoningTraces: [],
  proctorTelemetry: createEmptyProctorTelemetry(),
  lastBadVisualEpisodeState: null,
  lastBadVisualEpisodeLoggedAt: 0,

  // Audio / Speech / Video Recording State
  currentPersonaKey: "aria_female",
  speechRecognition: null,
  isMicListening: false,
  spokenFinalSegments: [],
  spokenInterimSegment: "",
  userHasManuallyTyped: false,
  mediaRecorder: null,
  recordedChunks: [],
  latestAudioDataUrl: null,
  recordingSeconds: 0,
  recordingTickerId: null,
  waveformAnimId: null,
  globalDeadlineTickerId: null,

  sessionMixAudioCtx: null,
  sessionMixDest: null,
  sessionMicMixSource: null,
  sessionVideoRecorder: null,
  sessionVideoChunks: [],
  sessionVideoStartMs: 0,

  // Coding Replay State
  codingStageStartMs: 0,
  codingReplayFrames: [],
  lastRecordedCodeSnapshot: "",
  codingReplayDebounceId: null,

  // Notification & Storage Caches
  lastCandidateNotifSig: "",
  candidateNotifFetchInFlight: false,
  latestModalVideosCache: [],

  // Floating Camera State
  isCameraFloating: false,
  isCameraAnimating: false,
  floatingCamPos: null
};

export function resetProctorTelemetry() {
  appState.proctorTelemetry = createEmptyProctorTelemetry();
  appState.lastBadVisualEpisodeState = null;
  appState.lastBadVisualEpisodeLoggedAt = 0;
}

function getInterviewVideoOffsetSec() {
  const baseMs = appState.sessionVideoStartMs || appState.interviewStartTimestampMs || 0;
  return baseMs ? Math.max(0, Math.round((Date.now() - baseMs) / 1000)) : 0;
}

export function recordSessionMilestone(kind, label, detail = "") {
  if (!appState.proctorTelemetry) appState.proctorTelemetry = createEmptyProctorTelemetry();
  if (!Array.isArray(appState.proctorTelemetry.milestones)) {
    appState.proctorTelemetry.milestones = [];
  }
  const atSec = getInterviewVideoOffsetSec();
  if (appState.proctorTelemetry.milestones.length < 120) {
    appState.proctorTelemetry.milestones.push({
      atSec,
      timeLabel: formatSecondsMMSS(atSec),
      kind: String(kind || "EVENT"),
      label: String(label || kind || "Milestone"),
      detail: String(detail || "")
    });
  }
}

export function recordProctorIncident(typeKey, detail = "") {
  if (!appState.isInterviewRunning) return;
  const field = PROCTOR_COUNTER_MAP[typeKey];
  if (field && typeof appState.proctorTelemetry[field] === "number") {
    appState.proctorTelemetry[field] += 1;
  }
  appState.proctorTelemetry.totalViolationsCount += 1;
  const atSec = getInterviewVideoOffsetSec();
  if (appState.proctorTelemetry.timeline.length < 80) {
    appState.proctorTelemetry.timeline.push({
      atSec,
      timeLabel: formatSecondsMMSS(atSec),
      type: typeKey,
      label: PROCTOR_LABEL_MAP[typeKey] || typeKey,
      detail: detail || PROCTOR_LABEL_MAP[typeKey] || "Integrity Alert"
    });
  }
}

export function getDeviceRememberedAccounts() {
  try {
    const raw = localStorage.getItem(DEVICE_ACCOUNTS_KEY);
    if (raw) {
      const list = JSON.parse(raw);
      if (Array.isArray(list)) return list;
    }
  } catch {}
  return [];
}

export function saveDeviceRememberedAccount(account) {
  if (!account || !account.email) return;
  const cleanEmail = String(account.email).trim().toLowerCase();
  const cleanRole = account.role === "ADMIN" ? "ADMIN" : "CANDIDATE";
  const list = getDeviceRememberedAccounts().filter((a) => {
    const e = String(a.email || "").trim().toLowerCase();
    const r = a.role === "ADMIN" ? "ADMIN" : "CANDIDATE";
    return !(e === cleanEmail && r === cleanRole);
  });
  list.unshift({
    role: cleanRole,
    email: cleanEmail,
    fullName: (account.fullName || "").trim() || (cleanRole === "ADMIN" ? "Administrator" : cleanEmail.split("@")[0]),
    avatarColor: account.avatarColor || (cleanRole === "ADMIN" ? "#059669" : "#2563eb"),
    initials: account.initials || computeNameInitials(account.fullName, cleanEmail),
    photoDataUrl: account.photoDataUrl || ""
  });
  try {
    localStorage.setItem(DEVICE_ACCOUNTS_KEY, JSON.stringify(list.slice(0, 8)));
  } catch {}
}

export function removeDeviceRememberedAccount(email, role = null) {
  if (!email) return;
  const cleanEmail = String(email).trim().toLowerCase();
  const cleanRole = role ? (role === "ADMIN" ? "ADMIN" : "CANDIDATE") : null;
  const list = getDeviceRememberedAccounts().filter((a) => {
    const e = String(a.email || "").trim().toLowerCase();
    const r = a.role === "ADMIN" ? "ADMIN" : "CANDIDATE";
    if (cleanRole) return !(e === cleanEmail && r === cleanRole);
    return e !== cleanEmail;
  });
  try {
    localStorage.setItem(DEVICE_ACCOUNTS_KEY, JSON.stringify(list));
  } catch {}
}

const READ_NOTIFS_KEY_PREFIX = "END_TO_END_READ_NOTIFS_V8_";

function resolveNotifScopeKey(scopeKey = "") {
  const direct = String(scopeKey || "").trim().toLowerCase();
  if (direct) return direct;
  if (appState.activePortalRole === "ADMIN") {
    return `admin_${(appState.portalState?.admin?.email || "admin").trim().toLowerCase()}`;
  }
  return `cand_${(appState.currentCandidateEmail || "guest").trim().toLowerCase()}`;
}

export function getReadNotificationIds(scopeKey = "") {
  try {
    const raw = localStorage.getItem(READ_NOTIFS_KEY_PREFIX + resolveNotifScopeKey(scopeKey));
    const parsed = JSON.parse(raw || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

export function markNotificationAsRead(notifId, scopeKey = "") {
  if (!notifId) return;
  const idStr = String(notifId);
  const existing = getReadNotificationIds(scopeKey);
  if (existing.includes(idStr)) return;
  const next = [idStr, ...existing].slice(0, 250);
  try {
    localStorage.setItem(READ_NOTIFS_KEY_PREFIX + resolveNotifScopeKey(scopeKey), JSON.stringify(next));
  } catch {}
}

export function markAllNotificationsAsRead(notifIds = [], scopeKey = "") {
  const merged = new Set(getReadNotificationIds(scopeKey));
  (notifIds || []).forEach((id) => {
    if (id) merged.add(String(id));
  });
  try {
    localStorage.setItem(
      READ_NOTIFS_KEY_PREFIX + resolveNotifScopeKey(scopeKey),
      JSON.stringify(Array.from(merged).slice(0, 250))
    );
  } catch {}
}

export function appBelongsToCurrentCandidate(app, cand = null) {
  const emailTarget = String(cand?.email || appState.currentCandidateEmail || "").trim().toLowerCase();
  if (!app || !emailTarget) return false;
  const owner = String(app.ownerEmail || app.candidateEmail || "").trim().toLowerCase();
  return owner === emailTarget;
}

export function getActiveCandidateObject() {
  if (!appState.portalState) appState.portalState = { candidates: {}, roles: [], applications: [] };
  if (!appState.portalState.candidates) appState.portalState.candidates = {};
  const targetEmail = (appState.currentCandidateEmail || "").trim().toLowerCase();
  if (!targetEmail) return null;

  if (appState.portalState.candidates[targetEmail]) {
    return appState.portalState.candidates[targetEmail];
  }
  const foundKey = Object.keys(appState.portalState.candidates).find(
    (k) => k.trim().toLowerCase() === targetEmail
  );
  if (foundKey) {
    appState.currentCandidateEmail = foundKey;
    return appState.portalState.candidates[foundKey];
  }

  // Fallback from saved session snapshot or remembered device accounts so reload never drops session
  const remembered = getDeviceRememberedAccounts().find(
    (a) => (a.email || "").trim().toLowerCase() === targetEmail
  );
  let snapshot = null;
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY) || localStorage.getItem(AUTH_SESSION_KEY);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed?.candidateSnapshot?.email?.toLowerCase() === targetEmail) {
        snapshot = parsed.candidateSnapshot;
      }
    }
  } catch {}

  const source = snapshot || remembered;
  if (source || appState.activePortalRole === "CANDIDATE") {
    const fallbackCand = {
      fullName: source?.fullName || targetEmail.split("@")[0],
      email: targetEmail,
      profileEmail: source?.profileEmail || targetEmail,
      avatarColor: source?.avatarColor || "#2563eb",
      initials: computeNameInitials(source?.fullName, targetEmail),
      photoDataUrl: "",
      mobile: source?.mobile || "",
      cityState: source?.cityState || "",
      address: source?.address || "",
      college: source?.college || "",
      branch: source?.branch || "",
      cgpa: source?.cgpa || "",
      gradYear: source?.gradYear || "",
      skills: source?.skills || "",
      resumeProjects: "",
      lastLoginIso: new Date().toISOString()
    };
    appState.portalState.candidates[targetEmail] = fallbackCand;
    return fallbackCand;
  }
  return null;
}

export function savePortalAuthSession() {
  let candidateSnapshot = null;
  if (appState.activePortalRole === "CANDIDATE" && appState.currentCandidateEmail) {
    const cand = appState.portalState?.candidates?.[appState.currentCandidateEmail];
    if (cand) {
      candidateSnapshot = {
        fullName: cand.fullName || "",
        email: cand.email || appState.currentCandidateEmail,
        profileEmail: cand.profileEmail || cand.email || appState.currentCandidateEmail,
        avatarColor: cand.avatarColor || "#2563eb",
        initials: cand.initials || computeNameInitials(cand.fullName, cand.email),
        mobile: cand.mobile || "",
        cityState: cand.cityState || "",
        address: cand.address || "",
        college: cand.college || "",
        branch: cand.branch || "",
        cgpa: cand.cgpa || "",
        gradYear: cand.gradYear || "",
        skills: cand.skills || ""
      };
    }
  }

  const payload = appState.activePortalRole
    ? JSON.stringify({
        activePortalRole: appState.activePortalRole,
        currentCandidateEmail: appState.currentCandidateEmail,
        currentCandidateSessionHash: appState.currentCandidateSessionHash,
        rememberMe: appState.rememberMeOnDevice !== false,
        candidateSnapshot,
        activeCandidateRoute: appState.activeCandidateRoute,
        activeAdminRoute: appState.activeAdminRoute,
        adminAppFilterRole: appState.adminAppFilterRole,
        selectedCandidateAttemptId: appState.selectedCandidateAttemptId,
        selectedAdminReportRoleId: appState.selectedAdminReportRoleId,
        activeInterviewAppId: appState.onboardingActive ? appState.activeInterviewAppId : null,
        onboardingActive: Boolean(appState.onboardingActive),
        onboardingSlideIndex: appState.onboardingSlideIndex || 1
      })
    : "";

  try {
    if (!payload || appState.rememberMeOnDevice === false) {
      localStorage.removeItem(AUTH_SESSION_KEY);
    } else {
      localStorage.setItem(AUTH_SESSION_KEY, payload);
    }
  } catch {}
  try {
    if (!payload) sessionStorage.removeItem(AUTH_SESSION_KEY);
    else sessionStorage.setItem(AUTH_SESSION_KEY, payload);
  } catch {}
}

export function clearPortalAuthSession() {
  try {
    localStorage.removeItem(AUTH_SESSION_KEY);
  } catch {}
  try {
    sessionStorage.removeItem(AUTH_SESSION_KEY);
  } catch {}
}

export function isAutomaticMode() {
  return String(appState.serverConfig?.portalMode || "automatic").toLowerCase() === "automatic";
}

export function getAutoResumeMinFit() {
  const n = Number(appState.serverConfig?.autoResumeMinFit);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 40;
}

export function getPassScoreCutoff() {
  const n = Number(appState.serverConfig?.passScoreCutoff);
  return Number.isFinite(n) && n > 0 ? Math.round(n) : 65;
}

export function restorePortalAuthSession() {
  let saved = null;
  try {
    const raw = sessionStorage.getItem(AUTH_SESSION_KEY) || localStorage.getItem(AUTH_SESSION_KEY);
    if (raw) saved = JSON.parse(raw);
  } catch {}

  const serverAuth = appState.portalState?.authSession;
  if (serverAuth && !serverAuth.authenticated) {
    if (saved) clearPortalAuthSession();
    appState.activePortalRole = null;
    appState.currentCandidateEmail = null;
    appState.currentCandidateSessionHash = null;
    return false;
  }

  let effectiveRole = saved?.activePortalRole || null;
  let effectiveEmail = saved?.currentCandidateEmail || null;
  if (serverAuth && serverAuth.authenticated) {
    effectiveRole = serverAuth.role;
    effectiveEmail = serverAuth.role === "CANDIDATE" ? serverAuth.email : null;
  }

  if (!effectiveRole) return false;
  appState.rememberMeOnDevice = saved ? saved.rememberMe !== false : true;

  const hash = String(window.location.hash || "");

  if (effectiveRole === "ADMIN") {
    if (isAutomaticMode()) {
      clearPortalAuthSession();
      return false;
    }
    appState.activePortalRole = "ADMIN";
    appState.currentCandidateEmail = null;
    appState.currentCandidateSessionHash = null;
    const validAdminRoutes = [
      "dashboard",
      "create-role",
      "active-roles",
      "applications",
      "completed-roles",
      "reports",
      "security"
    ];
    const hashRoute = hash.startsWith("#/admin/") ? hash.slice("#/admin/".length) : "";
    const chosen = validAdminRoutes.includes(hashRoute)
      ? hashRoute
      : validAdminRoutes.includes(saved?.activeAdminRoute)
      ? saved.activeAdminRoute
      : "dashboard";
    appState.activeAdminRoute = chosen;
    appState.adminAppFilterRole = saved?.adminAppFilterRole || "ALL";
    appState.selectedAdminReportRoleId = saved?.selectedAdminReportRoleId || null;
    savePortalAuthSession();
    try {
      window.history.replaceState({ portalRole: "ADMIN", route: chosen }, "", `#/admin/${chosen}`);
    } catch {}
    return true;
  }

  if (effectiveRole === "CANDIDATE" && effectiveEmail) {
    const targetEmail = effectiveEmail.trim().toLowerCase();
    appState.activePortalRole = "CANDIDATE";
    appState.currentCandidateEmail = targetEmail;
    appState.currentCandidateSessionHash = null;

    getActiveCandidateObject();

    const validCandRoutes = [
      "roles",
      "applications",
      "open-roles",
      "inbox",
      "interview",
      "results",
      "profile",
      "settings"
    ];
    const hashRoute = hash.startsWith("#/candidate/") ? hash.slice("#/candidate/".length) : "";
    let chosen = validCandRoutes.includes(hashRoute)
      ? hashRoute
      : validCandRoutes.includes(saved?.activeCandidateRoute)
      ? saved.activeCandidateRoute
      : "roles";

    // Preserve pre-interview studio onboarding across reloads if candidate was verifying camera/rules
    if (chosen === "interview") {
      const targetAppId = saved?.activeInterviewAppId;
      const app = (appState.portalState?.applications || []).find((a) => a.id === targetAppId);
      const role = app ? (appState.portalState?.roles || []).find((r) => r.id === app.roleId) : null;
      if (targetAppId && (!app || (app.status === "APPROVED_FOR_INTERVIEW" && role?.status !== "COMPLETED_RESULTS_RELEASED"))) {
        appState.activeInterviewAppId = targetAppId;
        appState.activeInterviewRole = role || null;
        appState.onboardingActive = true;
        appState.onboardingSlideIndex = 1;
      } else if (!appState.isInterviewRunning && !appState.onboardingActive) {
        chosen = "roles";
      }
    }

    appState.activeCandidateRoute = chosen;
    appState.selectedCandidateAttemptId = saved?.selectedCandidateAttemptId || null;
    savePortalAuthSession();
    try {
      window.history.replaceState({ portalRole: "CANDIDATE", route: chosen }, "", `#/candidate/${chosen}`);
    } catch {}
    return true;
  }

  return false;
}

export function applyThemeToDocument(theme) {
  const next = theme === "light" ? "light" : "dark";
  document.documentElement.setAttribute("data-theme", next);
  const btn = document.getElementById("themeToggleBtn");
  if (btn) btn.textContent = next === "light" ? "Dark Mode" : "Light Mode";
  syncSettingsControlsDom();
  try {
    window.dispatchEvent(new CustomEvent("portal-theme-changed", { detail: { theme: next } }));
  } catch {}
}

export function syncSettingsControlsDom() {
  const theme = document.documentElement.getAttribute("data-theme") === "dark" ? "dark" : "light";
  ["candThemeLightCard", "adminThemeLightCard"].forEach((id) => {
    document.getElementById(id)?.classList.toggle("active", theme === "light");
  });
  ["candThemeDarkCard", "adminThemeDarkCard"].forEach((id) => {
    document.getElementById(id)?.classList.toggle("active", theme === "dark");
  });
  ["candSettingsSidebarToggle", "adminSettingsSidebarToggle"].forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.checked = Boolean(appState.sidebarCollapsed);
  });
  const remEl = document.getElementById("candSettingsRememberToggle");
  if (remEl) remEl.checked = appState.rememberMeOnDevice !== false;
}

export function restoreThemePreference() {
  try {
    const saved = localStorage.getItem(THEME_STORAGE_KEY);
    if (saved === "light" || saved === "dark") {
      applyThemeToDocument(saved);
      return;
    }
  } catch {}
  applyThemeToDocument(document.documentElement.getAttribute("data-theme") || "light");
}

export function saveThemePreference(nextTheme) {
  const clean = nextTheme === "light" ? "light" : "dark";
  try {
    localStorage.setItem(THEME_STORAGE_KEY, clean);
  } catch {}
  applyThemeToDocument(clean);
}

const SIDEBAR_COLLAPSED_STORAGE_KEY = "PORTAL_SIDEBAR_COLLAPSED_V8";

export function applySidebarCollapseState(collapsed) {
  appState.sidebarCollapsed = Boolean(collapsed);
  const root = document.getElementById("appRootContainer");
  if (root) {
    root.classList.toggle("sidebar-collapsed", appState.sidebarCollapsed);
  }
  syncSettingsControlsDom();
}

export function restoreSidebarCollapsePreference() {
  try {
    const saved = localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
    applySidebarCollapseState(saved === "1");
  } catch {
    applySidebarCollapseState(false);
  }
}

export function toggleSidebarCollapsePreference() {
  const next = !appState.sidebarCollapsed;
  try {
    localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, next ? "1" : "0");
  } catch {}
  applySidebarCollapseState(next);
}

export function resolveCandidateAvatarPhotoUrl(cand = null) {
  const targetCand = cand || getActiveCandidateObject();
  if (!targetCand) return "";
  if (targetCand.photoDataUrl && String(targetCand.photoDataUrl).startsWith("data:image")) {
    return targetCand.photoDataUrl;
  }
  const apps = appState.portalState?.applications || [];
  const withPhoto = [...apps]
    .reverse()
    .find(
      (a) =>
        appBelongsToCurrentCandidate(a, targetCand) &&
        a.photoDataUrl &&
        String(a.photoDataUrl).startsWith("data:image")
    );
  return withPhoto ? withPhoto.photoDataUrl : "";
}
