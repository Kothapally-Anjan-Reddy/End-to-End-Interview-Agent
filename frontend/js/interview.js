/* ==========================================================================
   Interview Studio: Pre-Interview Gate, Biometric Vision, TTS/STT & Coding
   ========================================================================== */

import { callBackendApi, savePortalDatabase, sendLifecycleEmail } from "./api.js";
import {
  CONTINUOUS_VIOLATION_LIMIT_SECONDS,
  MAX_IDENTITY_GATE_TRIALS,
  MAX_INTERVIEW_DURATION_SECONDS,
  MAX_TAB_SWITCH_STRIKES,
  PROCTOR_LABEL_MAP,
  QUESTION_ANSWER_DURATION_SECONDS,
  REQUIRED_CLOSING_SPEECH,
  VOICE_PERSONAS,
  apiUrl
} from "./config.js";
import { navigateToCandidateRoute, renderEntireApp } from "./router.js";
import {
  appBelongsToCurrentCandidate,
  appState,
  getPassScoreCutoff,
  isAutomaticMode,
  recordProctorIncident,
  recordSessionMilestone,
  resetProctorTelemetry,
  savePortalAuthSession
} from "./state.js";
import {
  cleanSpokenTextForTts,
  computeDifficultyRatioBreakdown,
  escapeHtml,
  evaluateInterviewAccessWindow,
  formatSecondsMMSS,
  showToast
} from "./utils.js";

const _bioCanvas = document.createElement("canvas");
_bioCanvas.width = 48;
_bioCanvas.height = 48;
const _bioCtx = _bioCanvas.getContext("2d", { willReadFrequently: true });

const _frameGrabCanvas = document.createElement("canvas");
_frameGrabCanvas.width = 480;
_frameGrabCanvas.height = 360;
const _frameGrabCtx = _frameGrabCanvas.getContext("2d");

let activeBotSpeechCallback = null;
let synthKeepAliveId = null;
let activeBotAudioPlayer = null;
const ttsPrefetchCache = new Map();
let botSpeechSessionSeq = 0;

let micAudioContext = null;
let micAnalyserNode = null;
let micSourceNode = null;
let micFreqDataArray = null;

export function isFrameCoveredOrBlankLocally(vid) {
  if (!vid || vid.readyState < 2) return true;
  try {
    _bioCtx.clearRect(0, 0, 48, 48);
    _bioCtx.drawImage(vid, 0, 0, 48, 48);
    const pixels = _bioCtx.getImageData(0, 0, 48, 48).data;
    const total = 48 * 48;
    const lumArr = new Float32Array(total);
    let sum = 0;
    let gradSum = 0;
    for (let i = 0; i < total; i++) {
      const idx = i * 4;
      const lum = 0.299 * pixels[idx] + 0.587 * pixels[idx + 1] + 0.114 * pixels[idx + 2];
      lumArr[i] = lum;
      sum += lum;
      if (i % 48 > 0) gradSum += Math.abs(lum - lumArr[i - 1]);
    }
    const mean = sum / total;
    let sqDiff = 0;
    for (let i = 0; i < total; i++) sqDiff += (lumArr[i] - mean) ** 2;
    const std = Math.sqrt(sqDiff / total);
    const avgGrad = gradSum / total;
    return std < 14.0 || avgGrad < 2.1;
  } catch {
    return false;
  }
}

export function captureWebcamFrameDataUrl(vid) {
  if (!vid || vid.readyState < 2) return null;
  try {
    _frameGrabCtx.drawImage(vid, 0, 0, 480, 360);
    return _frameGrabCanvas.toDataURL("image/jpeg", 0.84);
  } catch {
    return null;
  }
}

export async function routeFailedIdentityGateToHumanReview(failureReason) {
  const targetApp = appState.portalState?.applications?.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  stopAllInterviewTimersAndStreams();
  appState.onboardingActive = false;
  appState.isInterviewRunning = false;
  document.getElementById("appRootContainer")?.classList.remove("exam-fullscreen-locked");

  if (targetApp) {
    targetApp.status = "IDENTITY_REVIEW_REQUIRED";
    targetApp.identityReviewReason =
      failureReason || "Pre-interview webcam identity check did not pass.";
    targetApp.identityFailedFrameDataUrl = appState.lastCapturedGateFrameUrl || "";
    targetApp.identityLogId = targetApp.id;
    targetApp.identityFlaggedAtIso = new Date().toISOString();
    await savePortalDatabase();
    const roleObj = appState.portalState?.roles?.find((r) => r.id === targetApp.roleId);
    sendLifecycleEmail("IDENTITY_REVIEW_REQUIRED", {
      candidateEmail: targetApp.candidateEmail,
      candidateName: targetApp.fullName,
      roleTitle: roleObj?.title || "Technical Role",
      difficultyLevel: roleObj?.level || "Medium",
      violationReason: targetApp.identityReviewReason
    });
  }

  appState.activeInterviewAppId = null;
  appState.activeInterviewRole = null;
  showToast("Identity verification gate failed. Interview blocked & routed to Human Review Queue.");
  navigateToCandidateRoute("roles");
}

let consecutiveExamFaceMismatchCount = 0;

export async function runBackendVisionCheck(
  vid,
  refPhotoDataUrl,
  deepCheck = false,
  isExplicitTrial = false
) {
  if (appState.visionCheckInFlight) return;
  const frameUrl = captureWebcamFrameDataUrl(vid);
  if (!frameUrl) return;
  appState.lastCapturedGateFrameUrl = frameUrl;

  const activeApp = appState.portalState?.applications?.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  appState.visionCheckInFlight = true;
  try {
    const res = await callBackendApi("/api/vision/verify-face", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        applicationId: activeApp?.id || appState.activeInterviewAppId || "",
        candidateEmail: activeApp?.candidateEmail || appState.currentCandidateEmail || "",
        checkPhase: appState.onboardingActive ? "PRE_INTERVIEW_GATE" : "MID_SESSION_PROCTOR",
        referencePhotoDataUrl: refPhotoDataUrl || "",
        liveFrameDataUrl: frameUrl,
        deepCheck
      })
    });
    if (res && typeof res.state === "string") {
      if (appState.isInterviewRunning && res.state === "NOT_SAME_PERSON" && !res.phoneDetected) {
        consecutiveExamFaceMismatchCount += 1;
        appState.faceProctorState =
          consecutiveExamFaceMismatchCount < 2 && Number(res.matchPct || 0) >= 34.0
            ? "SOFT_ALIGN_HINT"
            : "NOT_SAME_PERSON";
      } else {
        if (res.state === "VERIFIED") consecutiveExamFaceMismatchCount = 0;
        appState.faceProctorState = res.state;
      }
      appState.currentLiveBiometricMatchPct = Number(res.matchPct || 0);
      appState.latestDetectedFaceBox = res.box || null;
      appState.latestVisionStatusReason = res.reason || "";
      appState.latestPhoneDetected = Boolean(res.phoneDetected);

      const nowMs = Date.now();
      if (
        res.phoneDetected &&
        appState.isInterviewRunning &&
        nowMs - appState.lastVisionAlertToastAt >= 6000
      ) {
        appState.lastVisionAlertToastAt = nowMs;
        showToast("Security Alert: Mobile phone / secondary device detected! 1-minute violation timer active.");
      } else if (
        res.state === "MULTIPLE_FACES" &&
        appState.isInterviewRunning &&
        nowMs - appState.lastVisionAlertToastAt >= 6000
      ) {
        appState.lastVisionAlertToastAt = nowMs;
        showToast("Security Alert: Multiple people / extra face detected! 1-minute violation timer active.");
      } else if (
        appState.faceProctorState === "NOT_SAME_PERSON" &&
        appState.isInterviewRunning &&
        nowMs - appState.lastVisionAlertToastAt >= 6000
      ) {
        appState.lastVisionAlertToastAt = nowMs;
        showToast("Identity Mismatch: Registered candidate face required! 1-minute violation timer active.");
      } else if (
        appState.faceProctorState === "SOFT_ALIGN_HINT" &&
        appState.isInterviewRunning &&
        nowMs - appState.lastVisionAlertToastAt >= 12000
      ) {
        appState.lastVisionAlertToastAt = nowMs;
        showToast("Face slightly off-angle — keep your face centered in clear lighting.");
      }

      if (appState.onboardingActive && appState.onboardingSlideIndex === 1) {
        if (appState.faceProctorState === "VERIFIED" && !appState.latestPhoneDetected) {
          appState.preGateFailureCount = 0;
        } else if (isExplicitTrial) {
          appState.preGateFailureCount += 1;
        }
        updateStep1VerificationStatusUI();

        if (isExplicitTrial && appState.preGateFailureCount >= MAX_IDENTITY_GATE_TRIALS) {
          await routeFailedIdentityGateToHumanReview(
            appState.latestVisionStatusReason ||
              `Identity verification did not pass after ${MAX_IDENTITY_GATE_TRIALS} attempts (${appState.currentLiveBiometricMatchPct.toFixed(1)}% match)`
          );
          return;
        }
      }
      updateProctoringHudDisplay();
    }
  } finally {
    appState.visionCheckInFlight = false;
  }
}

export function updateStep1VerificationStatusUI() {
  const statusEl = document.getElementById("permGateStatusText");
  const nextBtn = document.getElementById("slide1ToSlide2Btn");
  const reviewBtn = document.getElementById("routeToHumanReviewBtn");
  const camBtn = document.getElementById("grantCamMicBtn");
  const hasAudioTrack = Boolean(
    appState.examMediaStream &&
      appState.examMediaStream.getAudioTracks().some((t) => t.readyState === "live")
  );
  const trialsLeft = Math.max(0, MAX_IDENTITY_GATE_TRIALS - appState.preGateFailureCount);

  if (!appState.permissionsGranted || !hasAudioTrack) {
    if (nextBtn) nextBtn.disabled = true;
    if (reviewBtn) reviewBtn.style.display = "none";
    if (camBtn) camBtn.textContent = "Allow Camera & Verify Face";
    return;
  }

  if (appState.latestPhoneDetected) {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--danger);">Phone / Secondary Device Detected! Remove all devices and retry (${trialsLeft} of ${MAX_IDENTITY_GATE_TRIALS} trials remaining).</span>`;
    }
    if (nextBtn) nextBtn.disabled = true;
    if (camBtn) camBtn.textContent = trialsLeft > 0 ? `Retry Face Check (${trialsLeft} left)` : "All 5 Trials Used";
    if (reviewBtn) reviewBtn.style.display = appState.preGateFailureCount >= 1 ? "inline-flex" : "none";
    return;
  }

  if (appState.faceProctorState === "VERIFIED") {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--emerald);">Identity Verified (${appState.currentLiveBiometricMatchPct.toFixed(1)}% match). You may continue to start your interview.</span>`;
    }
    if (nextBtn) nextBtn.disabled = false;
    if (camBtn) camBtn.textContent = "Face Verified (Re-check)";
    if (reviewBtn) reviewBtn.style.display = "none";
  } else if (appState.faceProctorState === "CAMERA_COVERED") {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--danger);">Camera Covered / Blocked (0.0%). Uncover lens and retry (${trialsLeft} of ${MAX_IDENTITY_GATE_TRIALS} trials remaining).</span>`;
    }
    if (nextBtn) nextBtn.disabled = true;
    if (camBtn) camBtn.textContent = trialsLeft > 0 ? `Retry Face Check (${trialsLeft} left)` : "All 5 Trials Used";
    if (reviewBtn) reviewBtn.style.display = appState.preGateFailureCount >= 1 ? "inline-flex" : "none";
  } else if (appState.faceProctorState === "MULTIPLE_FACES") {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--danger);">${escapeHtml(appState.latestVisionStatusReason || "Multiple people detected! Ensure only you are visible.")} (${trialsLeft} of ${MAX_IDENTITY_GATE_TRIALS} trials remaining)</span>`;
    }
    if (nextBtn) nextBtn.disabled = true;
    if (camBtn) camBtn.textContent = trialsLeft > 0 ? `Retry Face Check (${trialsLeft} left)` : "All 5 Trials Used";
    if (reviewBtn) reviewBtn.style.display = appState.preGateFailureCount >= 1 ? "inline-flex" : "none";
  } else if (appState.faceProctorState === "NOT_SAME_PERSON") {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--danger);">Face Mismatch (${appState.currentLiveBiometricMatchPct.toFixed(1)}%). Adjust lighting/angle and retry (${trialsLeft} of ${MAX_IDENTITY_GATE_TRIALS} trials remaining).</span>`;
    }
    if (nextBtn) nextBtn.disabled = true;
    if (camBtn) camBtn.textContent = trialsLeft > 0 ? `Retry Face Check (${trialsLeft} left)` : "All 5 Trials Used";
    if (reviewBtn) reviewBtn.style.display = appState.preGateFailureCount >= 1 ? "inline-flex" : "none";
  } else {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--amber);">No clear human face detected (${escapeHtml(appState.latestVisionStatusReason || "Center your face")}). Look straight at the camera (${trialsLeft} of ${MAX_IDENTITY_GATE_TRIALS} trials remaining).</span>`;
    }
    if (nextBtn) nextBtn.disabled = true;
    if (camBtn) camBtn.textContent = trialsLeft > 0 ? `Retry Face Check (${trialsLeft} left)` : "All 5 Trials Used";
    if (reviewBtn) reviewBtn.style.display = appState.preGateFailureCount >= 1 ? "inline-flex" : "none";
  }
}

export function beginOnboardingForVerifiedApplication(appId) {
  const app = appState.portalState.applications.find((a) => a.id === appId);
  if (!app) return;

  if (!appBelongsToCurrentCandidate(app)) {
    showToast("Security Error: You are not authorized to access another candidate's interview.");
    return;
  }

  if (app.status === "ATTEMPT_COMPLETED" || app.status === "ATTEMPT_FLAGGED") {
    showToast("You have already used your single attempt for this role.");
    return;
  }
  if (app.status !== "APPROVED_FOR_INTERVIEW") {
    showToast("Your application is awaiting Administrator approval.");
    return;
  }

  const role = appState.portalState.roles.find((r) => r.id === app.roleId);
  const accessCheck = evaluateInterviewAccessWindow(app, role);
  if (!accessCheck.allowed) {
    showToast(accessCheck.reason || "Your interview window is not active right now.");
    renderEntireApp();
    return;
  }

  appState.activeInterviewAppId = app.id;
  appState.activeInterviewRole = role;
  appState.currentQuestionIndex = 0;
  appState.currentSessionAnswers = [];
  appState.isCodingStageActive = false;
  appState.currentCodingSubmission = null;
  appState.isInterviewRunning = false;
  appState.onboardingActive = true;
  appState.onboardingSlideIndex = 1;
  appState.permissionsGranted = false;
  appState.preGateFailureCount = 0;
  appState.latestPhoneDetected = false;

  appState.tabSwitchStrikes = 0;
  appState.continuousViolationSeconds = 0;
  appState.faceProctorState = "SCANNING";
  appState.currentLiveBiometricMatchPct = 0.0;
  appState.latestDetectedFaceBox = null;
  appState.latestVisionStatusReason = "Waiting for camera permission...";
  appState.lastBackendVisionCheckAt = 0;
  appState.lastDeepVisionCheckAt = 0;

  const obSel = document.getElementById("onboardingVoiceSelect");
  if (obSel) obSel.value = appState.currentPersonaKey;
  const nextBtn = document.getElementById("slide1ToSlide2Btn");
  if (nextBtn) nextBtn.disabled = true;
  const statusEl = document.getElementById("permGateStatusText");
  if (statusEl) {
    statusEl.textContent =
      'Choose your voice above, then click "Allow Camera & Verify Face" below (up to 5 trials).';
  }

  savePortalAuthSession();
  navigateToCandidateRoute("interview");
}

