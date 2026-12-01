/* ==========================================================================
   Authentication Portal: 6-Slide Carousel, Fixed Split Form & Interactive Mascot
   ========================================================================== */

import { callBackendApi, savePortalDatabase } from "./api.js";
import { navigateToAdminRoute, navigateToCandidateRoute } from "./router.js";
import {
  appState,
  getDeviceRememberedAccounts,
  isAutomaticMode,
  removeDeviceRememberedAccount,
  saveDeviceRememberedAccount,
  savePortalAuthSession
} from "./state.js";
import {
  computeNameInitials,
  computePbkdf2Sha256Hash,
  computeSha256TokenDigest,
  escapeHtml,
  showToast
} from "./utils.js";

const CAROUSEL_SLIDES = [
  {
    kicker: "Highlight 1 of 6 • Institute AI",
    title: "Biometric Identity & Fair Proctoring",
    desc: "Instant webcam identity verification keeps every assessment fair without interrupting your focus."
  },
  {
    kicker: "Highlight 2 of 6 • Gemini Live Voice",
    title: "Natural Conversational Interviews",
    desc: "Adaptive voice interviewer listens carefully and asks contextual follow-ups tailored to your answers."
  },
  {
    kicker: "Highlight 3 of 6 • Keystroke Code Replay",
    title: "Built-In Coding & Execution Stage",
    desc: "Write, run sample test cases cleanly, and preserve full coding history for objective technical review."
  },
  {
    kicker: "Highlight 4 of 6 • Smart Scheduler",
    title: "Automated Conflict-Free Interview Slots",
    desc: "Approved candidates receive non-overlapping interview passes and real-time countdown tracking."
  },
  {
    kicker: "Highlight 5 of 6 • Resume Alignment",
    title: "Transparent JD & Competency Matching",
    desc: "Objective analysis maps your projects and technical skills clearly against each role's expectations."
  },
  {
    kicker: "Highlight 6 of 6 • Placement Analytics",
    title: "Complete Video, Audit & Result Reports",
    desc: "Unified transcripts, rubric breakdowns, and instant email notifications delivered seamlessly."
  }
];

let carouselIndex = 0;
let carouselTimerId = null;
let carouselPaused = false;
let currentAuthRole = "candidate";
let botPrivacyMode = false;
let botHovered = false;
let focusedWatchField = null;
let pendingPoseRaf = 0;
let targetPoseState = { lookX: 0, lookY: 0, bodyX: 0, bodyY: 0, headRot: 0 };

function showCarouselSlide(idx) {
  carouselIndex = ((idx % CAROUSEL_SLIDES.length) + CAROUSEL_SLIDES.length) % CAROUSEL_SLIDES.length;
  const track = document.getElementById("authCarouselTrack");
  const counterEl = document.getElementById("authCarouselCounter");
  const titleEl = document.getElementById("authCarouselTitle");
  const descEl = document.getElementById("authCarouselDesc");

  if (track) {
    track.style.transform = `translate3d(-${(carouselIndex * 100) / CAROUSEL_SLIDES.length}%, 0, 0)`;
  }
  const meta = CAROUSEL_SLIDES[carouselIndex];
  if (counterEl) counterEl.textContent = meta.kicker;
  if (titleEl) titleEl.textContent = meta.title;
  if (descEl) descEl.textContent = meta.desc;

  document.querySelectorAll("#authCarouselDots [data-carousel-idx]").forEach((dot) => {
    dot.classList.toggle("active", Number(dot.getAttribute("data-carousel-idx")) === carouselIndex);
  });
}

function startCarouselAutoplay() {
  if (carouselTimerId) clearInterval(carouselTimerId);
  carouselTimerId = setInterval(() => {
    const splitStage = document.getElementById("authSplitStage");
    if (carouselPaused || splitStage?.classList.contains("is-form-open")) return;
    showCarouselSlide(carouselIndex + 1);
  }, 4000);
}

function setMascotEyesState(mode) {
  const eyeL = document.getElementById("authMascotEyeLeft");
  const eyeR = document.getElementById("authMascotEyeRight");
  const closedL = document.getElementById("authMascotClosedLeft");
  const closedR = document.getElementById("authMascotClosedRight");
  const hands = document.getElementById("authMascotHands");
  const mouth = document.getElementById("authMascotMouth");

  if (!hands) return;

  if (mode === "privacy_closed") {
    hands.style.transform = "translate3d(0, -52px, 0)";
    if (eyeL) eyeL.style.display = "none";
    if (eyeR) eyeR.style.display = "none";
    if (closedL) closedL.style.display = "block";
    if (closedR) closedR.style.display = "block";
    if (mouth) mouth.setAttribute("d", "M110 112C115 115 125 115 130 112");
  } else {
    hands.style.transform = "translate3d(0, 0, 0)";
    if (eyeL) eyeL.style.display = "block";
    if (eyeR) eyeR.style.display = "block";
    if (closedL) closedL.style.display = "none";
    if (closedR) closedR.style.display = "none";
    if (mouth) mouth.setAttribute("d", "M108 110C113 116 127 116 132 110");
  }
}

