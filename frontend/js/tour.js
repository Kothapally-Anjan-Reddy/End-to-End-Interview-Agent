/* ==========================================================================
   First-Time Candidate Interactive 7-Step Spotlight Guide (`tour.js`)
   ========================================================================== */

import { savePortalDatabase } from "./api.js";
import { navigateToCandidateRoute } from "./router.js";
import { appState, getActiveCandidateObject } from "./state.js";

const TOUR_STEPS = [
  {
    route: "roles",
    targets: [".dashboard-hero-banner", "#candQuestStepper"],
    title: "Home Overview & Placement Journey",
    desc: "Track every stage from Portfolio setup to Applications, Approved Interviews, and Final Scorecards at a glance."
  },
  {
    route: "open-roles",
    targets: ["#openRolesCatalogGrid", "#openRolesCatalogSection"],
    title: "Explore Open Roles (One-Time vs Unlimited)",
    desc: "Browse categorized roles. One-Time tracks allow 1 application per user, while Unlimited tracks let you retake anytime preserving all past scorecards."
  },
  {
    route: "profile",
    targets: ["#profileForm", "#profileAccountView .section-block"],
    title: "Build Your Portfolio (Instant Auto-Fill)",
    desc: "Save your contact details, Class 10th, Class 12th, College CGPA, technical skills, and resume once here — future applications auto-fill what you saved."
  },
  {
    route: "applications",
    targets: ["#candidateApplicationsSection", "[data-cand-route='applications']"],
    title: "My Applications & 40% Screening Cutoff",
    desc: "Resumes are evaluated live against role competencies. Scoring 40% or higher unlocks your interview pass automatically."
  },
  {
    route: "interview",
    targets: ["#studioNoActiveCourseNotice", "#preInterviewOnboardingSlides", "[data-cand-route='interview']"],
    title: "AI Interview Studio & Live Proctoring",
    desc: "Clear biometric face verification before starting. Stay visible in frame (1:00 away/covered camera auto-submits) and avoid switching tabs (5 strikes max)."
  },
  {
    route: "results",
    targets: ["#pastResultsView .section-block", "#pastTestsListContainer"],
    title: "Scorecards & 65% Pass Cutoff",
    desc: "Your combined resume and interview score (0–100) is released automatically upon completion. Scoring 65% or higher earns Selected status."
  },
  {
    route: "roles",
    targets: ["#headerNotifBtn", "#headerProfileBtn"],
    title: "Official Notifications & Email Updates",
    desc: "View welcome confirmation, screening results, interview invitations, and final scorecards anytime from the Notification Bell or Email Inbox."
  }
];

let activeStepIdx = 0;
let tourActive = false;
let tourPromptedThisVisit = false;
let repositionTimerId = null;

function tourDoneKey(email) {
  return `PORTAL_TOUR_DONE_${String(email || "").trim().toLowerCase()}`;
}

async function markCandidateTourCompleted() {
  const cand = getActiveCandidateObject();
  if (!cand) return;
  try {
    localStorage.setItem(tourDoneKey(cand.email), "1");
  } catch {}
  if (cand.onboardingTourCompleted !== true) {
    cand.onboardingTourCompleted = true;
    await savePortalDatabase();
  }
}

function getVisibleTargetRect(targets = []) {
  for (const sel of targets) {
    const el = document.querySelector(sel);
    if (!el) continue;
    const rect = el.getBoundingClientRect();
    const cs = getComputedStyle(el);
    if (cs.display !== "none" && cs.visibility !== "hidden" && rect.width > 0 && rect.height > 0) {
      return { el, rect };
    }
  }
  return null;
}

function positionSpotlightAndPopover() {
  if (!tourActive) return;
  const layer = document.getElementById("onboardingSpotlightLayer");
  const hole = document.getElementById("tourSpotlightHole");
  const card = document.getElementById("tourPopoverCard");
  if (!layer || !hole || !card || layer.style.display === "none") return;

  const step = TOUR_STEPS[activeStepIdx];
  const found = getVisibleTargetRect(step?.targets || []);

  if (!found) {
    hole.style.left = "50%";
    hole.style.top = "50%";
    hole.style.width = "0px";
    hole.style.height = "0px";
    card.style.left = `${Math.max(16, (window.innerWidth - card.offsetWidth) / 2)}px`;
    card.style.top = `${Math.max(16, (window.innerHeight - card.offsetHeight) / 2)}px`;
    return;
  }

  const r = found.rect;
  const pad = 8;
  const hx = Math.max(8, r.left - pad);
  const hy = Math.max(8, r.top - pad);
  const hw = Math.min(window.innerWidth - hx - 8, r.width + pad * 2);
  const hh = Math.min(window.innerHeight - hy - 8, r.height + pad * 2);

  hole.style.left = `${hx}px`;
  hole.style.top = `${hy}px`;
  hole.style.width = `${Math.max(24, hw)}px`;
  hole.style.height = `${Math.max(24, hh)}px`;

  const cardW = card.offsetWidth || 350;
  const cardH = card.offsetHeight || 220;
  const spaceBelow = window.innerHeight - (hy + hh + 14);
  const spaceAbove = hy - 14;

  let top = spaceBelow >= cardH
    ? hy + hh + 14
    : spaceAbove >= cardH
    ? hy - cardH - 14
    : Math.max(16, Math.min(window.innerHeight - cardH - 16, hy + hh - cardH));

  let left = Math.max(16, Math.min(window.innerWidth - cardW - 16, hx + hw / 2 - cardW / 2));
  card.style.left = `${Math.round(left)}px`;
  card.style.top = `${Math.round(top)}px`;
}