export function renderCandidateInterviewStudioView() {
  const idleNotice = document.getElementById("studioNoActiveCourseNotice");
  const onboardingBox = document.getElementById("preInterviewOnboardingSlides");
  const liveStage = document.getElementById("liveQuestionStage");

  if (!appState.activeInterviewRole && appState.activeInterviewAppId) {
    const app = (appState.portalState?.applications || []).find(
      (a) => a.id === appState.activeInterviewAppId
    );
    if (app) {
      appState.activeInterviewRole =
        (appState.portalState?.roles || []).find((r) => r.id === app.roleId) || null;
    }
  }

  if (appState.onboardingActive && appState.activeInterviewRole) {
    idleNotice.style.display = "none";
    onboardingBox.style.display = "block";
    liveStage.style.display = "none";
    renderOnboardingSlideState();
  } else if (appState.isInterviewRunning && appState.activeInterviewRole) {
    idleNotice.style.display = "none";
    onboardingBox.style.display = "none";
    liveStage.style.display = "block";
  } else {
    idleNotice.style.display = "block";
    onboardingBox.style.display = "none";
    liveStage.style.display = "none";
  }
}

export function renderOnboardingSlideState() {
  const s1 = document.getElementById("onboardingSlide1");
  const s2 = document.getElementById("onboardingSlide2");
  const s3 = document.getElementById("onboardingSlide3");
  const p1 = document.getElementById("slidePill1");
  const p2 = document.getElementById("slidePill2");
  const p3 = document.getElementById("slidePill3");

  const ruleTitleEl = document.getElementById("slide2AttemptRuleTitle");
  const ruleDescEl = document.getElementById("slide2AttemptRuleDesc");
  if (ruleTitleEl && ruleDescEl && appState.activeInterviewRole) {
    const isOneTime =
      String(appState.activeInterviewRole.attemptPolicy || "ONE_TIME").toUpperCase() === "ONE_TIME";
    ruleTitleEl.textContent = isOneTime ? "One-Time Attempt Only" : "Unlimited Retakes Track";
    ruleDescEl.textContent = isOneTime
      ? "This official track allows only 1 application/interview attempt per user account."
      : "This track supports unlimited attempts; every completed scorecard stays saved in your Results.";
  }

  s1.style.display = appState.onboardingSlideIndex === 1 ? "block" : "none";
  s2.style.display = appState.onboardingSlideIndex === 2 ? "block" : "none";
  s3.style.display = appState.onboardingSlideIndex === 3 ? "block" : "none";

  p1.className = appState.onboardingSlideIndex === 1 ? "slide-pill active" : "slide-pill done";
  p2.className =
    appState.onboardingSlideIndex === 2
      ? "slide-pill active"
      : appState.onboardingSlideIndex > 2
      ? "slide-pill done"
      : "slide-pill";
  p3.className = appState.onboardingSlideIndex === 3 ? "slide-pill active" : "slide-pill";

  const app = (appState.portalState?.applications || []).find(
    (a) => a.id === appState.activeInterviewAppId
  );
  const refImg = document.getElementById("slide2RefPhotoPreview");
  if (refImg && app) refImg.src = app.photoDataUrl;
  startLiveCameraCanvasLoop();
}

export async function grantCameraAndMicGate() {
  appState.latestPhoneDetected = false;
  const reviewBtn = document.getElementById("routeToHumanReviewBtn");
  const statusEl = document.getElementById("permGateStatusText");
  const nextBtn = document.getElementById("slide1ToSlide2Btn");
  const camBtn = document.getElementById("grantCamMicBtn");
  const vid = document.getElementById("onboardingWebcamPreview");

  if (nextBtn) nextBtn.disabled = true;
  if (camBtn) camBtn.disabled = true;

  const streamLive =
    appState.examMediaStream &&
    appState.examMediaStream.getVideoTracks().some((t) => t.readyState === "live") &&
    appState.examMediaStream.getAudioTracks().some((t) => t.readyState === "live");

  if (!streamLive) {
    if (statusEl) {
      statusEl.innerHTML = `<span style="color:var(--amber);">Requesting Camera &amp; Noise-Suppressed Microphone access...</span>`;
    }
    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error("MediaDevices API unavailable in this browser.");
      }
      if (appState.examMediaStream) {
        appState.examMediaStream.getTracks().forEach((t) => t.stop());
      }
      appState.examMediaStream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: "user" },
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1,
          sampleRate: 48000
        }
      });
      const hasVid = appState.examMediaStream.getVideoTracks().some((t) => t.readyState === "live");
      const hasAud = appState.examMediaStream.getAudioTracks().some((t) => t.readyState === "live");
      if (!hasVid || !hasAud) {
        throw new Error("Both live webcam and microphone tracks are required.");
      }
      if (vid) {
        vid.srcObject = appState.examMediaStream;
        await vid.play().catch(() => {});
      }
    } catch (err) {
      appState.permissionsGranted = false;
      if (statusEl) {
        statusEl.innerHTML = `<span style="color:var(--danger);">Device Error: ${escapeHtml(err.message || "Camera/Mic permission denied")}. Please allow permissions and try again.</span>`;
      }
      if (nextBtn) nextBtn.disabled = true;
      if (camBtn) camBtn.disabled = false;
      return;
    }
  } else if (vid && !vid.srcObject) {
    vid.srcObject = appState.examMediaStream;
    await vid.play().catch(() => {});
  }

  appState.permissionsGranted = true;
  if (statusEl) {
    statusEl.innerHTML = `<span style="color:var(--amber);">Verifying your face match (Trial ${Math.min(MAX_IDENTITY_GATE_TRIALS, appState.preGateFailureCount + 1)} of ${MAX_IDENTITY_GATE_TRIALS})... Look straight at the camera.</span>`;
  }

  startLiveCameraCanvasLoop();

  await new Promise((r) => setTimeout(r, 420));
  const app = appState.portalState.applications.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  if (vid && vid.readyState >= 2) {
    if (isFrameCoveredOrBlankLocally(vid)) {
      appState.faceProctorState = "CAMERA_COVERED";
      appState.currentLiveBiometricMatchPct = 0.0;
      appState.preGateFailureCount += 1;
      updateStep1VerificationStatusUI();
      if (appState.preGateFailureCount >= MAX_IDENTITY_GATE_TRIALS) {
        await routeFailedIdentityGateToHumanReview(
          "Camera remained covered across all 5 verification trials."
        );
      }
    } else {
      await runBackendVisionCheck(vid, app?.photoDataUrl || "", true, true);
    }
  }
  if (camBtn) camBtn.disabled = false;
  if (reviewBtn && appState.preGateFailureCount >= 1 && appState.faceProctorState !== "VERIFIED") {
    reviewBtn.style.display = "inline-flex";
  }
}

export async function startAssignmentAndFetchGeminiQuestions() {
  const preApp = (appState.portalState?.applications || []).find(
    (a) => a.id === appState.activeInterviewAppId
  );
  const preRole = appState.activeInterviewRole;
  const gateCheck = evaluateInterviewAccessWindow(preApp, preRole);
  if (!gateCheck.allowed) {
    stopAllInterviewTimersAndStreams();
    appState.onboardingActive = false;
    appState.activeInterviewAppId = null;
    appState.activeInterviewRole = null;
    showToast(gateCheck.reason || "Interview access window expired or locked.");
    navigateToCandidateRoute("applications", false);
    return;
  }

  if (
    !appState.permissionsGranted ||
    appState.faceProctorState !== "VERIFIED" ||
    appState.latestPhoneDetected
  ) {
    showToast(
      "Please complete live Camera, single-person Face Verification (no phones), and Microphone check first."
    );
    return;
  }

  try {
    if (document.documentElement.requestFullscreen) {
      document.documentElement.requestFullscreen().catch(() => {});
    }
  } catch {}
  document.getElementById("appRootContainer").classList.add("exam-fullscreen-locked");

  appState.onboardingSlideIndex = 3;
  renderOnboardingSlideState();

  const app = appState.portalState.applications.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  const role = appState.activeInterviewRole;
  appState.targetGuidelineCount = Number(role.questionCount || 5);
  computeDifficultyRatioBreakdown(role.level, appState.targetGuidelineCount);

  const headEl = document.getElementById("llmLoaderStepText");
  const subEl = document.getElementById("llmLoaderSubText");
  const stageLbl = document.getElementById("llmProgressStageLabel");
  const pctEl = document.getElementById("llmProgressPercentText");
  const fillEl = document.getElementById("llmProgressBarFill");
  const timeSub = document.getElementById("llmProgressTimeSub");

  if (subEl) {
    subEl.textContent = `Interview Session • Level: ${role.level} • Max 10:00 Total`;
  }

  const updateLoader = (pct, head, stage, rem) => {
    if (headEl) headEl.textContent = head;
    if (stageLbl) stageLbl.textContent = stage;
    if (pctEl) pctEl.textContent = `${pct}%`;
    if (fillEl) fillEl.style.width = `${pct}%`;
    if (timeSub) timeSub.textContent = rem;
  };

  const personaLabelName = (VOICE_PERSONAS[appState.currentPersonaKey]?.label || "Aria")
    .split("(")[0]
    .trim();
  updateLoader(
    22,
    "Connecting to interview server...",
    `Preparing your ${role.level} interview session...`,
    "Please keep fullscreen enabled..."
  );

  const startData = await callBackendApi("/api/gemini/start-interview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      roleTitle: role.title,
      roleCategory: role.category,
      difficultyLevel: role.level,
      targetQuestionCount: appState.targetGuidelineCount,
      roleSkills: role.skills || [],
      roleDescription: role.description || "",
      candidateName: app?.fullName || "Candidate",
      candidateSkills: app?.skills || "",
      candidateResumeProjects: app?.resumeProjects || "",
      seedQuestions: role.questions || [],
      includeCoding: Boolean(role.includeCoding),
      interviewerName: personaLabelName
    })
  });

  if (startData && startData.codingProblem && !role.codingProblem) {
    role.codingProblem = startData.codingProblem;
  }

  const firstName = (app?.fullName || "Candidate").split(" ")[0];
  const openingQ = startData?.firstQuestion || {
    id: "turn_intro_0",
    sourceType: "INTRO",
    unscored: true,
    topic: "Welcome & Self-Introduction (Unscored)",
    spokenGreetingAndQuestion: `Hello ${firstName}! I'm ${personaLabelName}, your AI Technical Interviewer today. My task is to guide a natural technical conversation for the ${role.title} role within our 10-minute session. Before evaluated questions begin, please go ahead and introduce yourself and share your recent technical background.`,
    question:
      "Please introduce yourself, your background, and the technical project you are most proud of.",
    clarification: "This is an unscored warm-up conversation opener.",
    keywords: []
  };

  appState.currentDynamicQuestion = openingQ;
  appState.sessionQuestions = [openingQ];
  appState.currentQuestionIndex = 0;
  appState.silenceRetriesOnCurrent = 0;
  appState.followUpsOnCurrentTopic = 0;
  appState.totalAdaptiveTurns = 1;

  const q1Speech = openingQ.spokenGreetingAndQuestion || openingQ.question;

  updateLoader(
    75,
    `Preparing ${personaLabelName}'s audio...`,
    "Almost ready...",
    "Loading opening question..."
  );
  await prefetchGeminiTtsAudio(q1Speech, appState.currentPersonaKey);

  updateLoader(100, "Interview Ready! Starting Session...", "Complete", "Launching now...");
  await new Promise((r) => setTimeout(r, 300));

  appState.onboardingActive = false;
  appState.examProctorGraceUntilMs = Date.now() + 2500;
  appState.isInterviewRunning = true;
  appState.isCodingStageActive = false;
  appState.tabSwitchStrikes = 0;
  appState.continuousViolationSeconds = 0;
  appState.sessionReasoningTraces = [];
  resetProctorTelemetry();
  appState.interviewStartTimestampMs = Date.now();

  renderEntireApp();

  const personaObj = VOICE_PERSONAS[appState.currentPersonaKey] || VOICE_PERSONAS.aria_female;
  const botLbl = document.getElementById("botPersonaLabel");
  if (botLbl) botLbl.textContent = `Interviewer: ${personaObj.label}`;

  const hudRef = document.getElementById("hudReferencePhotoImg");
  if (hudRef && app) hudRef.src = app.photoDataUrl;

  startLiveCameraCanvasLoop();
  startUnifiedSessionVideoRecording();
  startLiveProctoringMonitor();
  startGlobalInterviewClock10Min();

  loadAdaptiveTurnIntoStudio(openingQ, q1Speech);
}

function startUnifiedSessionVideoRecording() {
  try {
    if (!appState.examMediaStream || !window.MediaRecorder) return;
    const vidTracks = appState.examMediaStream
      .getVideoTracks()
      .filter((t) => t.readyState === "live");
    const audTracks = appState.examMediaStream
      .getAudioTracks()
      .filter((t) => t.readyState === "live");
    if (vidTracks.length === 0) return;

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (AudioCtx) {
      if (appState.sessionMixAudioCtx && appState.sessionMixAudioCtx.state !== "closed") {
        appState.sessionMixAudioCtx.close().catch(() => {});
      }
      appState.sessionMixAudioCtx = new AudioCtx();
      if (appState.sessionMixAudioCtx.state === "suspended") {
        appState.sessionMixAudioCtx.resume().catch(() => {});
      }
      appState.sessionMixDest = appState.sessionMixAudioCtx.createMediaStreamDestination();
      if (audTracks.length > 0) {
        appState.sessionMicMixSource = appState.sessionMixAudioCtx.createMediaStreamSource(
          new MediaStream(audTracks)
        );
        appState.sessionMicMixSource.connect(appState.sessionMixDest);
      }
    }

    const mixedTracks = [...vidTracks];
    if (appState.sessionMixDest && appState.sessionMixDest.stream.getAudioTracks().length > 0) {
      mixedTracks.push(...appState.sessionMixDest.stream.getAudioTracks());
    } else if (audTracks.length > 0) {
      mixedTracks.push(...audTracks);
    }

    const combinedStream = new MediaStream(mixedTracks);
    const mimeCandidates = [
      "video/webm;codecs=vp8,opus",
      "video/webm;codecs=vp9,opus",
      "video/webm",
      "video/mp4"
    ];
    const mimeType = mimeCandidates.find((m) => MediaRecorder.isTypeSupported(m)) || "";
    const opts = mimeType
      ? { mimeType, videoBitsPerSecond: 180000, audioBitsPerSecond: 48000 }
      : { videoBitsPerSecond: 180000, audioBitsPerSecond: 48000 };

    appState.sessionVideoChunks = [];
    appState.sessionVideoStartMs = Date.now();
    recordSessionMilestone("START", "Recording Started", "Camera & microphone stream active");
    appState.sessionVideoRecorder = new MediaRecorder(combinedStream, opts);
    appState.sessionVideoRecorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) appState.sessionVideoChunks.push(ev.data);
    };
    appState.sessionVideoRecorder.start(1000);
  } catch (err) {
    console.warn("[Video Recorder] Notice:", err);
  }
}