function applyMascotPoseNow(pose) {
  const body = document.getElementById("authMascotBody");
  const head = document.getElementById("authMascotHead");
  const pupilL = document.getElementById("authMascotPupilLeft");
  const pupilR = document.getElementById("authMascotPupilRight");
  const aura = document.getElementById("botAuraRing");

  const { lookX = 0, lookY = 0, bodyX = 0, bodyY = 0, headRot = 0 } = pose || {};
  if (body) body.style.transform = `translate3d(${bodyX.toFixed(2)}px, ${bodyY.toFixed(2)}px, 0) rotate(${(headRot * 0.42).toFixed(2)}deg)`;
  if (head) head.style.transform = `rotate(${headRot.toFixed(2)}deg)`;
  if (pupilL) pupilL.style.transform = `translate3d(${lookX.toFixed(2)}px, ${lookY.toFixed(2)}px, 0)`;
  if (pupilR) pupilR.style.transform = `translate3d(${lookX.toFixed(2)}px, ${lookY.toFixed(2)}px, 0)`;
  if (aura) aura.style.transform = `translate3d(${(bodyX * 0.55).toFixed(2)}px, ${(bodyY * 0.55).toFixed(2)}px, 0) scale(${botHovered ? 1.07 : 1})`;
}

function updateMascotPose(pose) {
  targetPoseState = {
    lookX: pose.lookX ?? 0,
    lookY: pose.lookY ?? 0,
    bodyX: pose.bodyX ?? 0,
    bodyY: pose.bodyY ?? 0,
    headRot: pose.headRot ?? 0
  };
  if (pendingPoseRaf) return;
  pendingPoseRaf = requestAnimationFrame(() => {
    pendingPoseRaf = 0;
    applyMascotPoseNow(targetPoseState);
  });
}

function setBotTrackingTransitionMode(isTrackingCursor) {
  const body = document.getElementById("authMascotBody");
  const head = document.getElementById("authMascotHead");
  const timing = isTrackingCursor
    ? "transform 0.08s linear"
    : "transform 0.34s cubic-bezier(0.22, 1, 0.36, 1)";
  if (body) body.style.transition = timing;
  if (head) head.style.transition = timing;
}

function centerMascotCalmly() {
  setBotTrackingTransitionMode(false);
  updateMascotPose({ lookX: 0, lookY: 0, bodyX: 0, bodyY: 0, headRot: 0 });
}

function startPasswordPrivacyAnimation() {
  botPrivacyMode = true;
  setMascotEyesState("privacy_closed");
  centerMascotCalmly();
}

function stopPasswordPrivacyAnimation() {
  botPrivacyMode = false;
  setMascotEyesState("open");
  if (!focusedWatchField && !botHovered) {
    centerMascotCalmly();
  }
}

export function setAuthRoleSlide(role) {
  const autoMode = isAutomaticMode();
  currentAuthRole = !autoMode && role === "admin" ? "admin" : "candidate";
  const isAdmin = currentAuthRole === "admin";
  const switcher = document.getElementById("authRoleSwitcher");
  const slideTrack = document.getElementById("authSlideTrack");
  const candBtn = document.getElementById("switchCandidateAuthBtn");
  const admBtn = document.getElementById("switchAdminAuthBtn");
  const candPanel = document.getElementById("candidateAuthPanel");
  const admPanel = document.getElementById("adminAuthPanel");
  const botPlayground = document.getElementById("authBotPlayground");
  const botCaptionTitle = document.getElementById("botCaptionTitle");

  if (switcher) {
    switcher.style.display = autoMode ? "none" : "";
    switcher.classList.toggle("is-admin", isAdmin);
  }
  if (slideTrack) slideTrack.classList.toggle("is-admin", isAdmin);
  if (candBtn) candBtn.classList.toggle("active", !isAdmin);
  if (admBtn) admBtn.classList.toggle("active", isAdmin);
  if (candPanel) candPanel.setAttribute("aria-hidden", String(isAdmin));
  if (admPanel) admPanel.setAttribute("aria-hidden", String(!isAdmin));
  if (botPlayground) botPlayground.classList.toggle("is-admin-bot", isAdmin);
  if (botCaptionTitle) {
    botCaptionTitle.textContent = isAdmin ? "Sentinel Console Bot" : "Candidate Companion";
  }

  focusedWatchField = null;
  stopPasswordPrivacyAnimation();
}

export function openAuthFormMode(role = "candidate") {
  const splitStage = document.getElementById("authSplitStage");
  if (splitStage) splitStage.classList.add("is-form-open");
  setAuthRoleSlide(role);
}

export function closeAuthFormMode() {
  const splitStage = document.getElementById("authSplitStage");
  if (splitStage) splitStage.classList.remove("is-form-open");
  focusedWatchField = null;
  stopPasswordPrivacyAnimation();
}