function renderActiveTourStep() {
  const step = TOUR_STEPS[activeStepIdx];
  if (!step) {
    stopGuidedTour(true);
    return;
  }

  if (appState.activePortalRole === "CANDIDATE" && appState.activeCandidateRoute !== step.route) {
    navigateToCandidateRoute(step.route, false);
  }

  const badgeEl = document.getElementById("tourStepBadge");
  const fillEl = document.getElementById("tourProgressFill");
  const titleEl = document.getElementById("tourStepTitle");
  const descEl = document.getElementById("tourStepDesc");
  const prevBtn = document.getElementById("tourPrevStepBtn");
  const nextBtn = document.getElementById("tourNextStepBtn");

  if (badgeEl) badgeEl.textContent = `Step ${activeStepIdx + 1} of ${TOUR_STEPS.length}`;
  if (fillEl) fillEl.style.width = `${Math.round(((activeStepIdx + 1) / TOUR_STEPS.length) * 100)}%`;
  if (titleEl) titleEl.textContent = step.title;
  if (descEl) descEl.textContent = step.desc;
  if (prevBtn) prevBtn.style.display = activeStepIdx > 0 ? "inline-flex" : "none";
  if (nextBtn) nextBtn.textContent = activeStepIdx === TOUR_STEPS.length - 1 ? "Finish Guide ✓" : "Next →";

  if (repositionTimerId) clearTimeout(repositionTimerId);
  repositionTimerId = setTimeout(() => {
    const found = getVisibleTargetRect(step.targets);
    if (found?.el) {
      try {
        found.el.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
      } catch {}
    }
    requestAnimationFrame(() => positionSpotlightAndPopover());
    setTimeout(() => positionSpotlightAndPopover(), 220);
  }, 60);
}

export function startGuidedTour() {
  if (appState.activePortalRole !== "CANDIDATE" || appState.isInterviewRunning || appState.onboardingActive) return;
  const promptModal = document.getElementById("onboardingGuidePromptBackdrop");
  if (promptModal) promptModal.style.display = "none";

  const layer = document.getElementById("onboardingSpotlightLayer");
  if (!layer) return;
  activeStepIdx = 0;
  tourActive = true;
  layer.style.display = "block";
  renderActiveTourStep();
}

export function stopGuidedTour(persistDone = true) {
  tourActive = false;
  if (repositionTimerId) {
    clearTimeout(repositionTimerId);
    repositionTimerId = null;
  }
  const layer = document.getElementById("onboardingSpotlightLayer");
  if (layer) layer.style.display = "none";
  if (persistDone) markCandidateTourCompleted();
}

export function maybeOfferGuidedTour(cand = null) {
  const activeCand = cand || getActiveCandidateObject();
  if (
    !activeCand ||
    appState.activePortalRole !== "CANDIDATE" ||
    appState.isInterviewRunning ||
    appState.onboardingActive ||
    tourActive ||
    tourPromptedThisVisit
  ) {
    return;
  }
  let localDone = false;
  try {
    localDone = localStorage.getItem(tourDoneKey(activeCand.email)) === "1";
  } catch {}
  if (activeCand.onboardingTourCompleted === true || localDone) return;

  const hasOpenModal = Array.from(document.querySelectorAll(".modal-backdrop")).some(
    (el) => el.style.display === "flex" || el.style.display === "block"
  );
  if (hasOpenModal) return;

  tourPromptedThisVisit = true;
  const promptModal = document.getElementById("onboardingGuidePromptBackdrop");
  if (promptModal) promptModal.style.display = "flex";
}

export function wireGuidedTourEvents() {
  const closePrompt = () => {
    const promptModal = document.getElementById("onboardingGuidePromptBackdrop");
    if (promptModal) promptModal.style.display = "none";
    markCandidateTourCompleted();
  };

  document.getElementById("closeGuidePromptBtn")?.addEventListener("click", closePrompt);
  document.getElementById("skipGuidedTourBtn")?.addEventListener("click", closePrompt);
  document.getElementById("startGuidedTourBtn")?.addEventListener("click", () => {
    startGuidedTour();
  });

  document.getElementById("openWorkspaceTourBtn")?.addEventListener("click", () => {
    startGuidedTour();
  });

  document.getElementById("tourCancelBtn")?.addEventListener("click", () => stopGuidedTour(true));
  document.getElementById("tourCloseXBtn")?.addEventListener("click", () => stopGuidedTour(true));

  document.getElementById("tourPrevStepBtn")?.addEventListener("click", () => {
    if (activeStepIdx > 0) {
      activeStepIdx -= 1;
      renderActiveTourStep();
    }
  });

  document.getElementById("tourNextStepBtn")?.addEventListener("click", () => {
    if (activeStepIdx < TOUR_STEPS.length - 1) {
      activeStepIdx += 1;
      renderActiveTourStep();
    } else {
      stopGuidedTour(true);
    }
  });

  document.getElementById("onboardingSpotlightLayer")?.addEventListener("click", (e) => {
    if (e.target?.id === "onboardingSpotlightLayer") {
      stopGuidedTour(true);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && tourActive) {
      stopGuidedTour(true);
    }
  });

  window.addEventListener("resize", () => {
    if (tourActive) positionSpotlightAndPopover();
  });
  window.addEventListener("scroll", () => {
    if (tourActive) positionSpotlightAndPopover();
  }, true);
}