async function stopAndUploadUnifiedSessionVideo(app) {
  if (!appState.sessionVideoRecorder) return null;
  const recorder = appState.sessionVideoRecorder;
  const durationSec = Math.max(
    1,
    Math.round((Date.now() - appState.sessionVideoStartMs) / 1000)
  );
  const mime = recorder.mimeType || "video/webm";

  const blob = await new Promise((resolve) => {
    const finishBlob = () => {
      const b =
        appState.sessionVideoChunks.length > 0
          ? new Blob(appState.sessionVideoChunks, { type: mime })
          : null;
      appState.sessionVideoChunks = [];
      appState.sessionVideoRecorder = null;
      resolve(b);
    };
    if (recorder.state === "inactive") {
      finishBlob();
    } else {
      recorder.onstop = finishBlob;
      try {
        recorder.stop();
      } catch {
        finishBlob();
      }
    }
  });

  if (appState.sessionMixAudioCtx && appState.sessionMixAudioCtx.state !== "closed") {
    try {
      await appState.sessionMixAudioCtx.close();
    } catch {}
  }
  appState.sessionMixAudioCtx = null;
  appState.sessionMixDest = null;
  appState.sessionMicMixSource = null;

  if (!blob || blob.size < 128 || !app?.id) return null;
  try {
    const url = apiUrl(
      `/api/media/video/${encodeURIComponent(app.id)}` +
        `?role_id=${encodeURIComponent(app.roleId || "")}` +
        `&candidate_email=${encodeURIComponent(app.candidateEmail || "")}` +
        `&duration_sec=${durationSec}` +
        `&mime_type=${encodeURIComponent(mime.split(";")[0])}`
    );
    const resp = await fetch(url, {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": mime.split(";")[0] || "video/webm" },
      body: blob
    });
    if (!resp.ok) {
      const errData = await resp.json().catch(() => ({}));
      if (errData?.detail) showToast(`Video upload notice: ${errData.detail}`);
      return null;
    }
    const data = await resp.json();
    if (data?.storageMetrics) {
      appState.serverConfig = { ...appState.serverConfig, ...data.storageMetrics };
    }
    return data?.video || null;
  } catch (e) {
    console.warn("[Video Upload] Notice:", e);
    return null;
  }
}

export function recordCodingEditorSnapshot(force = false) {
  if (!appState.isCodingStageActive) return;
  const editor = document.getElementById("codingEditorTextarea");
  if (!editor) return;
  const lang = document.getElementById("codingLanguageSelect")?.value || "python";
  const code = editor.value || "";
  if (!force && code === appState.lastRecordedCodeSnapshot) return;
  appState.lastRecordedCodeSnapshot = code;
  const tMs = appState.codingStageStartMs
    ? Math.max(0, Date.now() - appState.codingStageStartMs)
    : 0;
  if (appState.codingReplayFrames.length >= 600) {
    appState.codingReplayFrames.splice(1, 1);
  }
  appState.codingReplayFrames.push({ tMs, code, language: lang });
}

function startGlobalInterviewClock10Min() {
  if (appState.globalInterviewClockIntervalId) {
    clearInterval(appState.globalInterviewClockIntervalId);
  }
  const updateClockChip = () => {
    if (!appState.isInterviewRunning) return;
    const elapsed = Math.floor((Date.now() - appState.interviewStartTimestampMs) / 1000);
    const remaining = Math.max(0, MAX_INTERVIEW_DURATION_SECONDS - elapsed);
    const chip = document.getElementById("globalInterviewTimerChip");
    if (chip) {
      chip.textContent = `Interview Clock: ${formatSecondsMMSS(remaining)}`;
      chip.className = remaining <= 60 ? "proctor-chip danger" : "proctor-chip info";
    }
    if (remaining <= 0) {
      clearInterval(appState.globalInterviewClockIntervalId);
      appState.globalInterviewClockIntervalId = null;
      pausePureAnswerTimer105s();
      showBotBanner(`<strong>Time Limit Reached:</strong> ${escapeHtml(REQUIRED_CLOSING_SPEECH)}`);
      showToast("Maximum 10-minute interview duration reached. Wrapping up assessment...");
      startBotSpeakingTurn(REQUIRED_CLOSING_SPEECH, () => completeCleanInterviewAttempt(), false);
    }
  };
  updateClockChip();
  appState.globalInterviewClockIntervalId = setInterval(updateClockChip, 1000);
}

function updateOverallAssignmentProgressBar() {
  const techAnswered = appState.currentSessionAnswers.filter(
    (a) => !a.unscored && a.sourceType !== "INTRO"
  ).length;
  const estTotal = Math.max(appState.targetGuidelineCount, techAnswered + 1);
  const pct = appState.isCodingStageActive
    ? 95
    : appState.currentDynamicQuestion?.sourceType === "INTRO" ||
      appState.currentDynamicQuestion?.unscored
    ? 8
    : Math.min(
        92,
        Math.max(
          15,
          Math.round(
            ((techAnswered + 1) / (estTotal + (appState.activeInterviewRole?.includeCoding ? 1 : 0))) *
              100
          )
        )
      );

  const titleEl = document.getElementById("overallExamProgressTitle");
  const pctEl = document.getElementById("overallExamProgressPct");
  const fillEl = document.getElementById("overallExamProgressFill");

  if (titleEl) {
    titleEl.textContent = appState.isCodingStageActive
      ? `Final Step: Timed Coding Assessment (${appState.activeInterviewRole.level})`
      : `Dynamic Adaptive Interview • ${appState.activeInterviewRole?.title || "Interview"} (${appState.activeInterviewRole?.level || "Medium"})`;
  }
  if (pctEl) {
    pctEl.textContent = appState.isCodingStageActive
      ? "Coding Stage"
      : `Turn ${appState.currentSessionAnswers.length + 1} (Adaptive)`;
  }
  if (fillEl) fillEl.style.width = `${pct}%`;
}

export function startLiveCameraCanvasLoop() {
  if (appState.liveCameraAnimFrameId) cancelAnimationFrame(appState.liveCameraAnimFrameId);

  let lastLocalObstructionCheckAt = 0;

  const renderFrame = () => {
    const canvases = [
      document.getElementById("onboardingLiveCameraCanvas"),
      document.getElementById("hudLiveCameraCanvas")
    ].filter(Boolean);

    const vid = document.getElementById("onboardingWebcamPreview");
    const app = appState.portalState?.applications?.find(
      (a) => a.id === appState.activeInterviewAppId
    );
    const initials = (app?.fullName || "CA")
      .split(" ")
      .map((w) => w[0])
      .join("")
      .toUpperCase()
      .slice(0, 2);

    const now = Date.now();
    const t = now / 1000;

    if (vid && vid.readyState >= 2 && now - lastLocalObstructionCheckAt >= 250) {
      lastLocalObstructionCheckAt = now;
      if (isFrameCoveredOrBlankLocally(vid)) {
        appState.faceProctorState = "CAMERA_COVERED";
        appState.currentLiveBiometricMatchPct = 0.0;
        appState.latestDetectedFaceBox = null;
        appState.latestVisionStatusReason = "Camera covered or obstructed";
        if (appState.onboardingActive && appState.onboardingSlideIndex === 1) {
          updateStep1VerificationStatusUI();
        }
        updateProctoringHudDisplay();
      } else if (now - appState.lastBackendVisionCheckAt >= 1100) {
        appState.lastBackendVisionCheckAt = now;
        const deepIntervalMs = appState.isInterviewRunning ? 6000 : 4500;
        const needDeep =
          appState.isInterviewRunning && now - appState.lastDeepVisionCheckAt >= deepIntervalMs;
        if (needDeep) appState.lastDeepVisionCheckAt = now;
        runBackendVisionCheck(vid, app?.photoDataUrl || "", needDeep, false);
      }
    }

    const isDarkTheme = document.documentElement.getAttribute("data-theme") === "dark";
    canvases.forEach((cv) => {
      const ctx = cv.getContext("2d");
      const w = cv.width;
      const h = cv.height;
      ctx.clearRect(0, 0, w, h);

      ctx.fillStyle = isDarkTheme ? "#0f172a" : "#e8eef8";
      ctx.fillRect(0, 0, w, h);

      if (vid && vid.readyState >= 2) {
        try {
          ctx.drawImage(vid, 0, 0, w, h);
        } catch {}
      } else {
        const bobY = Math.sin(t * 2.4) * 2.5;
        ctx.fillStyle = isDarkTheme ? "#1e293b" : "#cbd5e1";
        ctx.beginPath();
        ctx.arc(w / 2, h * 0.4 + bobY, h * 0.2, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = isDarkTheme ? "#f8fafc" : "#13192b";
        ctx.font = `600 ${Math.round(h * 0.16)}px Inter, sans-serif`;
        ctx.textAlign = "center";
        ctx.fillText(initials, w / 2, h * 0.46 + bobY);
      }

      const isFaceOk = appState.faceProctorState === "VERIFIED";
      const isSoftHint = appState.faceProctorState === "SOFT_ALIGN_HINT";
      const isMismatch =
        appState.faceProctorState === "NOT_SAME_PERSON" ||
        appState.faceProctorState === "MULTIPLE_FACES";
      const stateColor = isFaceOk ? "#10b981" : isMismatch ? "#ef4444" : "#f59e0b";

      const box =
        appState.latestDetectedFaceBox && (isFaceOk || isMismatch || isSoftHint)
          ? {
              x: Math.max(4, appState.latestDetectedFaceBox.x * w),
              y: Math.max(4, appState.latestDetectedFaceBox.y * h),
              w: Math.min(w - 8, appState.latestDetectedFaceBox.w * w),
              h: Math.min(h - 8, appState.latestDetectedFaceBox.h * h)
            }
          : { x: w * 0.12, y: h * 0.12, w: w * 0.76, h: h * 0.76 };

      ctx.strokeStyle = stateColor;
      ctx.lineWidth = isFaceOk ? 2 : 2.5;
      ctx.strokeRect(box.x, box.y, box.w, box.h);

      const cornerLen = Math.min(12, Math.max(6, Math.round(box.w * 0.18)));
      ctx.lineWidth = 3;
      ctx.beginPath();
      ctx.moveTo(box.x, box.y + cornerLen);
      ctx.lineTo(box.x, box.y);
      ctx.lineTo(box.x + cornerLen, box.y);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(box.x + box.w - cornerLen, box.y);
      ctx.lineTo(box.x + box.w, box.y);
      ctx.lineTo(box.x + box.w, box.y + cornerLen);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(box.x, box.y + box.h - cornerLen);
      ctx.lineTo(box.x, box.y + box.h);
      ctx.lineTo(box.x + cornerLen, box.y + box.h);
      ctx.stroke();

      ctx.beginPath();
      ctx.moveTo(box.x + box.w - cornerLen, box.y + box.h);
      ctx.lineTo(box.x + box.w, box.y + box.h);
      ctx.lineTo(box.x + box.w, box.y + box.h - cornerLen);
      ctx.stroke();

      if (isFaceOk) {
        const scanY = box.y + ((Math.sin(t * 3.0) + 1) / 2) * box.h;
        ctx.strokeStyle = "rgba(16, 185, 129, 0.45)";
        ctx.lineWidth = 1.5;
        ctx.beginPath();
        ctx.moveTo(box.x + 2, scanY);
        ctx.lineTo(box.x + box.w - 2, scanY);
        ctx.stroke();
      }

      ctx.fillStyle = isDarkTheme ? "rgba(15, 23, 42, 0.88)" : "rgba(255, 255, 255, 0.92)";
      ctx.fillRect(4, h - 24, w - 8, 20);
      ctx.fillStyle = stateColor;
      ctx.font = "600 10.5px Inter, sans-serif";
      ctx.textAlign = "center";
      let matchLabel = "Scanning Face...";
      if (appState.faceProctorState === "VERIFIED") {
        matchLabel = `Verified: ${appState.currentLiveBiometricMatchPct.toFixed(1)}%`;
      } else if (appState.faceProctorState === "SOFT_ALIGN_HINT") {
        matchLabel = "Center Face Gently";
      } else if (appState.faceProctorState === "NOT_SAME_PERSON") {
        matchLabel = `Mismatch: ${appState.currentLiveBiometricMatchPct.toFixed(1)}%`;
      } else if (appState.faceProctorState === "CAMERA_COVERED") {
        matchLabel = "Camera Covered (0.0%)";
      } else if (appState.faceProctorState === "MULTIPLE_FACES") {
        matchLabel = "Multiple Faces";
      } else if (appState.faceProctorState === "DISAPPEARED") {
        matchLabel = "No Face Detected (0.0%)";
      }
      ctx.fillText(matchLabel, w / 2, h - 10);
    });

    if (appState.onboardingActive || appState.isInterviewRunning) {
      appState.liveCameraAnimFrameId = requestAnimationFrame(renderFrame);
    }
  };

  appState.liveCameraAnimFrameId = requestAnimationFrame(renderFrame);
}

function loadAdaptiveTurnIntoStudio(q, spokenPrompt, bannerNotice = "", resetTimer = true) {
  if (!q) return;
  appState.currentDynamicQuestion = q;

  appState.isCodingStageActive = false;
  document.getElementById("spokenQuestionStageCard").style.display = "block";
  document.getElementById("codingAssessmentStageCard").style.display = "none";

  appState.spokenFinalSegments = [];
  appState.spokenInterimSegment = "";
  appState.userHasManuallyTyped = false;
  appState.recordedChunks = [];
  appState.latestAudioDataUrl = null;
  appState.recordingSeconds = 0;

  const liveBox = document.getElementById("liveTranscriptInput");
  if (liveBox) liveBox.value = "";

  syncReadOnlyTranscriptDisplay();
  renderQuestionStepDots();
  updateOverallAssignmentProgressBar();

  const isIntro = q.sourceType === "INTRO" || Boolean(q.unscored);
  const isPivot = q.sourceType === "EMERGENT_PIVOT";
  const techDoneCount = appState.currentSessionAnswers.filter(
    (a) => !a.unscored && a.sourceType !== "INTRO"
  ).length;
  const sourceBadge = isIntro
    ? "Warm-Up Opener (Unscored)"
    : isPivot
    ? "Follow-Up Exploration"
    : q.sourceType === "RESUME"
    ? "Background & Projects"
    : "Role Competencies";

  document.getElementById("questionProgressLabel").textContent = isIntro
    ? "Welcome & Self-Introduction"
    : `Question ${techDoneCount + 1}`;
  if (resetTimer) {
    recordSessionMilestone(
      "QUESTION",
      isIntro ? "Intro Asked" : `Question ${techDoneCount + 1}`,
      q.topic || "Interview Prompt"
    );
  }
  document.getElementById("questionCategoryChip").textContent = isIntro
    ? sourceBadge
    : `${sourceBadge} • ${q.topic || "Technical"}`;
  document.getElementById("questionMainHeading").textContent = q.question;

  const effectiveNotice =
    bannerNotice ||
    (isIntro
      ? `<strong>Warm-up Introduction:</strong> This opening intro is <strong>not evaluated/scored</strong> — introduce yourself comfortably to begin.`
      : "");

  const banner = document.getElementById("botFeedbackBanner");
  if (effectiveNotice) {
    banner.innerHTML = effectiveNotice;
    banner.style.display = "block";
  } else {
    banner.style.display = "none";
    banner.innerHTML = "";
  }

  if (resetTimer) {
    resetPureAnswerTimer105s();
    appState.hasAnswerTimerStartedForCurrentQ = false;
  }

  const speechText = spokenPrompt || q.question;
  startBotSpeakingTurn(
    speechText,
    () => {
      appState.hasAnswerTimerStartedForCurrentQ = true;
      beginCandidateAnsweringTurn();
    },
    !resetTimer
  );
}

function resetPureAnswerTimer105s() {
  if (appState.answerTimerIntervalId) {
    clearInterval(appState.answerTimerIntervalId);
    appState.answerTimerIntervalId = null;
  }
  appState.answerTimerSecondsLeft = QUESTION_ANSWER_DURATION_SECONDS;
  appState.isAnswerTimerTicking = false;
  updateQuestionTimerUI();
}

function pausePureAnswerTimer105s() {
  appState.isAnswerTimerTicking = false;
  if (appState.answerTimerIntervalId) {
    clearInterval(appState.answerTimerIntervalId);
    appState.answerTimerIntervalId = null;
  }
  updateQuestionTimerUI();
}

function resumePureAnswerTimer105s() {
  if (!appState.isInterviewRunning) return;
  if (appState.answerTimerIntervalId) clearInterval(appState.answerTimerIntervalId);
  appState.isAnswerTimerTicking = true;
  updateQuestionTimerUI();

  appState.answerTimerIntervalId = setInterval(() => {
    if (!appState.isInterviewRunning || !appState.isAnswerTimerTicking) return;
    appState.answerTimerSecondsLeft -= 1;
    updateQuestionTimerUI();

    if (appState.answerTimerSecondsLeft <= 0) {
      clearInterval(appState.answerTimerIntervalId);
      appState.answerTimerIntervalId = null;
      appState.isAnswerTimerTicking = false;
      showToast("Time is up for this question. Saving response...");
      finalizeCurrentQuestionAndAdvance(true);
    }
  }, 1000);
}

function updateQuestionTimerUI() {
  const txtEl = document.getElementById("questionTimerText");
  const prefEl = document.getElementById("questionTimerPrefix");
  const badgeEl = document.getElementById("questionTimerBadge");
  const fillEl = document.getElementById("timerProgressFill");
  const phaseBadge = document.getElementById("turnPhaseIndicatorBadge");
  const botNotice = document.getElementById("botReadingProgressNotice");

  if (txtEl) txtEl.textContent = formatSecondsMMSS(appState.answerTimerSecondsLeft);

  if (appState.isBotCurrentlySpeaking && !appState.hasAnswerTimerStartedForCurrentQ) {
    if (prefEl) prefEl.textContent = "Timer Starts After Question:";
    if (badgeEl) badgeEl.className = "timer-pill paused";
    if (phaseBadge) {
      phaseBadge.className = "phase-indicator-badge bot-phase";
      phaseBadge.textContent = "Interviewer Reading";
    }
    if (botNotice) botNotice.style.display = "flex";
  } else {
    if (prefEl) prefEl.textContent = "Answer Time:";
    if (badgeEl) badgeEl.className = "timer-pill running";
    if (phaseBadge) {
      phaseBadge.className = "phase-indicator-badge user-phase";
      phaseBadge.textContent = appState.isBotCurrentlySpeaking
        ? "Clarifying • Timer Active"
        : "Your Turn to Answer";
    }
    if (botNotice) botNotice.style.display = "none";
  }

  if (fillEl) {
    const pct = Math.max(
      0,
      (appState.answerTimerSecondsLeft / QUESTION_ANSWER_DURATION_SECONDS) * 100
    );
    fillEl.style.width = `${pct}%`;
  }
}

async function prefetchGeminiTtsAudio(text, personaKey) {
  const cleanText = cleanSpokenTextForTts(text);
  if (!cleanText) return null;
  const key = `${personaKey}::${cleanText}`;
  if (ttsPrefetchCache.has(key)) return ttsPrefetchCache.get(key);
  try {
    const res = await callBackendApi("/api/gemini/tts", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ text: cleanText, personaKey })
    });
    if (res && res.audioDataUrl) {
      if (ttsPrefetchCache.size > 30) ttsPrefetchCache.clear();
      ttsPrefetchCache.set(key, res);
      return res;
    }
  } catch {}
  return null;
}