export function renderAuthPortalView() {
  const savedLandingBox = document.getElementById("savedAccountsLandingBox");
  const newLoginChooser = document.getElementById("newLoginRoleChooser");
  const savedList = document.getElementById("savedDeviceAccountsList");
  const backSavedBtn = document.getElementById("backToSavedAccountsBtn");
  const chooseAdmBtn = document.getElementById("chooseAdminLandingBtn");
  const roleSwitcher = document.getElementById("authRoleSwitcher");
  const autoMode = isAutomaticMode();

  if (chooseAdmBtn) chooseAdmBtn.style.display = autoMode ? "none" : "";
  if (roleSwitcher) roleSwitcher.style.display = autoMode ? "none" : "";

  const candRememberBox = document.getElementById("candRememberMeCheckbox");
  const adminRememberBox = document.getElementById("adminRememberMeCheckbox");
  const rememberPref = appState.rememberMeOnDevice !== false;
  if (candRememberBox) candRememberBox.checked = rememberPref;
  if (adminRememberBox) adminRememberBox.checked = rememberPref;

  const adminEmail = (appState.portalState?.admin?.email || "").trim().toLowerCase();
  const remembered = getDeviceRememberedAccounts();
  const validAccounts = remembered.filter((acc) => {
    const emailKey = (acc.email || "").trim().toLowerCase();
    if (!emailKey) return false;
    if (acc.role === "ADMIN") {
      if (autoMode) return false;
      return Boolean(adminEmail && emailKey === adminEmail);
    }
    return Boolean(appState.portalState?.candidates && appState.portalState.candidates[emailKey]);
  });

  if (validAccounts.length === 0) {
    if (savedLandingBox) savedLandingBox.style.display = "none";
    if (newLoginChooser) newLoginChooser.style.display = "flex";
    if (backSavedBtn) backSavedBtn.style.display = "none";
    if (savedList) savedList.innerHTML = "";
    return;
  }

  if (savedLandingBox) savedLandingBox.style.display = "flex";
  if (newLoginChooser) newLoginChooser.style.display = "none";
  if (backSavedBtn) backSavedBtn.style.display = "inline-flex";

  if (savedList) {
    savedList.innerHTML = validAccounts
      .map((acc) => {
        const isAdmin = acc.role === "ADMIN";
        const emailKey = (acc.email || "").trim().toLowerCase();
        const liveCand = !isAdmin ? appState.portalState?.candidates?.[emailKey] : null;
        const displayName = liveCand?.fullName || acc.fullName || (isAdmin ? "Administrator" : emailKey);
        const avatarColor = isAdmin ? "#059669" : liveCand?.avatarColor || acc.avatarColor || "#4f46e5";
        const initials = liveCand?.initials || acc.initials || (isAdmin ? "AD" : "C");
        const photoUrl = liveCand?.photoDataUrl || acc.photoDataUrl || "";
        const avatarInner = photoUrl
          ? `<img src="${escapeHtml(photoUrl)}" alt="${escapeHtml(displayName)}" />`
          : escapeHtml(initials);

        return `
        <div class="prev-account-item" data-device-acc-email="${escapeHtml(emailKey)}" data-device-acc-role="${isAdmin ? "ADMIN" : "CANDIDATE"}">
          <div class="prev-acc-meta">
            <div class="chooser-avatar" style="background:${escapeHtml(avatarColor)}">
              ${avatarInner}
            </div>
            <div style="min-width:0">
              <div class="prev-acc-name">${escapeHtml(displayName)}</div>
              <div class="prev-acc-email">${escapeHtml(emailKey)}</div>
            </div>
          </div>
          <div class="prev-acc-actions">
            <span class="chip ${isAdmin ? "emerald" : "accent"}">${isAdmin ? "Admin" : "Candidate"}</span>
            <button type="button" class="prev-acc-remove-btn" data-remove-remembered-email="${escapeHtml(emailKey)}" data-remove-remembered-role="${isAdmin ? "ADMIN" : "CANDIDATE"}" title="Forget on this site">&times;</button>
          </div>
        </div>
      `;
      })
      .join("");

    savedList.querySelectorAll("[data-device-acc-email]").forEach((row) => {
      row.addEventListener("click", (e) => {
        if (e.target.closest("[data-remove-remembered-email]")) return;
        const email = row.getAttribute("data-device-acc-email");
        const role = row.getAttribute("data-device-acc-role");
        if (role === "ADMIN") {
          finishAdminSessionLogin(email, true);
        } else {
          finishCandidateSessionLogin(email);
        }
      });
    });

    savedList.querySelectorAll("[data-remove-remembered-email]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const email = btn.getAttribute("data-remove-remembered-email");
        const role = btn.getAttribute("data-remove-remembered-role");
        removeDeviceRememberedAccount(email, role);
        renderAuthPortalView();
        showToast("Removed saved account from this device.");
      });
    });
  }
}

async function finishAdminSessionLogin(rawEmail, fromSavedDevice = false) {
  const cleanEmail = String(rawEmail || appState.portalState?.admin?.email || "").trim().toLowerCase();
  const rememberBox = document.getElementById("adminRememberMeCheckbox");
  const shouldRemember = fromSavedDevice
    ? true
    : rememberBox
      ? rememberBox.checked
      : appState.rememberMeOnDevice !== false;
  appState.rememberMeOnDevice = shouldRemember;

  if (shouldRemember && cleanEmail) {
    saveDeviceRememberedAccount({
      role: "ADMIN",
      email: cleanEmail,
      fullName: "Administrator",
      avatarColor: "#059669",
      initials: "AD"
    });
  } else if (cleanEmail) {
    removeDeviceRememberedAccount(cleanEmail, "ADMIN");
  }

  appState.activePortalRole = "ADMIN";
  appState.isNotifPopoverOpen = false;
  appState.routeHistoryStack = [];
  savePortalAuthSession();
  showToast("Signed in as Administrator.");
  navigateToAdminRoute("dashboard", false);
}

let verificationPollTimerId = null;
let pendingVerificationEmail = "";
let pendingVerificationName = "";

function stopVerificationStatusPolling() {
  if (verificationPollTimerId) {
    clearInterval(verificationPollTimerId);
    verificationPollTimerId = null;
  }
}

function setCandidatePanelVerificationView(active) {
  const waitPane = document.getElementById("candVerifyEmailWaitPane");
  const candPanel = document.getElementById("candidateAuthPanel");
  if (!candPanel || !waitPane) return;
  const hideSelectors = [
    ".lc-logo-header",
    "#candSubmodeRow",
    ".cand-forms-stage",
    ".auth-remember-row",
    ".auth-divider",
    "#continueWithGoogleMainBtn",
    "#googleOfficialBtnSlot"
  ];
  hideSelectors.forEach((sel) => {
    const el = candPanel.querySelector(sel);
    if (!el) return;
    if (sel === "#googleOfficialBtnSlot") {
      if (active) el.style.display = "none";
      else renderGoogleButtonInActiveTheme();
    } else if (sel === "#continueWithGoogleMainBtn") {
      if (active) el.style.display = "none";
      else if (!gisInitialized) el.style.display = "inline-flex";
    } else {
      el.style.display = active ? "none" : "";
    }
  });
  waitPane.style.display = active ? "flex" : "none";
}

async function checkEmailVerificationAndEnter(email, showPendingToast = false) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  if (!cleanEmail) return false;
  try {
    const res = await callBackendApi(`/api/auth/verification-status?email=${encodeURIComponent(cleanEmail)}&_t=${Date.now()}`, {
      cache: "no-store"
    });
    if (res && res.emailVerified) {
      stopVerificationStatusPolling();
      const freshState = await callBackendApi(`/api/state?_t=${Date.now()}`, { cache: "no-store" });
      if (freshState?.state?.candidates) {
        appState.portalState = freshState.state;
      }
      if (appState.portalState?.candidates?.[cleanEmail]) {
        appState.portalState.candidates[cleanEmail].emailVerified = true;
      }
      setCandidatePanelVerificationView(false);
      await finishCandidateSessionLogin(cleanEmail);
      return true;
    }
  } catch {}
  if (showPendingToast) {
    showToast("Email not verified yet. Open the verification email in your inbox and click Verify Email.");
  }
  return false;
}

async function sendAndShowEmailVerificationGate(email, fullName) {
  const cleanEmail = String(email || "").trim().toLowerCase();
  const cleanName = String(fullName || "").trim() || cleanEmail.split("@")[0];
  pendingVerificationEmail = cleanEmail;
  pendingVerificationName = cleanName;

  openAuthFormMode("candidate");
  setCandidatePanelVerificationView(true);

  const emailEl = document.getElementById("candVerifyTargetEmailDisplay");
  const hintEl = document.getElementById("candVerifyDeliveryHint");
  const outboxWrap = document.getElementById("candVerifyOutboxPreviewWrap");
  const outboxLink = document.getElementById("candVerifyOutboxDirectLink");
  if (emailEl) emailEl.textContent = cleanEmail;
  if (hintEl) hintEl.textContent = "Sending verification email to your inbox...";
  if (outboxWrap) outboxWrap.style.display = "none";

  try {
    const res = await callBackendApi("/api/auth/send-verification", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        candidateEmail: cleanEmail,
        candidateName: cleanName,
        portalBaseUrl: window.location.origin
      })
    });
    if (res && res.alreadyVerified) {
      await checkEmailVerificationAndEnter(cleanEmail, false);
      return;
    }
    if (res && res.delivered) {
      if (hintEl) {
        hintEl.innerHTML = `Verification mail sent via <strong>${escapeHtml(res.provider || "email")}</strong>. Check Inbox or Spam/Promotions and click <strong>Verify Email</strong> — this page activates automatically once confirmed.`;
      }
    } else if (res && res.verificationUrl) {
      if (hintEl) {
        hintEl.innerHTML = "Live SMTP/Brevo credentials are not set in <code>.env</code>. Use the local verification button below to preview the verification screen.";
      }
      if (outboxWrap && outboxLink) {
        outboxLink.href = res.verificationUrl;
        outboxWrap.style.display = "block";
      }
    } else if (hintEl) {
      hintEl.textContent = res?.error || "Could not dispatch verification email cleanly. Click Resend to retry.";
    }
  } catch {
    if (hintEl) hintEl.textContent = "Network error sending verification email. Click Resend Verification Mail.";
  }

  stopVerificationStatusPolling();
  verificationPollTimerId = setInterval(() => {
    if (!pendingVerificationEmail || appState.activePortalRole === "CANDIDATE") {
      stopVerificationStatusPolling();
      return;
    }
    checkEmailVerificationAndEnter(pendingVerificationEmail, false);
  }, 2500);
}