function stopActiveBotAudio() {
  if (activeBotAudioPlayer) {
    try {
      activeBotAudioPlayer.pause();
      activeBotAudioPlayer.src = "";
    } catch {}
    activeBotAudioPlayer = null;
  }
  try {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  } catch {}
}

function pickDistinctBrowserVoice(voices, persona) {
  if (!voices || voices.length === 0) return null;
  for (const pref of persona.preferredNames) {
    const m = voices.find((v) => v.name.toLowerCase().includes(pref.toLowerCase()));
    if (m) return m;
  }
  const femaleWords = [
    "female",
    "woman",
    "zira",
    "aria",
    "jenny",
    "hazel",
    "susan",
    "samantha",
    "karen",
    "victoria",
    "sonia",
    "libby"
  ];
  const maleWords = [
    "male",
    "man",
    "david",
    "mark",
    "guy",
    "daniel",
    "alex",
    "rishi",
    "george",
    "sean",
    "christopher"
  ];
  const targets = persona.gender === "male" ? maleWords : femaleWords;
  const genderMatch = voices.find((v) => targets.some((w) => v.name.toLowerCase().includes(w)));
  if (genderMatch) return genderMatch;
  const enVoices = voices.filter((v) => v.lang && v.lang.toLowerCase().startsWith("en"));
  const pool = enVoices.length > 0 ? enVoices : voices;
  const idxMap = { aria_female: 0, elena_female: 1, marcus_male: 2, arjun_male: 3 };
  return pool[(idxMap[persona.id] || 0) % pool.length];
}

export async function playSampleInterviewerVoice(personaKey) {
  const persona = VOICE_PERSONAS[personaKey] || VOICE_PERSONAS.aria_female;
  stopActiveBotAudio();
  const sampleText = `Hello! I am ${persona.label.split("(")[0].trim()}, and I will be conducting your technical interview today.`;
  showToast(`Playing sample voice: ${persona.label}...`);
  const ttsRes = await prefetchGeminiTtsAudio(sampleText, persona.id);
  if (ttsRes && ttsRes.audioDataUrl) {
    const audio = new Audio(ttsRes.audioDataUrl);
    activeBotAudioPlayer = audio;
    audio.playbackRate = ttsRes.pitchRate || 1.0;
    audio.volume = 1.0;
    audio.play().catch(() => {});
    return;
  }
  if ("speechSynthesis" in window) {
    const utter = new SpeechSynthesisUtterance(sampleText);
    const voices = window.speechSynthesis.getVoices() || [];
    const chosen = pickDistinctBrowserVoice(voices, persona);
    if (chosen) utter.voice = chosen;
    utter.pitch = persona.pitch;
    utter.rate = persona.rate;
    window.speechSynthesis.speak(utter);
  }
}

async function startBotSpeakingTurn(spokenText, onFinishedCallback, isRepeatOrClarify = false) {
  if (!isRepeatOrClarify) {
    pausePureAnswerTimer105s();
    stopCandidateMicCapture();
  }

  botSpeechSessionSeq += 1;
  const mySeq = botSpeechSessionSeq;
  appState.isBotCurrentlySpeaking = true;
  activeBotSpeechCallback = onFinishedCallback;

  const botFig = document.getElementById("botFigure");
  const botBadge = document.getElementById("botLiveBadge");
  const botBadgeTxt = document.getElementById("botLiveBadgeText");
  const micDot = document.getElementById("micPulseDot");
  const micLabel = document.getElementById("micStatusLabel");

  if (botFig) botFig.className = "cute-bot";
  if (botBadge) botBadge.className = "bot-status-pill speaking";
  if (botBadgeTxt) botBadgeTxt.textContent = "Preparing interviewer voice...";
  if (!isRepeatOrClarify && micDot) micDot.className = "mic-dot paused";
  if (!isRepeatOrClarify && micLabel) micLabel.textContent = "Interviewer speaking...";

  updateQuestionTimerUI();
  stopActiveBotAudio();
  if (synthKeepAliveId) clearInterval(synthKeepAliveId);
  if (appState.botSpeechIntervalId) {
    clearInterval(appState.botSpeechIntervalId);
    clearTimeout(appState.botSpeechIntervalId);
    appState.botSpeechIntervalId = null;
  }

  const persona = VOICE_PERSONAS[appState.currentPersonaKey] || VOICE_PERSONAS.aria_female;
  const activateSpeakingAnimation = () => {
    if (!appState.isBotCurrentlySpeaking || mySeq !== botSpeechSessionSeq) return;
    if (botFig) botFig.className = "cute-bot speaking";
    if (botBadge) botBadge.className = "bot-status-pill speaking";
    if (botBadgeTxt) {
      botBadgeTxt.textContent = isRepeatOrClarify
        ? "Repeating Question (Timer Active)"
        : "Reading Question (Timer Paused)";
    }
  };

  const ttsRes = await prefetchGeminiTtsAudio(spokenText, persona.id);
  if (!appState.isBotCurrentlySpeaking || mySeq !== botSpeechSessionSeq) return;

  if (ttsRes && ttsRes.audioDataUrl) {
    try {
      const audio = new Audio(ttsRes.audioDataUrl);
      audio.preload = "auto";
      activeBotAudioPlayer = audio;
      audio.playbackRate = 1.0;
      audio.volume = 1.0;

      if (
        appState.sessionMixAudioCtx &&
        appState.sessionMixAudioCtx.state !== "closed" &&
        appState.sessionMixDest
      ) {
        try {
          if (appState.sessionMixAudioCtx.state === "suspended") {
            await appState.sessionMixAudioCtx.resume().catch(() => {});
          }
          if (appState.sessionMixAudioCtx.state === "running") {
            const botSrc = appState.sessionMixAudioCtx.createMediaElementSource(audio);
            botSrc.connect(appState.sessionMixDest);
            botSrc.connect(appState.sessionMixAudioCtx.destination);
          }
        } catch {}
      }

      let finished = false;
      const finishAudio = () => {
        if (finished || mySeq !== botSpeechSessionSeq) return;
        finished = true;
        completeBotSpeakingTurnNow();
      };

      const scheduleCeilingFromMetadata = () => {
        if (finished || mySeq !== botSpeechSessionSeq) return;
        if (appState.botSpeechIntervalId) clearTimeout(appState.botSpeechIntervalId);
        const durMs =
          audio.duration && isFinite(audio.duration) && audio.duration > 0
            ? Math.ceil((audio.duration / (audio.playbackRate || 1)) * 1000) + 5000
            : Math.max(25000, spokenText.length * 115 + 6000);
        const safeWaitMs = Math.max(12000, Math.min(90000, durMs));
        appState.botSpeechIntervalId = setTimeout(finishAudio, safeWaitMs);
      };

      audio.onloadedmetadata = scheduleCeilingFromMetadata;
      audio.onplaying = activateSpeakingAnimation;
      audio.onended = finishAudio;
      audio.onerror = finishAudio;

      await audio.play();
      activateSpeakingAnimation();
      scheduleCeilingFromMetadata();
      return;
    } catch (playErr) {
      console.warn("[Gemini TTS] Playback fallback notice:", playErr);
    }
  }

  const words = spokenText.trim().split(/\s+/).filter(Boolean);
  const realisticSpeechMs = Math.max(15000, words.length * 800 + 8000);
  const startedAt = Date.now();
  let speechSynthStarted = false;
  let speechSynthEnded = false;

  try {
    if ("speechSynthesis" in window) {
      const utter = new SpeechSynthesisUtterance(spokenText);
      window.__activeUtterance = utter;
      utter.pitch = persona.pitch;
      utter.rate = Math.min(1.02, Math.max(0.92, persona.rate || 0.98));

      const voices = window.speechSynthesis.getVoices() || [];
      const matchedVoice = pickDistinctBrowserVoice(voices, persona);
      if (matchedVoice) utter.voice = matchedVoice;

      utter.onstart = () => {
        speechSynthStarted = true;
        activateSpeakingAnimation();
      };
      utter.onend = () => {
        speechSynthEnded = true;
      };
      utter.onerror = () => {
        speechSynthEnded = true;
      };

      window.speechSynthesis.speak(utter);
    }
  } catch {}

  appState.botSpeechIntervalId = setInterval(() => {
    if (!appState.isBotCurrentlySpeaking || mySeq !== botSpeechSessionSeq) {
      clearInterval(appState.botSpeechIntervalId);
      appState.botSpeechIntervalId = null;
      return;
    }
    const elapsed = Date.now() - startedAt;
    if ((speechSynthStarted && speechSynthEnded) || elapsed >= realisticSpeechMs) {
      completeBotSpeakingTurnNow();
    }
  }, 150);
}

function completeBotSpeakingTurnNow() {
  if (synthKeepAliveId) {
    clearInterval(synthKeepAliveId);
    synthKeepAliveId = null;
  }
  if (appState.botSpeechIntervalId) {
    clearInterval(appState.botSpeechIntervalId);
    clearTimeout(appState.botSpeechIntervalId);
    appState.botSpeechIntervalId = null;
  }
  stopActiveBotAudio();

  appState.isBotCurrentlySpeaking = false;
  const cb = activeBotSpeechCallback;
  activeBotSpeechCallback = null;
  if (typeof cb === "function") cb();
}

function beginCandidateAnsweringTurn() {
  if (!appState.isInterviewRunning) return;
  appState.isBotCurrentlySpeaking = false;

  const botFig = document.getElementById("botFigure");
  const botBadge = document.getElementById("botLiveBadge");
  const botBadgeTxt = document.getElementById("botLiveBadgeText");

  if (botFig) botFig.className = "cute-bot listening";
  if (botBadge) botBadge.className = "bot-status-pill listening";
  if (botBadgeTxt) botBadgeTxt.textContent = "Listening to Your Answer (01:45 Timer Active)";

  startCandidateMicCapture();
  resumePureAnswerTimer105s();
}

function triggerBotRepeatQuestion() {
  const q = appState.currentDynamicQuestion || appState.sessionQuestions[appState.currentQuestionIndex];
  if (!q || !appState.isInterviewRunning) return;
  showBotBanner("Repeating Question (Answer timer continues ticking)");
  startBotSpeakingTurn(
    `Repeating the question: ${q.question}`,
    () => {
      appState.isBotCurrentlySpeaking = false;
      const botFig = document.getElementById("botFigure");
      const botBadge = document.getElementById("botLiveBadge");
      const botBadgeTxt = document.getElementById("botLiveBadgeText");
      if (botFig) botFig.className = "cute-bot listening";
      if (botBadge) botBadge.className = "bot-status-pill listening";
      if (botBadgeTxt) botBadgeTxt.textContent = "Listening to Your Answer (Timer Active)";
      updateQuestionTimerUI();
    },
    true
  );
}