export async function handleVerifiedEmailRedirectLogin(rawEmail) {
  const cleanEmail = String(rawEmail || "").trim().toLowerCase();
  if (!cleanEmail) return false;
  return await checkEmailVerificationAndEnter(cleanEmail, false);
}

async function finishCandidateSessionLogin(rawEmail) {
  stopVerificationStatusPolling();
  pendingVerificationEmail = "";
  pendingVerificationName = "";
  const cleanEmail = String(rawEmail || "").trim().toLowerCase();
  const cand = appState.portalState?.candidates?.[cleanEmail];
  if (!cand) return;

  const rememberCheckbox = document.getElementById("candRememberMeCheckbox");
  const shouldRemember = rememberCheckbox ? rememberCheckbox.checked : appState.rememberMeOnDevice !== false;
  appState.rememberMeOnDevice = shouldRemember;

  if (shouldRemember) {
    saveDeviceRememberedAccount({ ...cand, role: "CANDIDATE" });
  } else {
    removeDeviceRememberedAccount(cleanEmail, "CANDIDATE");
  }

  cand.lastLoginIso = new Date().toISOString();
  await savePortalDatabase();
  appState.activePortalRole = "CANDIDATE";
  appState.currentCandidateEmail = cleanEmail;
  appState.currentCandidateSessionHash = cand.oauthTokenHash;
  appState.lastCandidateNotifSig = "";
  appState.isNotifPopoverOpen = false;
  appState.routeHistoryStack = [];
  savePortalAuthSession();
  showToast(`Signed in as ${cand.fullName}`);
  navigateToCandidateRoute("roles", false);
}

export async function completeCandidatePasswordLogin(nameOrEmail, password) {
  const cleanQuery = (nameOrEmail || "").trim().toLowerCase();
  if (!cleanQuery || !password) {
    showToast("Please enter both your full name and password.");
    return;
  }
  if (!appState.portalState.candidates) appState.portalState.candidates = {};

  const candidatesMap = appState.portalState.candidates;
  let matches = [];
  if (candidatesMap[cleanQuery]) {
    matches = [candidatesMap[cleanQuery]];
  } else {
    matches = Object.values(candidatesMap).filter(
      (c) => (c?.fullName || "").trim().toLowerCase() === cleanQuery
    );
  }

  if (matches.length === 0) {
    showToast("No account found with that name. Please Sign Up first or Continue with Google.");
    return;
  }

  let googleOnlyMatch = false;
  for (const cand of matches) {
    const emailKey = (cand.email || "").trim().toLowerCase();
    const authDigest = await computeSha256TokenDigest(`auth_cand_${emailKey}_${password}`);
    const googleDigest = await computeSha256TokenDigest(
      `auth_cand_${emailKey}_google_oauth_${emailKey}`
    );

    if (!cand.oauthTokenHash || cand.oauthTokenHash === authDigest) {
      if (cand.emailVerified === false) {
        showToast("Please verify your email address before signing in.");
        await sendAndShowEmailVerificationGate(emailKey, cand.fullName || emailKey);
        return;
      }
      await finishCandidateSessionLogin(emailKey);
      return;
    }
    if (cand.oauthTokenHash === googleDigest) {
      googleOnlyMatch = true;
    }
  }

  if (googleOnlyMatch) {
    showToast("This account uses Google Sign-In. Click Continue with Google below.");
  } else {
    showToast("Incorrect full name or password.");
  }
}

export async function completeCandidatePasswordSignup(fullName, email, password) {
  const cleanName = (fullName || "").trim();
  const cleanEmail = (email || "").trim().toLowerCase();
  if (!cleanName || !cleanEmail || !password || password.length < 6) {
    showToast("Enter your full name, a valid email, and a password (min 6 characters).");
    return;
  }
  if (!appState.portalState.candidates) appState.portalState.candidates = {};

  if (appState.portalState.candidates[cleanEmail]) {
    const existingName = appState.portalState.candidates[cleanEmail].fullName || "";
    showToast("An account with this email already exists. Please Sign In.");
    switchCandidateAuthMode("login", existingName);
    return;
  }

  const authDigest = await computeSha256TokenDigest(`auth_cand_${cleanEmail}_${password}`);
  const initials = computeNameInitials(cleanName, cleanEmail);
  appState.portalState.candidates[cleanEmail] = {
    fullName: cleanName,
    email: cleanEmail,
    avatarColor: "#4f46e5",
    initials,
    photoDataUrl: "",
    mobile: "",
    cityState: "",
    address: "",
    tenthSchool: "",
    tenthBoard: "",
    tenthGrade: "",
    tenthYear: "",
    twelfthSchool: "",
    twelfthBoard: "",
    twelfthGrade: "",
    twelfthYear: "",
    college: "",
    branch: "",
    cgpa: "",
    gradYear: "",
    skills: "",
    portfolioUrl: "",
    resumeProjects: "",
    oauthTokenHash: authDigest,
    emailVerified: false,
    lastLoginIso: new Date().toISOString()
  };

  await savePortalDatabase();
  const pwInp = document.getElementById("candSignupPasswordInput");
  if (pwInp) pwInp.value = "";
  showToast(`Verification email sent to ${cleanEmail}. Verify your inbox to activate.`);
  await sendAndShowEmailVerificationGate(cleanEmail, cleanName);
}