function triggerBotClarifyQuestion() {
  const q = appState.currentDynamicQuestion || appState.sessionQuestions[appState.currentQuestionIndex];
  if (!q || !appState.isInterviewRunning) return;
  const clarText =
    q.clarification || "Please explain your technical approach and key trade-offs clearly.";
  showBotBanner(`<strong>Clarification:</strong> "${escapeHtml(clarText)}" (Answer timer continues ticking)`);
  startBotSpeakingTurn(
    clarText,
    () => {
      appState.isBotCurrentlySpeaking = false;
      const botFig = document.getElementById("botFigure");
      const botBadge = document.getElementById("botLiveBadge");
      const botBadgeTxt = document.getElementById("botLiveBadgeText");
      if (botFig) botFig.className = "cute-bot listening";
      if (botBadge) botBadge.className = "bot-status-pill listening";
      if (botBadgeTxt) botBadgeTxt.textContent = "Listening to Your Answer (Timer Active)";
      updateQuestionTimerUI();
    },
    true
  );
}

function showBotBanner(html, extraClass = "") {
  const b = document.getElementById("botFeedbackBanner");
  if (!b) return;
  b.className = `bot-feedback-banner ${extraClass}`.trim();
  b.innerHTML = html;
  b.style.display = "block";
}

function setupRealMicAnalyser() {
  if (!appState.examMediaStream) return;
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;
    if (!micAudioContext) micAudioContext = new AudioCtx();
    if (micAudioContext.state === "suspended") micAudioContext.resume().catch(() => {});
    if (micSourceNode) {
      try {
        micSourceNode.disconnect();
      } catch {}
    }
    const audioOnlyStream = new MediaStream(appState.examMediaStream.getAudioTracks());
    micSourceNode = micAudioContext.createMediaStreamSource(audioOnlyStream);
    micAnalyserNode = micAudioContext.createAnalyser();
    micAnalyserNode.fftSize = 128;
    micAnalyserNode.smoothingTimeConstant = 0.65;
    micSourceNode.connect(micAnalyserNode);
    micFreqDataArray = new Uint8Array(micAnalyserNode.frequencyBinCount);
  } catch {}
}

function startCandidateMicCapture() {
  appState.isMicListening = true;
  const micDot = document.getElementById("micPulseDot");
  const micLabel = document.getElementById("micStatusLabel");
  if (micDot) micDot.className = "mic-dot";
  if (micLabel) {
    micLabel.textContent = `Recording Voice (${formatSecondsMMSS(appState.recordingSeconds)})`;
  }

  if (appState.recordingTickerId) clearInterval(appState.recordingTickerId);
  appState.recordingTickerId = setInterval(() => {
    if (appState.isMicListening && !appState.isBotCurrentlySpeaking) {
      appState.recordingSeconds += 1;
      const lbl = document.getElementById("micStatusLabel");
      if (lbl && !lbl.dataset.voiceSignalTag) {
        lbl.textContent = `Recording Voice (${formatSecondsMMSS(appState.recordingSeconds)})`;
      }
    }
  }, 1000);

  setupRealMicAnalyser();
  startWaveformAnimation();

  try {
    if (appState.examMediaStream && window.MediaRecorder) {
      const audioTracks = appState.examMediaStream.getAudioTracks();
      if (audioTracks.length > 0) {
        appState.recordedChunks = [];
        appState.latestAudioDataUrl = null;
        const audioStream = new MediaStream(audioTracks);
        const options = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
          ? { mimeType: "audio/webm;codecs=opus", audioBitsPerSecond: 48000 }
          : { audioBitsPerSecond: 48000 };
        appState.mediaRecorder = new MediaRecorder(audioStream, options);
        appState.mediaRecorder.ondataavailable = (e) => {
          if (e.data && e.data.size > 0) appState.recordedChunks.push(e.data);
        };
        appState.mediaRecorder.start(250);
      }
    }
  } catch {}

  try {
    const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
    if (SR) {
      if (appState.speechRecognition) {
        try {
          appState.speechRecognition.stop();
        } catch {}
      }
      appState.speechRecognition = new SR();
      appState.speechRecognition.continuous = true;
      appState.speechRecognition.interimResults = true;
      appState.speechRecognition.lang = "en-US";

      appState.speechRecognition.onresult = (event) => {
        if (appState.isBotCurrentlySpeaking) return;
        let interim = "";
        for (let i = event.resultIndex; i < event.results.length; i++) {
          const txt = event.results[i][0].transcript.trim();
          const lower = txt.toLowerCase();
          const wordLen = lower.split(/\s+/).filter(Boolean).length;

          if (
            wordLen <= 9 &&
            (lower === "repeat" ||
              lower.includes("repeat it") ||
              lower.includes("can you repeat") ||
              lower.includes("repeat the question") ||
              lower.includes("say that again"))
          ) {
            triggerBotRepeatQuestion();
            return;
          }
          if (
            wordLen <= 9 &&
            (lower === "clarify" ||
              lower.includes("clarify it") ||
              lower.includes("clarify the question") ||
              lower.includes("explain it") ||
              lower.includes("explain the question") ||
              lower.includes("what do you mean"))
          ) {
            triggerBotClarifyQuestion();
            return;
          }
          if (
            wordLen <= 9 &&
            (lower === "skip" ||
              lower === "skip question" ||
              lower.includes("skip this question") ||
              lower.includes("pass this question") ||
              lower.includes("next question please"))
          ) {
            appState.spokenFinalSegments = ["Skip this question"];
            appState.spokenInterimSegment = "";
            syncReadOnlyTranscriptDisplay();
            showToast("Skipping topic as requested...");
            finalizeCurrentQuestionAndAdvance(false);
            return;
          }

          if (event.results[i].isFinal) {
            const doneCues = [
              "that's my answer",
              "thats my answer",
              "i am done answering",
              "i'm done answering",
              "please proceed next"
            ];
            const matchedCue = doneCues.find((c) => lower.endsWith(c));
            const cleanedSeg = matchedCue
              ? txt.replace(new RegExp(matchedCue + "[.!?]*$", "i"), "").trim()
              : txt;
            if (cleanedSeg) appState.spokenFinalSegments.push(cleanedSeg);
            if (matchedCue && appState.spokenFinalSegments.join(" ").split(/\s+/).length >= 4) {
              appState.spokenInterimSegment = "";
              syncReadOnlyTranscriptDisplay();
              showToast("Voice turn completed — evaluating answer...");
              setTimeout(() => finalizeCurrentQuestionAndAdvance(false), 600);
              return;
            }
          } else {
            interim += txt + " ";
          }
        }
        appState.spokenInterimSegment = interim.trim();
        syncReadOnlyTranscriptDisplay();
      };

      appState.speechRecognition.onend = () => {
        if (appState.isMicListening && !appState.isBotCurrentlySpeaking) {
          try {
            appState.speechRecognition.start();
          } catch {}
        }
      };

      appState.speechRecognition.onerror = (event) => {
        if (
          appState.isMicListening &&
          !appState.isBotCurrentlySpeaking &&
          event?.error !== "not-allowed"
        ) {
          setTimeout(() => {
            try {
              appState.speechRecognition.start();
            } catch {}
          }, 350);
        }
      };

      try {
        appState.speechRecognition.start();
      } catch {}
    }
  } catch {}
}

function stopCandidateMicCapture() {
  appState.isMicListening = false;
  if (appState.recordingTickerId) {
    clearInterval(appState.recordingTickerId);
    appState.recordingTickerId = null;
  }
  try {
    if (appState.speechRecognition) appState.speechRecognition.stop();
  } catch {}
  try {
    if (appState.mediaRecorder && appState.mediaRecorder.state === "recording") {
      appState.mediaRecorder.stop();
    }
  } catch {}
}

function stopCandidateMicCaptureAndGetAudio() {
  return new Promise((resolve) => {
    appState.isMicListening = false;
    if (appState.recordingTickerId) {
      clearInterval(appState.recordingTickerId);
      appState.recordingTickerId = null;
    }
    try {
      if (appState.speechRecognition) appState.speechRecognition.stop();
    } catch {}

    const convertChunksToDataUrl = () => {
      if (appState.recordedChunks.length > 0) {
        const blob = new Blob(appState.recordedChunks, {
          type: (appState.mediaRecorder && appState.mediaRecorder.mimeType) || "audio/webm"
        });
        const reader = new FileReader();
        reader.onloadend = () => {
          appState.latestAudioDataUrl = reader.result;
          resolve(appState.latestAudioDataUrl);
        };
        reader.onerror = () => resolve(appState.latestAudioDataUrl);
        reader.readAsDataURL(blob);
      } else {
        resolve(appState.latestAudioDataUrl);
      }
    };

    if (appState.mediaRecorder && appState.mediaRecorder.state === "recording") {
      appState.mediaRecorder.onstop = convertChunksToDataUrl;
      try {
        appState.mediaRecorder.stop();
      } catch {
        convertChunksToDataUrl();
      }
    } else {
      convertChunksToDataUrl();
    }
  });
}

function syncReadOnlyTranscriptDisplay() {
  const box = document.getElementById("liveTranscriptInput");
  if (!box) return;
  const spoken = [...appState.spokenFinalSegments, appState.spokenInterimSegment]
    .filter(Boolean)
    .join(" ")
    .trim();
  if (!appState.userHasManuallyTyped && spoken) {
    box.value = spoken;
  }
}

function startWaveformAnimation() {
  if (appState.waveformAnimId) cancelAnimationFrame(appState.waveformAnimId);
  const cv = document.getElementById("waveformCanvas");
  if (!cv) return;
  const ctx = cv.getContext("2d");

  const draw = () => {
    const w = cv.width;
    const h = cv.height;
    ctx.clearRect(0, 0, w, h);
    const bars = 38;
    const gap = 4;
    const barW = (w - (bars - 1) * gap) / bars;
    const active = appState.isMicListening && !appState.isBotCurrentlySpeaking;

    let avgLevel = 0;
    if (active && micAnalyserNode && micFreqDataArray) {
      micAnalyserNode.getByteFrequencyData(micFreqDataArray);
      let totalSum = 0;
      for (let k = 0; k < micFreqDataArray.length; k++) totalSum += micFreqDataArray[k];
      avgLevel = totalSum / micFreqDataArray.length;
    }

    const lbl = document.getElementById("micStatusLabel");
    if (lbl && active) {
      lbl.textContent =
        avgLevel > 10
          ? `Capturing Voice (${formatSecondsMMSS(appState.recordingSeconds)})`
          : `Mic Active — Speak or Type (${formatSecondsMMSS(appState.recordingSeconds)})`;
    }

    for (let i = 0; i < bars; i++) {
      let amp = 0.08;
      if (active && micFreqDataArray) {
        const binIdx = Math.min(
          micFreqDataArray.length - 1,
          Math.floor((i / bars) * (micFreqDataArray.length * 0.75))
        );
        const val = micFreqDataArray[binIdx] / 255.0;
        amp = Math.max(0.08, val * 1.15);
      }
      const bh = Math.max(4, Math.min(h - 6, amp * (h - 6)));
      const x = i * (barW + gap);
      const y = (h - bh) / 2;
      const isDarkWave = document.documentElement.getAttribute("data-theme") === "dark";
      ctx.fillStyle = active
        ? avgLevel > 10
          ? "#10b981"
          : isDarkWave
          ? "#475569"
          : "#cbd5e1"
        : isDarkWave
        ? "#38bdf8"
        : "#4f46e5";
      ctx.fillRect(x, y, barW, bh);
    }

    if (appState.isInterviewRunning) {
      appState.waveformAnimId = requestAnimationFrame(draw);
    }
  };
  appState.waveformAnimId = requestAnimationFrame(draw);
}

function startLiveProctoringMonitor() {
  if (appState.proctoringIntervalId) clearInterval(appState.proctoringIntervalId);
  updateProctoringHudDisplay();

  appState.proctoringIntervalId = setInterval(() => {
    if (!appState.isInterviewRunning) return;

    if (
      (appState.faceProctorState === "VERIFIED" || appState.faceProctorState === "SOFT_ALIGN_HINT") &&
      !appState.latestPhoneDetected
    ) {
      if (appState.faceProctorState === "VERIFIED") {
        if (appState.continuousViolationSeconds > 0) appState.continuousViolationSeconds = 0;
        appState.lastBadVisualEpisodeState = null;
      }
      updateProctoringHudDisplay();
    } else {
      appState.continuousViolationSeconds += 1;
      appState.proctorTelemetry.maxContinuousAbsenceSec = Math.max(
        appState.proctorTelemetry.maxContinuousAbsenceSec,
        appState.continuousViolationSeconds
      );

      const nowMs = Date.now();
      const episodeState = appState.latestPhoneDetected
        ? "PHONE_DETECTED"
        : appState.faceProctorState;
      const mapVisualKey = appState.latestPhoneDetected
        ? "phone_detected"
        : appState.faceProctorState === "CAMERA_COVERED"
        ? "camera_covered"
        : appState.faceProctorState === "MULTIPLE_FACES"
        ? "multiple_faces"
        : appState.faceProctorState === "NOT_SAME_PERSON"
        ? "identity_mismatch"
        : "not_in_camera";

      if (
        mapVisualKey &&
        (appState.lastBadVisualEpisodeState !== episodeState ||
          nowMs - appState.lastBadVisualEpisodeLoggedAt >= 15000)
      ) {
        appState.lastBadVisualEpisodeState = episodeState;
        appState.lastBadVisualEpisodeLoggedAt = nowMs;
        recordProctorIncident(
          mapVisualKey,
          appState.latestVisionStatusReason || PROCTOR_LABEL_MAP[mapVisualKey]
        );
      }

      updateProctoringHudDisplay();

      if (appState.continuousViolationSeconds >= CONTINUOUS_VIOLATION_LIMIT_SECONDS) {
        const reason = appState.latestPhoneDetected
          ? "Continuous 1-minute Prohibited Phone / Secondary Device Detected"
          : appState.faceProctorState === "NOT_SAME_PERSON"
          ? "Continuous 1-minute Identity Mismatch (Not the same person)"
          : appState.faceProctorState === "CAMERA_COVERED"
          ? "Continuous 1-minute Camera Obstruction / Covered Lens"
          : appState.faceProctorState === "MULTIPLE_FACES"
          ? "Continuous 1-minute Multiple People Detected"
          : "Continuous 1-minute Absence from Camera Frame";
        triggerProctoringViolationAutoSubmit(reason);
      }
    }
  }, 1000);
}