export async function completeCandidateGoogleSignIn(email, customName = null, password = "") {
  const cleanEmail = (email || "").trim().toLowerCase();
  if (!cleanEmail) return;
  const inputSecret = password ? password : `google_oauth_${cleanEmail}`;
  const authDigest = await computeSha256TokenDigest(`auth_cand_${cleanEmail}_${inputSecret}`);

  if (!appState.portalState.candidates) appState.portalState.candidates = {};

  let isNewGoogleAccount = false;
  let effectiveName = "";
  if (!appState.portalState.candidates[cleanEmail]) {
    isNewGoogleAccount = true;
    const name = (customName || "").trim() || cleanEmail.split("@")[0];
    effectiveName = name;
    const initials = computeNameInitials(name, cleanEmail);
    appState.portalState.candidates[cleanEmail] = {
      fullName: name,
      email: cleanEmail,
      avatarColor: "#2563eb",
      initials,
      photoDataUrl: "",
      mobile: "",
      cityState: "",
      address: "",
      tenthSchool: "",
      tenthBoard: "",
      tenthGrade: "",
      tenthYear: "",
      twelfthSchool: "",
      twelfthBoard: "",
      twelfthGrade: "",
      twelfthYear: "",
      college: "",
      branch: "",
      cgpa: "",
      gradYear: "",
      skills: "",
      portfolioUrl: "",
      resumeProjects: "",
      oauthTokenHash: authDigest,
      emailVerified: false,
      lastLoginIso: new Date().toISOString()
    };
  } else {
    const existing = appState.portalState.candidates[cleanEmail];
    if (customName && customName.trim()) {
      existing.fullName = customName.trim();
    }
    effectiveName = existing.fullName || cleanEmail.split("@")[0];
    existing.initials = computeNameInitials(existing.fullName, cleanEmail);
  }

  await savePortalDatabase();
  const targetCand = appState.portalState.candidates[cleanEmail];
  if (isNewGoogleAccount || targetCand.emailVerified === false) {
    showToast(`Verify your email (${cleanEmail}) via the link sent to your inbox to prevent unverified access.`);
    await sendAndShowEmailVerificationGate(cleanEmail, effectiveName);
    return;
  }

  await finishCandidateSessionLogin(cleanEmail);
}

function switchCandidateAuthMode(mode, prefillName = "") {
  const submodeRow = document.getElementById("candSubmodeRow");
  const loginBtn = document.getElementById("candModeLoginBtn");
  const signupBtn = document.getElementById("candModeSignupBtn");
  const loginForm = document.getElementById("candLoginForm");
  const signupForm = document.getElementById("candSignupForm");
  const heading = document.getElementById("candAuthHeading");
  const sub = document.getElementById("candAuthSubheading");

  const isSignup = mode === "signup";
  if (submodeRow) submodeRow.classList.toggle("is-signup", isSignup);
  if (loginBtn) {
    loginBtn.classList.toggle("active", !isSignup);
    loginBtn.setAttribute("aria-selected", String(!isSignup));
  }
  if (signupBtn) {
    signupBtn.classList.toggle("active", isSignup);
    signupBtn.setAttribute("aria-selected", String(isSignup));
  }
  if (loginForm) loginForm.style.display = isSignup ? "none" : "flex";
  if (signupForm) signupForm.style.display = isSignup ? "flex" : "none";
  if (heading) heading.textContent = isSignup ? "Create Candidate Account" : "Candidate Sign In";
  if (sub) {
    sub.textContent = isSignup
      ? "Enter your full name, email, and password, or continue with Google."
      : "Sign in with your full name and password, or continue with Google.";
  }
  if (prefillName && !isSignup) {
    const nameInp = document.getElementById("candLoginNameInput");
    if (nameInp) nameInp.value = prefillName;
  }
}

let gisInitialized = false;

function renderGoogleButtonInActiveTheme() {
  const slot = document.getElementById("googleOfficialBtnSlot");
  const fallbackMainBtn = document.getElementById("continueWithGoogleMainBtn");
  if (!slot || !window.google?.accounts?.id || !gisInitialized) return;

  const isDark = document.documentElement.getAttribute("data-theme") === "dark";
  slot.innerHTML = "";
  window.google.accounts.id.renderButton(slot, {
    theme: isDark ? "filled_black" : "outline",
    size: "large",
    shape: "pill",
    width: 300,
    text: "continue_with"
  });
  slot.style.display = "flex";
  if (fallbackMainBtn) fallbackMainBtn.style.display = "none";
}