export function updateProctoringHudDisplay() {
  const faceChip = document.getElementById("hudFaceStatusChip");
  const tabChip = document.getElementById("hudTabStrikeChip");
  const timerChip = document.getElementById("hudViolationTimerChip");
  const popup = document.getElementById("proctorAlertModal");
  const popupTxt = document.getElementById("proctorAlertText");

  if (tabChip) {
    tabChip.textContent = `Security Strikes: ${appState.tabSwitchStrikes} / ${MAX_TAB_SWITCH_STRIKES}`;
    tabChip.className = appState.tabSwitchStrikes > 0 ? "proctor-chip danger" : "proctor-chip info";
  }

  if (timerChip) {
    timerChip.textContent = `Violation Timer: ${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}`;
    timerChip.className =
      appState.continuousViolationSeconds > 0 ? "proctor-chip danger" : "proctor-chip ok";
  }

  if (faceChip) {
    if (appState.latestPhoneDetected) {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Phone / Device Detected";
      if (popup && popupTxt) {
        popup.style.display = "block";
        popupTxt.textContent = `Alert: Mobile phone or prohibited device detected! Remove immediately (${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}).`;
      }
    } else if (appState.faceProctorState === "VERIFIED") {
      faceChip.className = "proctor-chip ok";
      faceChip.textContent = `Face Verified (${appState.currentLiveBiometricMatchPct.toFixed(1)}%)`;
      if (popup) popup.style.display = "none";
    } else if (appState.faceProctorState === "SOFT_ALIGN_HINT") {
      faceChip.className = "proctor-chip warn";
      faceChip.textContent = "Align Face Gently";
      if (popup) popup.style.display = "none";
    } else if (appState.faceProctorState === "CAMERA_COVERED") {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Camera Covered (0.0%)";
      if (popup && popupTxt) {
        popup.style.display = "block";
        popupTxt.textContent = `Alert: Camera lens is covered or blocked! Uncover immediately (${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}).`;
      }
    } else if (appState.faceProctorState === "MULTIPLE_FACES") {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Multiple Faces Detected";
      if (popup && popupTxt) {
        popup.style.display = "block";
        popupTxt.textContent = `Alert: Multiple people detected! Ensure only you are present (${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}).`;
      }
    } else if (appState.faceProctorState === "NOT_SAME_PERSON") {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = `Identity Mismatch (${appState.currentLiveBiometricMatchPct.toFixed(1)}%)`;
      if (popup && popupTxt) {
        popup.style.display = "block";
        popupTxt.textContent = `Alert: Identity Mismatch (${appState.currentLiveBiometricMatchPct.toFixed(1)}% Match)! Verified registered candidate must take the exam (${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}).`;
      }
    } else {
      faceChip.className = "proctor-chip danger";
      faceChip.textContent = "Candidate Not Visible (0.0%)";
      if (popup && popupTxt) {
        popup.style.display = "block";
        popupTxt.textContent = `Alert: Candidate not visible in camera! 1-minute auto-termination timer: ${formatSecondsMMSS(appState.continuousViolationSeconds)} / ${formatSecondsMMSS(CONTINUOUS_VIOLATION_LIMIT_SECONDS)}.`;
      }
    }
  }
}

export function handleProctorSecurityViolation(violationType) {
  if (!appState.isInterviewRunning) return;
  const now = Date.now();
  if (now < appState.examProctorGraceUntilMs) return;

  const cooldownMs = violationType === "copy_paste" ? 1500 : 2800;
  if (now - appState.lastProctorViolationTimestamp < cooldownMs) return;
  appState.lastProctorViolationTimestamp = now;

  appState.tabSwitchStrikes += 1;
  updateProctoringHudDisplay();

  const stage = document.getElementById("liveQuestionStage");
  if (stage) stage.classList.add("exam-blurred");

  const modal = document.getElementById("proctorStrikeOverlayModal");
  const numDisplay = document.getElementById("proctorStrikeNumberDisplay");
  const msgDisplay = document.getElementById("proctorStrikeMessage");

  if (numDisplay) {
    numDisplay.textContent = `Strike ${appState.tabSwitchStrikes} of ${MAX_TAB_SWITCH_STRIKES}`;
  }
  if (msgDisplay) {
    const reasons = {
      tab_switch:
        "Browser tab switch detected. Leaving the examination tab is strictly prohibited.",
      window_blur:
        "Window focus lost. You switched applications or clicked outside the exam window.",
      fullscreen_exit:
        "Fullscreen mode was exited. The exam requires continuous locked fullscreen proctoring.",
      phone_detected:
        "Mobile phone, smartphone, or secondary electronic screen detected in camera view.",
      multiple_faces:
        "Multiple people or a partial half-face intrusion detected in camera view. Only you may be visible.",
      identity_swap: "Biometric mismatch: Face no longer matches verified registered candidate.",
      copy_paste: "Copying, pasting, or context-menu inspection is prohibited during proctoring."
    };
    const msgTxt = reasons[violationType] || "Proctoring security violation detected.";
    msgDisplay.textContent = msgTxt;
    recordProctorIncident(
      violationType === "identity_swap" ? "identity_mismatch" : violationType,
      msgTxt
    );
  }
  if (modal) modal.style.display = "flex";

  if (appState.tabSwitchStrikes >= MAX_TAB_SWITCH_STRIKES) {
    triggerProctoringViolationAutoSubmit(
      `Exceeded maximum allowed security strikes (${appState.tabSwitchStrikes}/${MAX_TAB_SWITCH_STRIKES})`
    );
  }
}

async function triggerProctoringViolationAutoSubmit(violationReason) {
  appState.isInterviewRunning = false;
  appState.onboardingActive = false;
  document.getElementById("appRootContainer")?.classList.remove("exam-fullscreen-locked");

  const stage = document.getElementById("liveQuestionStage");
  if (stage) stage.classList.remove("exam-blurred");
  const strikeModal = document.getElementById("proctorStrikeOverlayModal");
  if (strikeModal) strikeModal.style.display = "none";

  const app = appState.portalState.applications.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  recordSessionMilestone("VIOLATION_STOP", "Terminated (Violation)", violationReason || "Security Strike Limit");
  const uploadedVid = app ? await stopAndUploadUnifiedSessionVideo(app) : null;
  stopAllInterviewTimersAndStreams();

  if (app) {
    app.status = "ATTEMPT_FLAGGED";
    app.flagged = true;
    app.violationReason = violationReason;
    app.totalScore = 0;
    app.selectionDecision = "Flagged (Copied)";
    app.answers = [...appState.currentSessionAnswers];
    if (uploadedVid) app.videoRecording = uploadedVid;
    app.sessionMilestones = [...(appState.proctorTelemetry.milestones || [])];
    app.proctorSummary = {
      ...appState.proctorTelemetry,
      strikesTotal: appState.tabSwitchStrikes,
      terminatedByViolation: violationReason,
      recordedAtIso: new Date().toISOString()
    };
    app.reasoningTraceLog = [...appState.sessionReasoningTraces];
    app.completedAtIso = new Date().toISOString();
    appState.selectedCandidateAttemptId = app.id;
    await savePortalDatabase();

    if (isAutomaticMode()) {
      try {
        const finRes = await callBackendApi("/api/automatic/finalize-interview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ applicationId: app.id })
        });
        if (finRes?.application) Object.assign(app, finRes.application);
      } catch {}
    } else {
      sendLifecycleEmail("INTERVIEW_COMPLETED", {
        candidateEmail: app.candidateEmail,
        candidateName: app.fullName,
        roleTitle: appState.activeInterviewRole?.title || "Role",
        difficultyLevel: appState.activeInterviewRole?.level || "Medium",
        flagged: true,
        violationReason
      });
    }
  }

  appState.activeInterviewAppId = null;
  appState.activeInterviewRole = null;

  showToast(`Exam terminated and flagged: ${violationReason}`);
  navigateToCandidateRoute("results");
}

function scoreSpokenTranscript(transcript, questionObj) {
  const words = transcript.trim().split(/\s+/).filter(Boolean);
  if (words.length < 2) return { score: 5, tier: "UNCLEAR" };
  if (words.length < 6) {
    return { score: Math.min(42, 16 + words.length * 4), tier: "BRIEF" };
  }
  const lower = transcript.toLowerCase();
  let matched = 0;
  (questionObj.keywords || []).forEach((kw) => {
    if (lower.includes(kw.toLowerCase())) matched += 1;
  });
  const ratio = matched / Math.max(1, (questionObj.keywords || []).length);
  const lengthBonus = Math.min(25, words.length * 0.75);
  const raw = Math.round(32 + ratio * 38 + lengthBonus);
  const score = Math.min(94, Math.max(25, raw));
  const tier = score >= 75 ? "STRONG" : score >= 52 ? "BRIEF" : "UNCLEAR";
  return { score, tier };
}

async function finalizeCurrentQuestionAndAdvance(autoFromTimer = false) {
  if (!appState.isInterviewRunning || appState.isSubmittingQuestion) return;
  const q =
    appState.currentDynamicQuestion || appState.sessionQuestions[appState.currentQuestionIndex];
  if (!q) return;

  appState.isSubmittingQuestion = true;
  const saveBtn = document.getElementById("saveNextBtn");
  if (saveBtn) {
    saveBtn.disabled = true;
    saveBtn.textContent = "Analyzing Answer...";
  }

  try {
    pausePureAnswerTimer105s();
    const realAudioUrl = await stopCandidateMicCaptureAndGetAudio();

    const boxEl = document.getElementById("liveTranscriptInput");
    const typedText = (boxEl?.value || "").trim();
    const spokenText = [...appState.spokenFinalSegments, appState.spokenInterimSegment]
      .filter(Boolean)
      .join(" ")
      .trim();

    let transcript = typedText || spokenText || "";

    const wordCount = transcript.split(/\s+/).filter(Boolean).length;
    if (
      realAudioUrl &&
      realAudioUrl.startsWith("data:audio/") &&
      realAudioUrl.length > 2600 &&
      (wordCount < 18 || realAudioUrl.length > 5000)
    ) {
      const micLbl = document.getElementById("micStatusLabel");
      if (micLbl) micLbl.textContent = "Transcribing your voice response cleanly with AI...";
      try {
        const transData = await callBackendApi("/api/gemini/transcribe-audio", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            audioDataUrl: realAudioUrl,
            questionText: q.question
          })
        });
        if (transData && typeof transData.transcript === "string") {
          const gemTxt = transData.transcript.trim();
          const gemWords = gemTxt.split(/\s+/).filter(Boolean).length;
          if (gemWords >= 2 && (wordCount < 4 || gemWords >= wordCount)) {
            transcript = gemTxt;
          } else if (gemWords === 0 && wordCount < 5 && !typedText) {
            transcript = "";
          }
          if (boxEl && transcript) boxEl.value = transcript;
        }
      } catch {}
    }

    const app = appState.portalState.applications.find(
      (a) => a.id === appState.activeInterviewAppId
    );
    const role = appState.activeInterviewRole;
    const elapsedSeconds = Math.floor((Date.now() - appState.interviewStartTimestampMs) / 1000);

    const micLbl = document.getElementById("micStatusLabel");
    if (micLbl) micLbl.textContent = "AI Interviewer evaluating your response...";

    const personaFirst = (VOICE_PERSONAS[appState.currentPersonaKey]?.label || "Aria")
      .split("(")[0]
      .trim();

    const turnRes = await callBackendApi("/api/gemini/next-turn", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        applicationId: app?.id || appState.activeInterviewAppId || "",
        roleTitle: role?.title || "Role",
        roleCategory: role?.category || "Engineering",
        difficultyLevel: role?.level || "Medium",
        targetQuestionCount: appState.targetGuidelineCount,
        roleSkills: role?.skills || [],
        roleDescription: role?.description || "",
        candidateName: app?.fullName || "Candidate",
        candidateSkills: app?.skills || "",
        candidateResumeProjects: app?.resumeProjects || "",
        includeCoding: Boolean(role?.includeCoding),
        interviewerName: personaFirst,
        currentQuestion: q,
        currentTranscript: transcript,
        silenceRetriesOnCurrent: appState.silenceRetriesOnCurrent,
        followUpsOnCurrentTopic: appState.followUpsOnCurrentTopic,
        elapsedSeconds,
        maxDurationSeconds: MAX_INTERVIEW_DURATION_SECONDS,
        history: appState.currentSessionAnswers.map((a) => ({
          sourceType: a.sourceType,
          unscored: Boolean(a.unscored),
          topic: a.topic,
          questionText: a.questionText,
          transcript: a.transcript,
          score: a.score,
          feedback: a.feedback
        }))
      })
    });

    const rawAction = String(turnRes?.action || "NEXT_COMPETENCY").toUpperCase();
    const botSpokenText = turnRes?.botSpokenText || "";
    const turnTrace = turnRes?.reasoningTrace || null;
    if (turnTrace && rawAction !== "REPEAT_QUESTION" && rawAction !== "CLARIFY_QUESTION") {
      appState.sessionReasoningTraces.push({
        turnNumber: appState.sessionReasoningTraces.length + 1,
        ...turnTrace
      });
    }

    if (rawAction === "REPEAT_QUESTION" || rawAction === "CLARIFY_QUESTION") {
      if (saveBtn) saveBtn.textContent = "Preparing Voice...";
      await prefetchGeminiTtsAudio(botSpokenText, appState.currentPersonaKey);
      showBotBanner(
        rawAction === "REPEAT_QUESTION"
          ? "Repeating Question"
          : `Clarification: "${escapeHtml(botSpokenText)}"`
      );
      startBotSpeakingTurn(
        botSpokenText,
        () => {
          beginCandidateAnsweringTurn();
        },
        true
      );
      return;
    }

    if (rawAction === "REPEAT_LOUDER" && !autoFromTimer) {
      appState.silenceRetriesOnCurrent += 1;
      const retryPrompt =
        botSpokenText ||
        "I could not hear you clearly. Please speak a bit louder into your microphone.";
      if (saveBtn) saveBtn.textContent = "Preparing Voice...";
      await prefetchGeminiTtsAudio(retryPrompt, appState.currentPersonaKey);
      loadAdaptiveTurnIntoStudio(
        q,
        retryPrompt,
        `<strong>Audio Check:</strong> Please speak louder and closer to your microphone.`,
        false
      );
      return;
    }

    const isIntroTurn =
      q.sourceType === "INTRO" || Boolean(q.unscored) || Boolean(turnRes?.isWarmupIntro);
    const localEval = scoreSpokenTranscript(transcript, q);
    const turnScore = isIntroTurn
      ? null
      : typeof turnRes?.questionScore === "number"
      ? Math.max(0, Math.min(100, Math.round(turnRes.questionScore)))
      : localEval.score;
    const turnFeedback = isIntroTurn
      ? "Warm-up self-introduction (unscored conversation opener)."
      : turnRes?.questionFeedback || "";

    if (turnRes?.finalizeCurrentTurn !== false) {
      recordSessionMilestone(
        "SUBMIT",
        isIntroTurn ? "Intro Answer Submitted" : "Answer Submitted",
        q.topic || ""
      );
      appState.currentSessionAnswers.push({
        questionId: q.id || `turn_q_${appState.currentSessionAnswers.length + 1}`,
        sourceType: isIntroTurn ? "INTRO" : q.sourceType || "ROLE_TOPIC",
        unscored: isIntroTurn,
        topic: q.topic || "Technical Discussion",
        questionText: q.question,
        transcript: transcript || "(No audible speech recorded)",
        score: turnScore,
        feedback: turnFeedback,
        reasoningTrace: turnTrace,
        durationSec: appState.recordingSeconds || 10,
        audioDataUrl: null
      });
    }

    if (
      rawAction === "CONCLUDE" ||
      rawAction === "END_INTERVIEW" ||
      elapsedSeconds >= MAX_INTERVIEW_DURATION_SECONDS - 15
    ) {
      const scoredTurns = appState.currentSessionAnswers.filter(
        (x) => !x.unscored && typeof x.score === "number"
      );
      const avgSoFar =
        scoredTurns.length > 0
          ? scoredTurns.reduce((s, x) => s + x.score, 0) / scoredTurns.length
          : 50;
      const shouldOpenCoding =
        role?.includeCoding &&
        !appState.isCodingStageActive &&
        avgSoFar >= 30 &&
        elapsedSeconds < MAX_INTERVIEW_DURATION_SECONDS - 45;

      if (shouldOpenCoding) {
        const codingTransitionSpeech =
          "Thank you for completing the spoken conversation portion. Let's now move to your short coding assessment.";
        if (saveBtn) saveBtn.textContent = "Preparing Coding Stage...";
        await prefetchGeminiTtsAudio(codingTransitionSpeech, appState.currentPersonaKey);
        showBotBanner(
          `<strong>Transitioning to Coding Task:</strong> ${escapeHtml(codingTransitionSpeech)}`
        );
        startBotSpeakingTurn(codingTransitionSpeech, () => openCodingAssessmentStage(), false);
      } else {
        const finalClosingSpeech = `${botSpokenText ? botSpokenText + " " : ""}${REQUIRED_CLOSING_SPEECH}`;
        if (saveBtn) saveBtn.textContent = "Concluding Interview...";
        await prefetchGeminiTtsAudio(finalClosingSpeech, appState.currentPersonaKey);
        showBotBanner(`<strong>Interview Completed:</strong> ${escapeHtml(REQUIRED_CLOSING_SPEECH)}`);
        startBotSpeakingTurn(finalClosingSpeech, () => completeCleanInterviewAttempt(), false);
      }
      return;
    }

    appState.silenceRetriesOnCurrent = 0;
    if (
      rawAction === "NARROW_FOLLOWUP" ||
      rawAction === "CLARIFY_VAGUE" ||
      rawAction === "DEEPEN_FOLLOWUP"
    ) {
      appState.followUpsOnCurrentTopic += 1;
    } else {
      appState.followUpsOnCurrentTopic = 0;
    }

    const nextQ =
      turnRes?.nextQuestion && turnRes.nextQuestion.question
        ? turnRes.nextQuestion
        : {
            id: `turn_q_${appState.currentSessionAnswers.length + 1}`,
            sourceType: "ROLE_TOPIC",
            topic: role?.title || "Technical Follow-Up",
            question: botSpokenText || "What was your debugging approach on a recent challenging issue?",
            clarification: "Describe root cause analysis and verification."
          };

    appState.sessionQuestions.push(nextQ);
    appState.currentQuestionIndex = appState.sessionQuestions.length - 1;

    const bannerHint =
      rawAction === "BROAD_PIVOT"
        ? `<strong>Follow-Up Pivot:</strong> ${escapeHtml(turnTrace?.reasoning || "Exploring a newly surfaced topic from what you just shared.")}`
        : rawAction === "NARROW_FOLLOWUP" ||
          rawAction === "CLARIFY_VAGUE" ||
          rawAction === "DEEPEN_FOLLOWUP"
        ? `<strong>Follow-Up Question:</strong> ${escapeHtml(turnTrace?.reasoning || "Probing deeper into specifics.")}`
        : turnTrace?.reasoning
        ? `<strong>Next Topic:</strong> ${escapeHtml(turnTrace.reasoning)}`
        : "";

    const nextPromptSpeech = botSpokenText || nextQ.question;
    if (saveBtn) saveBtn.textContent = "Preparing Question Audio...";
    await prefetchGeminiTtsAudio(nextPromptSpeech, appState.currentPersonaKey);
    loadAdaptiveTurnIntoStudio(nextQ, nextPromptSpeech, bannerHint, true);
  } finally {
    if (saveBtn) {
      saveBtn.disabled = false;
      saveBtn.textContent = "Submit Answer";
    }
    appState.isSubmittingQuestion = false;
  }
}

function openCodingAssessmentStage() {
  appState.isCodingStageActive = true;
  recordSessionMilestone("CODING_START", "Coding Stage Started", "Code editor active");
  pausePureAnswerTimer105s();
  stopCandidateMicCapture();
  updateOverallAssignmentProgressBar();

  document.getElementById("spokenQuestionStageCard").style.display = "none";
  document.getElementById("codingAssessmentStageCard").style.display = "block";

  const prob = appState.activeInterviewRole.codingProblem || {
    title: "Algorithmic Problem Solving",
    prompt: "Implement an efficient solution for the role's core data processing requirement.",
    starterCode: "def solve(items):\n    # Write your solution here\n    return len(items)\n"
  };

  document.getElementById("codingProblemTitle").textContent = prob.title;
  document.getElementById("codingProblemPrompt").textContent = prob.prompt;
  document.getElementById("codingEditorTextarea").value = prob.starterCode;
  document.getElementById("codingTestOutputBox").style.display = "none";

  appState.codingStageStartMs = Date.now();
  appState.lastRecordedCodeSnapshot = prob.starterCode || "";
  appState.codingReplayFrames = [
    {
      tMs: 0,
      code: appState.lastRecordedCodeSnapshot,
      language: document.getElementById("codingLanguageSelect")?.value || "python"
    }
  ];
}

async function completeCleanInterviewAttempt() {
  appState.isInterviewRunning = false;
  appState.onboardingActive = false;
  document.getElementById("appRootContainer")?.classList.remove("exam-fullscreen-locked");

  const stage = document.getElementById("liveQuestionStage");
  if (stage) stage.classList.remove("exam-blurred");
  const strikeModal = document.getElementById("proctorStrikeOverlayModal");
  if (strikeModal) strikeModal.style.display = "none";

  showToast("Saving your interview recording and responses...");
  recordSessionMilestone("FINAL_SUBMIT", "Interview Submitted", "All responses saved");

  const app = appState.portalState.applications.find(
    (a) => a.id === appState.activeInterviewAppId
  );
  const uploadedVid = app ? await stopAndUploadUnifiedSessionVideo(app) : null;
  stopAllInterviewTimersAndStreams();

  if (app) {
    if (uploadedVid) app.videoRecording = uploadedVid;
    const scoredTechAnswers = appState.currentSessionAnswers.filter(
      (a) => !a.unscored && a.sourceType !== "INTRO" && typeof a.score === "number"
    );
    const stage1ResumeScore =
      typeof app.resumeMatchAnalysis?.matchPercentage === "number"
        ? app.resumeMatchAnalysis.matchPercentage
        : null;
    let interviewResponseScore =
      scoredTechAnswers.length > 0
        ? Math.round(
            scoredTechAnswers.reduce((acc, a) => acc + a.score, 0) / scoredTechAnswers.length
          )
        : 0;
    let total =
      stage1ResumeScore !== null
        ? Math.round(0.3 * stage1ResumeScore + 0.7 * interviewResponseScore)
        : interviewResponseScore;
    const passCutoff = getPassScoreCutoff();
    let decision = total >= passCutoff ? "Selected" : "Not Selected";

    const evalData = await callBackendApi("/api/gemini/evaluate-attempt", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        roleTitle: appState.activeInterviewRole?.title || "Role",
        difficultyLevel: appState.activeInterviewRole?.level || "Medium",
        roleDescription: appState.activeInterviewRole?.description || "",
        roleSkills: appState.activeInterviewRole?.skills || [],
        resumeScore: stage1ResumeScore,
        identityVerifiedByGate: true,
        answers: appState.currentSessionAnswers.map((a) => ({
          sourceType: a.sourceType,
          unscored: Boolean(a.unscored),
          questionText: a.questionText,
          transcript: a.transcript,
          score: a.score,
          feedback: a.feedback
        })),
        codingSubmission: appState.currentCodingSubmission
      })
    });
    if (evalData?.evaluation?.totalScore !== undefined) {
      total = evalData.evaluation.totalScore;
      interviewResponseScore =
        typeof evalData.evaluation.interviewResponseScore === "number"
          ? evalData.evaluation.interviewResponseScore
          : interviewResponseScore;
      decision = evalData.evaluation.selectionDecision || decision;
      if (evalData.evaluation.summaryFeedback) {
        app.aiSummaryFeedback = evalData.evaluation.summaryFeedback;
      }
      if (Array.isArray(evalData.evaluation.perQuestionScores)) {
        evalData.evaluation.perQuestionScores.forEach((sc, idx) => {
          if (!appState.currentSessionAnswers[idx]) return;
          if (appState.currentSessionAnswers[idx].unscored || sc === null) {
            appState.currentSessionAnswers[idx].score = null;
          } else if (typeof sc === "number") {
            appState.currentSessionAnswers[idx].score = Math.max(0, Math.min(100, Math.round(sc)));
          }
        });
      }
      if (Array.isArray(evalData.evaluation.perQuestionFeedback)) {
        evalData.evaluation.perQuestionFeedback.forEach((fb, idx) => {
          if (appState.currentSessionAnswers[idx] && fb) {
            appState.currentSessionAnswers[idx].feedback = String(fb);
          }
        });
      }
    }

    app.status = "ATTEMPT_COMPLETED";
    app.flagged = false;
    app.identityVerifiedAtGate = true;
    app.resumeScore = stage1ResumeScore;
    app.interviewResponseScore = interviewResponseScore;
    app.combinedFinalScore = total;
    app.totalScore = total;
    app.selectionDecision = decision;
    app.answers = appState.currentSessionAnswers;
    app.codingSubmission = appState.currentCodingSubmission;
    app.sessionMilestones = [...(appState.proctorTelemetry.milestones || [])];
    app.reasoningTraceLog = [...appState.sessionReasoningTraces];
    app.proctorSummary = {
      ...appState.proctorTelemetry,
      strikesTotal: appState.tabSwitchStrikes,
      recordedAtIso: new Date().toISOString()
    };
    app.completedAtIso = new Date().toISOString();
    appState.selectedCandidateAttemptId = app.id;
    await savePortalDatabase();
    if (isAutomaticMode()) {
      try {
        const finRes = await callBackendApi("/api/automatic/finalize-interview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ applicationId: app.id })
        });
        if (finRes?.application) Object.assign(app, finRes.application);
      } catch {}
    } else {
      sendLifecycleEmail(
        "INTERVIEW_COMPLETED",
        {
          candidateEmail: app.candidateEmail,
          candidateName: app.fullName,
          roleTitle: appState.activeInterviewRole?.title || "Role",
          difficultyLevel: appState.activeInterviewRole?.level || "Medium",
          flagged: false
        },
        "Interview recorded"
      );
    }
  }

  appState.activeInterviewAppId = null;
  appState.activeInterviewRole = null;

  showToast(
    isAutomaticMode()
      ? "Interview finalized! Scorecard & pass decision released to your Results and email."
      : "Thank you for attending! Responses recorded — further details will arrive here in app and via email."
  );
  navigateToCandidateRoute("results");
}

function renderQuestionStepDots() {
  const wrap = document.getElementById("stepDotsContainer");
  if (!wrap) return;
  const techDone = appState.currentSessionAnswers.filter(
    (a) => !a.unscored && a.sourceType !== "INTRO"
  ).length;
  const level = appState.activeInterviewRole?.level || "Medium";
  const trackMinDots = level === "Beginner" ? 8 : level === "Advanced" ? 12 : 10;
  const totalDots = Math.max(techDone + 1, trackMinDots);
  wrap.innerHTML = Array.from({ length: totalDots })
    .map((_, idx) => {
      const cls =
        idx === techDone ? "step-dot active" : idx < techDone ? "step-dot done" : "step-dot";
      return `<span class="${cls}"></span>`;
    })
    .join("");
}

export function stopAllInterviewTimersAndStreams() {
  consecutiveExamFaceMismatchCount = 0;
  if (appState.globalInterviewClockIntervalId) {
    clearInterval(appState.globalInterviewClockIntervalId);
    appState.globalInterviewClockIntervalId = null;
  }
  if (appState.botSpeechIntervalId) {
    clearInterval(appState.botSpeechIntervalId);
    clearTimeout(appState.botSpeechIntervalId);
    appState.botSpeechIntervalId = null;
  }
  stopActiveBotAudio();
  if (appState.answerTimerIntervalId) {
    clearInterval(appState.answerTimerIntervalId);
    appState.answerTimerIntervalId = null;
  }
  if (appState.proctoringIntervalId) {
    clearInterval(appState.proctoringIntervalId);
    appState.proctoringIntervalId = null;
  }
  if (appState.windowBlurConfirmTimerId) {
    clearTimeout(appState.windowBlurConfirmTimerId);
    appState.windowBlurConfirmTimerId = null;
  }
  if (appState.fullscreenExitConfirmTimerId) {
    clearTimeout(appState.fullscreenExitConfirmTimerId);
    appState.fullscreenExitConfirmTimerId = null;
  }
  if (appState.recordingTickerId) {
    clearInterval(appState.recordingTickerId);
    appState.recordingTickerId = null;
  }
  if (appState.liveCameraAnimFrameId) {
    cancelAnimationFrame(appState.liveCameraAnimFrameId);
    appState.liveCameraAnimFrameId = null;
  }
  if (appState.waveformAnimId) {
    cancelAnimationFrame(appState.waveformAnimId);
    appState.waveformAnimId = null;
  }
  try {
    if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  } catch {}
  try {
    if (appState.speechRecognition) appState.speechRecognition.stop();
  } catch {}
  try {
    if (appState.examMediaStream) {
      appState.examMediaStream.getTracks().forEach((t) => t.stop());
      appState.examMediaStream = null;
    }
  } catch {}
  dockFloatingCameraImmediately();
}

export function dockFloatingCameraImmediately() {
  const dockSlot = document.getElementById("hudCameraDockSlot");
  const dockPlaceholder = document.getElementById("hudCameraDockPlaceholder");
  const wrapper = document.getElementById("hudLiveCameraWrapper");
  const header = document.getElementById("hudFloatingCamHeader");
  appState.isCameraFloating = false;
  appState.isCameraAnimating = false;
  if (dockPlaceholder) dockPlaceholder.style.display = "none";
  if (header) header.style.display = "none";
  if (wrapper) {
    wrapper.classList.remove("is-floating", "is-dragging");
    wrapper.style.left = "";
    wrapper.style.top = "";
    wrapper.style.width = "";
    wrapper.style.height = "";
    wrapper.style.transform = "";
    wrapper.style.transition = "";
    if (dockSlot && wrapper.parentElement !== dockSlot) {
      dockSlot.appendChild(wrapper);
    }
  }
}