export function initGoogleIdentityServicesIfConfigured() {
  const clientId = (appState.serverConfig?.googleClientId || "").trim();
  const slot = document.getElementById("googleOfficialBtnSlot");
  if (!clientId || !slot) return;

  const mountGis = () => {
    try {
      if (!window.google?.accounts?.id) return;
      if (!gisInitialized) {
        window.google.accounts.id.initialize({
          client_id: clientId,
          callback: async (resp) => {
            try {
              const parts = String(resp?.credential || "").split(".");
              if (parts.length < 2) return;
              const b64 = parts[1].replace(/-/g, "+").replace(/_/g, "/");
              const payload = JSON.parse(atob(b64));
              if (payload?.email) {
                await completeCandidateGoogleSignIn(payload.email, payload.name || "");
              }
            } catch {}
          }
        });
        gisInitialized = true;
      }
      renderGoogleButtonInActiveTheme();
    } catch {}
  };

  if (window.google?.accounts?.id) {
    mountGis();
    return;
  }
  const existing = document.getElementById("gsiClientScript");
  if (existing) {
    existing.addEventListener("load", mountGis);
    return;
  }
  const s = document.createElement("script");
  s.id = "gsiClientScript";
  s.src = "https://accounts.google.com/gsi/client";
  s.async = true;
  s.defer = true;
  s.onload = mountGis;
  document.head.appendChild(s);
}

function wireInteractiveMascotEvents() {
  const rightPanel = document.getElementById("authRightPanel");
  const mascotSvg = document.getElementById("authMascotSvg");

  // Hovering inside Right Bot Panel: smooth cursor tracking
  rightPanel?.addEventListener("mousemove", (e) => {
    const splitStage = document.getElementById("authSplitStage");
    if (!splitStage?.classList.contains("is-form-open")) return;
    botHovered = true;
    if (botPrivacyMode) return;

    const rect = (mascotSvg || rightPanel).getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const dx = Math.max(-1, Math.min(1, (e.clientX - cx) / (rect.width * 0.65)));
    const dy = Math.max(-1, Math.min(1, (e.clientY - cy) / (rect.height * 0.65)));

    setMascotEyesState("open");
    setBotTrackingTransitionMode(true);
    updateMascotPose({
      lookX: dx * 5.8,
      lookY: dy * 4.2,
      bodyX: dx * 12,
      bodyY: dy * 7,
      headRot: dx * 7.5
    });
  });

  // Leaving Right Bot Panel: calmly return to neutral center unless typing in a Name/Email field
  rightPanel?.addEventListener("mouseleave", () => {
    botHovered = false;
    if (botPrivacyMode) return;
    if (focusedWatchField) {
      const progress = Math.min(1, String(focusedWatchField.value || "").length / 24);
      setBotTrackingTransitionMode(false);
      updateMascotPose({
        lookX: -5.5 + progress * 3,
        lookY: 1,
        bodyX: -16 + progress * 3,
        bodyY: 2,
        headRot: -4 + progress * 1.5
      });
    } else {
      centerMascotCalmly();
    }
  });

  // Only look gently toward details while Name/Email inputs are actively focused or typed
  const watchFieldIds = ["candLoginNameInput", "candSignupNameInput", "candSignupEmailInput", "adminEmailInput"];
  watchFieldIds.forEach((id) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.addEventListener("focus", () => {
      focusedWatchField = inp;
      botPrivacyMode = false;
      setMascotEyesState("open");
      setBotTrackingTransitionMode(false);
      const progress = Math.min(1, String(inp.value || "").length / 24);
      updateMascotPose({
        lookX: -5.5 + progress * 3,
        lookY: 1,
        bodyX: -16 + progress * 3,
        bodyY: 2,
        headRot: -4 + progress * 1.5
      });
    });
    inp.addEventListener("input", () => {
      focusedWatchField = inp;
      botPrivacyMode = false;
      setMascotEyesState("open");
      const progress = Math.min(1, String(inp.value || "").length / 24);
      updateMascotPose({
        lookX: -5.5 + progress * 3,
        lookY: 1,
        bodyX: -16 + progress * 3,
        bodyY: 2,
        headRot: -4 + progress * 1.5
      });
    });
    inp.addEventListener("blur", () => {
      if (focusedWatchField === inp) focusedWatchField = null;
      setTimeout(() => {
        if (!botPrivacyMode && !focusedWatchField && !botHovered) {
          centerMascotCalmly();
        }
      }, 40);
    });
  });

  // Password inputs: keep both eyes completely closed (no peeking)
  const passwordFieldIds = ["candLoginPasswordInput", "candSignupPasswordInput", "adminPasswordInput"];
  passwordFieldIds.forEach((id) => {
    const inp = document.getElementById(id);
    if (!inp) return;
    inp.addEventListener("focus", () => {
      focusedWatchField = null;
      startPasswordPrivacyAnimation();
    });
    inp.addEventListener("input", () => {
      if (!botPrivacyMode) startPasswordPrivacyAnimation();
    });
    inp.addEventListener("blur", () => {
      stopPasswordPrivacyAnimation();
    });
  });
}