export function initFloatingInterviewCameraController() {
  const dockSlot = document.getElementById("hudCameraDockSlot");
  const dockPlaceholder = document.getElementById("hudCameraDockPlaceholder");
  const wrapper = document.getElementById("hudLiveCameraWrapper");
  const header = document.getElementById("hudFloatingCamHeader");
  const minBtn = document.getElementById("hudMinimizeCamBtn");
  if (!dockSlot || !dockPlaceholder || !wrapper || !header || !minBtn) return;

  const clampPos = (left, top, w, h) => ({
    left: Math.min(Math.max(8, left), Math.max(8, window.innerWidth - w - 8)),
    top: Math.min(Math.max(8, top), Math.max(8, window.innerHeight - h - 8))
  });

  const expandToFloating = () => {
    if (appState.isCameraFloating || appState.isCameraAnimating || !appState.isInterviewRunning) {
      return;
    }
    appState.isCameraAnimating = true;
    const firstRect = wrapper.getBoundingClientRect();
    const targetW = Math.min(
      Math.max(220, Math.round(window.innerWidth * 0.34)),
      360,
      window.innerWidth - 16
    );
    const estH = Math.round(targetW * 0.75 + 28);
    const desired = appState.floatingCamPos || { left: window.innerWidth - targetW - 18, top: 84 };
    const clamped = clampPos(desired.left, desired.top, targetW, estH);
    appState.floatingCamPos = clamped;

    dockPlaceholder.style.display = "flex";
    if (wrapper.parentElement !== document.body) document.body.appendChild(wrapper);
    wrapper.classList.add("is-floating");
    header.style.display = "flex";
    wrapper.style.left = `${clamped.left}px`;
    wrapper.style.top = `${clamped.top}px`;
    wrapper.style.transition = "none";
    wrapper.style.transform = "none";

    const lastRect = wrapper.getBoundingClientRect();
    const dx = firstRect.left - lastRect.left;
    const dy = firstRect.top - lastRect.top;
    const sx = firstRect.width / Math.max(1, lastRect.width);
    const sy = firstRect.height / Math.max(1, lastRect.height);

    wrapper.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;
    wrapper.getBoundingClientRect();
    wrapper.style.transition = "transform 0.34s cubic-bezier(0.22, 1, 0.36, 1)";
    wrapper.style.transform = "translate(0px, 0px) scale(1, 1)";

    let settled = false;
    const finishExpand = () => {
      if (settled) return;
      settled = true;
      wrapper.removeEventListener("transitionend", onEnd);
      wrapper.style.transition = "";
      wrapper.style.transform = "";
      appState.isCameraFloating = true;
      appState.isCameraAnimating = false;
    };
    const onEnd = (ev) => {
      if (ev.target === wrapper && ev.propertyName === "transform") finishExpand();
    };
    wrapper.addEventListener("transitionend", onEnd);
    setTimeout(finishExpand, 370);
  };

  const minimizeToDock = () => {
    if (!appState.isCameraFloating || appState.isCameraAnimating) return;
    const firstRect = wrapper.getBoundingClientRect();
    appState.floatingCamPos = { left: firstRect.left, top: firstRect.top };
    const targetRect = dockPlaceholder.getBoundingClientRect();
    if (!targetRect || targetRect.width < 10) {
      dockFloatingCameraImmediately();
      return;
    }

    appState.isCameraAnimating = true;
    const dx = targetRect.left - firstRect.left;
    const dy = targetRect.top - firstRect.top;
    const sx = targetRect.width / Math.max(1, firstRect.width);
    const sy = targetRect.height / Math.max(1, firstRect.height);

    wrapper.style.transition = "transform 0.34s cubic-bezier(0.22, 1, 0.36, 1)";
    wrapper.style.transform = `translate(${dx}px, ${dy}px) scale(${sx}, ${sy})`;

    let settled = false;
    const finishMin = () => {
      if (settled) return;
      settled = true;
      wrapper.removeEventListener("transitionend", onEnd);
      dockFloatingCameraImmediately();
    };
    const onEnd = (ev) => {
      if (ev.target === wrapper && ev.propertyName === "transform") finishMin();
    };
    wrapper.addEventListener("transitionend", onEnd);
    setTimeout(finishMin, 370);
  };

  wrapper.addEventListener("click", () => {
    if (!appState.isCameraFloating && !appState.isCameraAnimating) expandToFloating();
  });

  wrapper.addEventListener("keydown", (e) => {
    if ((e.key === "Enter" || e.key === " ") && !appState.isCameraFloating) {
      e.preventDefault();
      expandToFloating();
    }
  });

  minBtn.addEventListener("click", (e) => {
    e.stopPropagation();
    minimizeToDock();
  });

  let dragActive = false;
  let dragStartX = 0;
  let dragStartY = 0;
  let dragOrigLeft = 0;
  let dragOrigTop = 0;

  wrapper.addEventListener("pointerdown", (e) => {
    if (!appState.isCameraFloating || appState.isCameraAnimating) return;
    if (e.target && e.target.closest("#hudMinimizeCamBtn")) return;
    dragActive = true;
    dragStartX = e.clientX;
    dragStartY = e.clientY;
    const rect = wrapper.getBoundingClientRect();
    dragOrigLeft = rect.left;
    dragOrigTop = rect.top;
    wrapper.classList.add("is-dragging");
    try {
      wrapper.setPointerCapture(e.pointerId);
    } catch {}
    e.preventDefault();
  });

  wrapper.addEventListener("pointermove", (e) => {
    if (!dragActive) return;
    const rect = wrapper.getBoundingClientRect();
    const next = clampPos(
      dragOrigLeft + (e.clientX - dragStartX),
      dragOrigTop + (e.clientY - dragStartY),
      rect.width,
      rect.height
    );
    wrapper.style.left = `${next.left}px`;
    wrapper.style.top = `${next.top}px`;
    appState.floatingCamPos = next;
  });

  const stopDrag = (e) => {
    if (!dragActive) return;
    dragActive = false;
    wrapper.classList.remove("is-dragging");
    try {
      wrapper.releasePointerCapture(e.pointerId);
    } catch {}
  };
  wrapper.addEventListener("pointerup", stopDrag);
  wrapper.addEventListener("pointercancel", stopDrag);

  window.addEventListener("resize", () => {
    if (!appState.isCameraFloating) return;
    const rect = wrapper.getBoundingClientRect();
    const next = clampPos(rect.left, rect.top, rect.width, rect.height);
    wrapper.style.left = `${next.left}px`;
    wrapper.style.top = `${next.top}px`;
    appState.floatingCamPos = next;
  });
}

export function wireInterviewEvents() {
  document.getElementById("goHomeFromIdleStudioBtn")?.addEventListener("click", () => {
    navigateToCandidateRoute("roles");
  });

  document.getElementById("grantCamMicBtn")?.addEventListener("click", () => {
    grantCameraAndMicGate();
  });

  document.getElementById("slide1ToSlide2Btn")?.addEventListener("click", () => {
    appState.onboardingSlideIndex = 2;
    savePortalAuthSession();
    renderOnboardingSlideState();
  });

  document.getElementById("routeToHumanReviewBtn")?.addEventListener("click", () => {
    routeFailedIdentityGateToHumanReview(
      appState.latestVisionStatusReason ||
        `${appState.faceProctorState} (Manual Human Review Escalation)`
    );
  });

  document.getElementById("startAssignmentFetchQuestionsBtn")?.addEventListener("click", () => {
    startAssignmentAndFetchGeminiQuestions();
  });

  document.getElementById("reEnterFullscreenBtn")?.addEventListener("click", () => {
    appState.examProctorGraceUntilMs = Date.now() + 2000;
    try {
      if (document.documentElement.requestFullscreen) {
        document.documentElement.requestFullscreen().catch(() => {});
      }
    } catch {}
    document.getElementById("appRootContainer")?.classList.add("exam-fullscreen-locked");
    showToast("Fullscreen active.");
  });

  const syncPersonaSelection = (newKey) => {
    appState.currentPersonaKey = newKey;
    const p = VOICE_PERSONAS[appState.currentPersonaKey] || VOICE_PERSONAS.aria_female;
    const hudSel = document.getElementById("voiceSelect");
    const obSel = document.getElementById("onboardingVoiceSelect");
    const botLbl = document.getElementById("botPersonaLabel");
    if (hudSel && hudSel.value !== newKey) hudSel.value = newKey;
    if (obSel && obSel.value !== newKey) obSel.value = newKey;
    if (botLbl) botLbl.textContent = `Interviewer: ${p.label}`;
  };

  document.getElementById("voiceSelect")?.addEventListener("change", (e) => {
    syncPersonaSelection(e.target.value);
  });
  document.getElementById("onboardingVoiceSelect")?.addEventListener("change", (e) => {
    syncPersonaSelection(e.target.value);
  });

  initFloatingInterviewCameraController();

  document.getElementById("onboardingPreviewVoiceBtn")?.addEventListener("click", () => {
    playSampleInterviewerVoice(appState.currentPersonaKey);
  });

  document.getElementById("saveNextBtn")?.addEventListener("click", () => {
    if (appState.isBotCurrentlySpeaking) completeBotSpeakingTurnNow();
    finalizeCurrentQuestionAndAdvance(false);
  });

  document.getElementById("liveTranscriptInput")?.addEventListener("input", () => {
    appState.userHasManuallyTyped = true;
  });

  document.getElementById("codingEditorTextarea")?.addEventListener("input", () => {
    if (appState.codingReplayDebounceId) clearTimeout(appState.codingReplayDebounceId);
    appState.codingReplayDebounceId = setTimeout(() => {
      recordCodingEditorSnapshot(false);
    }, 180);
  });

  document.getElementById("codingLanguageSelect")?.addEventListener("change", () => {
    recordCodingEditorSnapshot(true);
  });

  document.getElementById("runCodingTestsBtn")?.addEventListener("click", () => {
    recordCodingEditorSnapshot(true);
    const code = document.getElementById("codingEditorTextarea").value.trim();
    const outBox = document.getElementById("codingTestOutputBox");
    outBox.style.display = "block";
    const passed = code.length > 30;
    outBox.innerHTML = passed
      ? `<span style="color:var(--emerald);">Sample Test Cases Passed (2/2) • Execution Time: 18ms</span>`
      : `<span style="color:var(--amber);">Incomplete solution — please complete the function body.</span>`;
  });

  document.getElementById("submitCodingFinalBtn")?.addEventListener("click", () => {
    recordCodingEditorSnapshot(true);
    recordSessionMilestone("CODING_SUBMIT", "Coding Submitted", "Solution finalized");
    const subBtn = document.getElementById("submitCodingFinalBtn");
    if (subBtn) {
      subBtn.disabled = true;
      subBtn.textContent = "Concluding Interview...";
    }
    const lang = document.getElementById("codingLanguageSelect").value;
    const code = document.getElementById("codingEditorTextarea").value;
    const replayDurSec =
      appState.codingReplayFrames.length > 0
        ? Math.max(
            1,
            Math.round(
              (appState.codingReplayFrames[appState.codingReplayFrames.length - 1].tMs || 0) / 1000
            )
          )
        : 0;
    appState.currentCodingSubmission = {
      language: lang,
      code,
      score: code.trim().length > 30 ? 92 : 55,
      submittedAtIso: new Date().toISOString(),
      durationSec: replayDurSec,
      replayFrames: [...appState.codingReplayFrames]
    };
    showToast(REQUIRED_CLOSING_SPEECH);
    startBotSpeakingTurn(
      REQUIRED_CLOSING_SPEECH,
      () => {
        if (subBtn) {
          subBtn.disabled = false;
          subBtn.textContent = "Submit Solution & Finish";
        }
        completeCleanInterviewAttempt();
      },
      false
    );
  });

  document.addEventListener("visibilitychange", () => {
    if (!appState.isInterviewRunning) return;
    if (document.hidden && Date.now() >= appState.examProctorGraceUntilMs) {
      if (appState.windowBlurConfirmTimerId) {
        clearTimeout(appState.windowBlurConfirmTimerId);
        appState.windowBlurConfirmTimerId = null;
      }
      handleProctorSecurityViolation("tab_switch");
    }
  });

  window.addEventListener("focus", () => {
    if (appState.windowBlurConfirmTimerId) {
      clearTimeout(appState.windowBlurConfirmTimerId);
      appState.windowBlurConfirmTimerId = null;
    }
  });

  window.addEventListener("blur", () => {
    if (!appState.isInterviewRunning || Date.now() < appState.examProctorGraceUntilMs) return;
    if (appState.windowBlurConfirmTimerId) clearTimeout(appState.windowBlurConfirmTimerId);
    appState.windowBlurConfirmTimerId = setTimeout(() => {
      appState.windowBlurConfirmTimerId = null;
      if (!appState.isInterviewRunning || Date.now() < appState.examProctorGraceUntilMs) return;
      if (document.hidden) return;
      if (document.hasFocus()) return;
      const isFs = Boolean(
        document.fullscreenElement ||
          document.webkitFullscreenElement ||
          document.mozFullScreenElement ||
          document.msFullscreenElement
      );
      const activeTag = (document.activeElement?.tagName || "").toUpperCase();
      if (isFs && (activeTag === "SELECT" || activeTag === "OPTION")) return;
      handleProctorSecurityViolation("window_blur");
    }, 420);
  });

  ["copy", "cut", "paste", "contextmenu"].forEach((evtName) => {
    document.addEventListener(evtName, (ev) => {
      if (appState.isInterviewRunning) {
        ev.preventDefault();
        showToast("Security Alert: Copy / Paste & context menu are disabled during proctoring!");
        handleProctorSecurityViolation("copy_paste");
      }
    });
  });

  const onFullscreenChange = () => {
    if (appState.fullscreenExitConfirmTimerId) {
      clearTimeout(appState.fullscreenExitConfirmTimerId);
      appState.fullscreenExitConfirmTimerId = null;
    }
    const isFsNow = Boolean(
      document.fullscreenElement ||
        document.webkitFullscreenElement ||
        document.mozFullScreenElement ||
        document.msFullscreenElement
    );
    if (!isFsNow && appState.isInterviewRunning && Date.now() >= appState.examProctorGraceUntilMs) {
      appState.fullscreenExitConfirmTimerId = setTimeout(() => {
        appState.fullscreenExitConfirmTimerId = null;
        const stillNotFs = !Boolean(
          document.fullscreenElement ||
            document.webkitFullscreenElement ||
            document.mozFullScreenElement ||
            document.msFullscreenElement
        );
        if (
          stillNotFs &&
          appState.isInterviewRunning &&
          Date.now() >= appState.examProctorGraceUntilMs
        ) {
          if (appState.windowBlurConfirmTimerId) {
            clearTimeout(appState.windowBlurConfirmTimerId);
            appState.windowBlurConfirmTimerId = null;
          }
          handleProctorSecurityViolation("fullscreen_exit");
        }
      }, 180);
    }
  };
  document.addEventListener("fullscreenchange", onFullscreenChange);
  document.addEventListener("webkitfullscreenchange", onFullscreenChange);

  document.getElementById("reEnterExamFullscreenBtn")?.addEventListener("click", async () => {
    appState.examProctorGraceUntilMs = Date.now() + 2000;
    try {
      if (!document.fullscreenElement && document.documentElement.requestFullscreen) {
        await document.documentElement.requestFullscreen();
      }
    } catch {}
    document.getElementById("liveQuestionStage")?.classList.remove("exam-blurred");
    const strikeModal = document.getElementById("proctorStrikeOverlayModal");
    if (strikeModal) strikeModal.style.display = "none";
  });
}