export function wireAuthEvents() {
  showCarouselSlide(0);
  startCarouselAutoplay();

  const leftPanel = document.getElementById("authLeftPanel");
  leftPanel?.addEventListener("mouseenter", () => {
    carouselPaused = true;
  });
  leftPanel?.addEventListener("mouseleave", () => {
    carouselPaused = false;
  });

  document.querySelectorAll("#authCarouselDots [data-carousel-idx]").forEach((dot) => {
    dot.addEventListener("click", () => {
      showCarouselSlide(Number(dot.getAttribute("data-carousel-idx") || 0));
      startCarouselAutoplay();
    });
  });

  document.getElementById("openNewLoginSectionBtn")?.addEventListener("click", () => {
    const savedBox = document.getElementById("savedAccountsLandingBox");
    const chooser = document.getElementById("newLoginRoleChooser");
    const backBtn = document.getElementById("backToSavedAccountsBtn");
    if (savedBox) savedBox.style.display = "none";
    if (chooser) chooser.style.display = "flex";
    if (backBtn) backBtn.style.display = "inline-flex";
  });

  document.getElementById("backToSavedAccountsBtn")?.addEventListener("click", () => {
    renderAuthPortalView();
  });

  document.getElementById("chooseCandidateLandingBtn")?.addEventListener("click", () => {
    openAuthFormMode("candidate");
  });

  document.getElementById("chooseAdminLandingBtn")?.addEventListener("click", () => {
    openAuthFormMode("admin");
  });

  document.getElementById("candCheckVerifyNowBtn")?.addEventListener("click", async () => {
    if (pendingVerificationEmail) {
      await checkEmailVerificationAndEnter(pendingVerificationEmail, true);
    }
  });

  document.getElementById("candResendVerifyBtn")?.addEventListener("click", async () => {
    if (pendingVerificationEmail) {
      await sendAndShowEmailVerificationGate(pendingVerificationEmail, pendingVerificationName);
    }
  });

  document.getElementById("candCancelVerifyWaitBtn")?.addEventListener("click", () => {
    stopVerificationStatusPolling();
    setCandidatePanelVerificationView(false);
    switchCandidateAuthMode("login");
  });

  document.getElementById("authBackToShowcaseBtn")?.addEventListener("click", () => {
    stopVerificationStatusPolling();
    setCandidatePanelVerificationView(false);
    closeAuthFormMode();
  });

  document.getElementById("switchCandidateAuthBtn")?.addEventListener("click", () => {
    openAuthFormMode("candidate");
  });

  document.getElementById("switchAdminAuthBtn")?.addEventListener("click", () => {
    openAuthFormMode("admin");
  });

  document.getElementById("candModeLoginBtn")?.addEventListener("click", () => {
    switchCandidateAuthMode("login");
  });

  document.getElementById("candModeSignupBtn")?.addEventListener("click", () => {
    switchCandidateAuthMode("signup");
  });

  document.getElementById("candRememberMeCheckbox")?.addEventListener("change", (e) => {
    appState.rememberMeOnDevice = Boolean(e.target.checked);
  });

  document.getElementById("adminRememberMeCheckbox")?.addEventListener("change", (e) => {
    appState.rememberMeOnDevice = Boolean(e.target.checked);
  });

  window.addEventListener("portal-theme-changed", () => {
    renderGoogleButtonInActiveTheme();
  });

  wireInteractiveMascotEvents();

  document.getElementById("candLoginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const fullNameOrEmail = document.getElementById("candLoginNameInput").value.trim();
    const pass = document.getElementById("candLoginPasswordInput").value;
    await completeCandidatePasswordLogin(fullNameOrEmail, pass);
  });

  document.getElementById("candSignupForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const name = document.getElementById("candSignupNameInput").value.trim();
    const email = document.getElementById("candSignupEmailInput").value.trim();
    const pass = document.getElementById("candSignupPasswordInput").value;
    await completeCandidatePasswordSignup(name, email, pass);
  });

  document.getElementById("continueWithGoogleMainBtn")?.addEventListener("click", () => {
    const clientId = (appState.serverConfig?.googleClientId || "").trim();
    if (!clientId) {
      showToast("Add GOOGLE_CLIENT_ID to .env to enable Google Sign-In, or use Sign In / Sign Up.");
      return;
    }
    if (window.google?.accounts?.id) {
      initGoogleIdentityServicesIfConfigured();
      window.google.accounts.id.prompt();
    } else {
      showToast("Loading Google Sign-In... Ensure this origin is authorized in Google Cloud Console.");
      initGoogleIdentityServicesIfConfigured();
    }
  });

  document.getElementById("adminLoginForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (isAutomaticMode()) {
      showToast("Administrator login is disabled in public automatic deployment mode.");
      return;
    }
    const email = document.getElementById("adminEmailInput").value.trim().toLowerCase();
    const pass = document.getElementById("adminPasswordInput").value;
    const saltHex = appState.portalState?.admin?.saltHex || "";
    const storedHash = appState.portalState?.admin?.passwordHash || "";
    const computed = await computePbkdf2Sha256Hash(pass, saltHex, 10000);
    const prefixedComputed = `pbkdf2_sha256$10000$${saltHex}$${computed}`;

    if (
      email === (appState.portalState?.admin?.email || "").toLowerCase() &&
      (computed === storedHash || prefixedComputed === storedHash)
    ) {
      await finishAdminSessionLogin(email, false);
    } else {
      showToast("Invalid administrator credentials.");
    }
  });
}
