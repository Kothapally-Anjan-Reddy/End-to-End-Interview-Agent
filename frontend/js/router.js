/* ==========================================================================
   Multi-Route Navigation, Deadline Processor & Workspace Shell Renderer
   ========================================================================== */

import {
  applyStorageStatsToDashboardDom,
  callBackendApi,
  dispatchRoleResultsEmails,
  refreshDynamicStorageStatsFromServer,
  savePortalDatabase,
  syncPortalStateFromServerNow
} from "./api.js";
import {
  appBelongsToCurrentCandidate,
  appState,
  clearPortalAuthSession,
  getActiveCandidateObject,
  isAutomaticMode,
  resolveCandidateAvatarPhotoUrl,
  savePortalAuthSession,
  syncSettingsControlsDom
} from "./state.js";
import { computeNameInitials, showToast } from "./utils.js";

const viewRenderers = {
  renderAuthPortalView: () => {},
  resetAuthRoleSlide: () => {},
  openQuickProfileModal: () => {},
  renderCandidateRolesView: () => {},
  renderCandidateApplicationsView: () => {},
  renderCandidateOpenRolesView: () => {},
  renderCandidateInboxView: () => {},
  renderCandidateInterviewStudioView: () => {},
  renderCandidateResultsView: () => {},
  renderCandidateProfileView: () => {},
  renderCandidateSettingsView: () => {},
  renderNotificationCenter: () => {},
  maybeOfferGuidedTour: () => {},
  renderAdminDashboardView: () => {},
  renderAdminActiveRolesView: () => {},
  renderAdminApplicationsView: () => {},
  renderAdminCompletedRolesView: () => {},
  renderAdminReportsView: () => {},
  renderAdminSecurityView: () => {}
};

let stopInterviewStreamsCb = () => {};

export function registerRouteRenderers(renderers) {
  Object.assign(viewRenderers, renderers || {});
}

export function registerInterviewCleanup(fn) {
  if (typeof fn === "function") stopInterviewStreamsCb = fn;
}

export function checkAndProcessExpiredRoleDeadlines() {
  if (!appState.portalState?.roles) return false;
  let changed = false;
  const now = Date.now();
  appState.portalState.roles.forEach((role) => {
    if (
      role.status === "APPLICATIONS_CLOSED_COUNTDOWN" &&
      !role.resultsManualReleaseOnly &&
      role.deadlineIso &&
      new Date(role.deadlineIso).getTime() <= now
    ) {
      role.status = "COMPLETED_RESULTS_RELEASED";
      role.completedAtIso = new Date().toISOString();
      changed = true;
      dispatchRoleResultsEmails(role);
    }
  });
  if (changed) {
    savePortalDatabase();
    renderEntireApp();
  }
  return changed;
}

export function releaseRoleResultsImmediately(roleId, forceDispatch = false, targetAdminRoute = "completed-roles") {
  const role = appState.portalState.roles.find((r) => r.id === roleId);
  if (!role) return false;
  if (role.status === "OPEN_FOR_APPLICATIONS") {
    showToast("End applications on this role first before finalizing and sending results.");
    return false;
  }
  role.status = "COMPLETED_RESULTS_RELEASED";
  role.resultsManualReleaseOnly = false;
  role.deadlineIso = role.deadlineIso || new Date().toISOString();
  role.completedAtIso = new Date().toISOString();
  savePortalDatabase();
  dispatchRoleResultsEmails(role, forceDispatch);
  showToast(`Results finalized and dispatched for "${role.title}".`);
  navigateToAdminRoute(targetAdminRoute || "completed-roles");
  return true;
}

function closeTransientMenus() {
  const pop = document.getElementById("headerProfilePopover");
  const btn = document.getElementById("headerProfileBtn");
  if (pop) pop.style.display = "none";
  if (btn) btn.setAttribute("aria-expanded", "false");

  const notifPop = document.getElementById("headerNotifPopover");
  const notifBtn = document.getElementById("headerNotifBtn");
  if (notifPop) notifPop.style.display = "none";
  if (notifBtn) notifBtn.setAttribute("aria-expanded", "false");
  appState.isNotifPopoverOpen = false;

  document.getElementById("appRootContainer")?.classList.remove("mobile-sidebar-open");
}

const CANDIDATE_HASH_ALIASES = {
  home: "roles",
  roles: "roles",
  applications: "applications",
  "open-roles": "open-roles",
  interview: "interview",
  results: "results",
  inbox: "inbox",
  profile: "profile",
  settings: "settings"
};

const ADMIN_ROUTE_CANONICAL = {
  dashboard: "dashboard",
  overview: "dashboard",
  "create-role": "create-role",
  "active-roles": "active-roles",
  "running-roles": "active-roles",
  applications: "applications",
  verifications: "applications",
  "completed-roles": "completed-roles",
  completed: "completed-roles",
  reports: "reports",
  "placement-reports": "reports",
  security: "security",
  settings: "security"
};

const ADMIN_HASH_SLUGS = {
  dashboard: "overview",
  "create-role": "create-role",
  "active-roles": "running-roles",
  applications: "verifications",
  "completed-roles": "completed-roles",
  reports: "reports",
  security: "settings"
};

export function normalizeCandidateRouteKey(raw) {
  return CANDIDATE_HASH_ALIASES[String(raw || "").trim().toLowerCase()] || "roles";
}

export function normalizeAdminRouteKey(raw) {
  return ADMIN_ROUTE_CANONICAL[String(raw || "").trim().toLowerCase()] || "dashboard";
}

export function navigateToCandidateRoute(routeKey, pushHistory = true) {
  closeTransientMenus();
  const cleanRoute = normalizeCandidateRouteKey(routeKey);
  if (cleanRoute !== "interview" && appState.onboardingActive && !appState.isInterviewRunning) {
    appState.onboardingActive = false;
    stopInterviewStreamsCb();
    appState.activeInterviewAppId = null;
    appState.activeInterviewRole = null;
  }
  if (
    pushHistory &&
    appState.activePortalRole === "CANDIDATE" &&
    appState.activeCandidateRoute &&
    appState.activeCandidateRoute !== cleanRoute
  ) {
    appState.routeHistoryStack.push({ role: "CANDIDATE", route: appState.activeCandidateRoute });
    if (appState.routeHistoryStack.length > 25) appState.routeHistoryStack.shift();
  }
  appState.activeCandidateRoute = cleanRoute;
  savePortalAuthSession();
  try {
    const hashSlug = cleanRoute === "roles" ? "home" : cleanRoute;
    const stateObj = { portalRole: "CANDIDATE", route: cleanRoute };
    const hashUrl = `#/candidate/${hashSlug}`;
    if (pushHistory && window.location.hash !== hashUrl) {
      window.history.pushState(stateObj, "", hashUrl);
    } else {
      window.history.replaceState(stateObj, "", hashUrl);
    }
  } catch {}
  renderEntireApp();
  syncPortalStateFromServerNow((changed) => {
    if (changed && !appState.isInterviewRunning) renderEntireApp();
  });
}

export function navigateToAdminRoute(routeKey, pushHistory = true) {
  if (isAutomaticMode()) {
    showToast("Administrator console is disabled in public automatic deployment mode.");
    appState.activePortalRole = null;
    clearPortalAuthSession();
    renderEntireApp();
    return;
  }
  closeTransientMenus();
  const cleanRoute = normalizeAdminRouteKey(routeKey);
  if (
    pushHistory &&
    appState.activePortalRole === "ADMIN" &&
    appState.activeAdminRoute &&
    appState.activeAdminRoute !== cleanRoute
  ) {
    appState.routeHistoryStack.push({ role: "ADMIN", route: appState.activeAdminRoute });
    if (appState.routeHistoryStack.length > 25) appState.routeHistoryStack.shift();
  }
  appState.activeAdminRoute = cleanRoute;
  savePortalAuthSession();
  try {
    const hashSlug = ADMIN_HASH_SLUGS[cleanRoute] || cleanRoute;
    const stateObj = { portalRole: "ADMIN", route: cleanRoute };
    const hashUrl = `#/admin/${hashSlug}`;
    if (pushHistory && window.location.hash !== hashUrl) {
      window.history.pushState(stateObj, "", hashUrl);
    } else {
      window.history.replaceState(stateObj, "", hashUrl);
    }
  } catch {}
  renderEntireApp();
  syncPortalStateFromServerNow((changed) => {
    if (changed && !appState.isInterviewRunning) renderEntireApp();
  });
}

export function navigateBackPortal() {
  if (appState.isInterviewRunning) {
    showToast("Back navigation is disabled during a locked proctored interview.");
    return;
  }
  if (appState.onboardingActive) {
    appState.onboardingActive = false;
    stopInterviewStreamsCb();
    appState.activeInterviewAppId = null;
    appState.activeInterviewRole = null;
    navigateToCandidateRoute("roles", false);
    return;
  }
  while (appState.routeHistoryStack.length > 0) {
    const prev = appState.routeHistoryStack.pop();
    if (prev && prev.role === appState.activePortalRole) {
      if (appState.activePortalRole === "CANDIDATE" && prev.route !== appState.activeCandidateRoute) {
        navigateToCandidateRoute(prev.route, false);
        return;
      }
      if (appState.activePortalRole === "ADMIN" && prev.route !== appState.activeAdminRoute) {
        navigateToAdminRoute(prev.route, false);
        return;
      }
    }
  }
  const homeRoute = appState.activePortalRole === "ADMIN" ? "dashboard" : "roles";
  if (appState.activePortalRole === "ADMIN" && appState.activeAdminRoute !== homeRoute) {
    navigateToAdminRoute(homeRoute, false);
  } else if (appState.activePortalRole === "CANDIDATE" && appState.activeCandidateRoute !== homeRoute) {
    navigateToCandidateRoute(homeRoute, false);
  }
}

export function signOutPortal() {
  closeTransientMenus();
  stopInterviewStreamsCb();
  appState.activePortalRole = null;
  appState.currentCandidateEmail = null;
  appState.currentCandidateSessionHash = null;
  appState.lastCandidateNotifSig = "";
  appState.routeHistoryStack = [];
  appState.isInterviewRunning = false;
  appState.onboardingActive = false;
  appState.activeInterviewAppId = null;
  appState.activeInterviewRole = null;
  clearPortalAuthSession();
  document.getElementById("appRootContainer")?.classList.remove("exam-fullscreen-locked");
  viewRenderers.resetAuthRoleSlide();
  try {
    window.history.replaceState(null, "", "#/login");
  } catch {}
  callBackendApi("/api/auth/logout", { method: "POST" })
    .then((res) => {
      if (res?.state) appState.portalState = res.state;
    })
    .catch(() => null);
  showToast("Signed out.");
  renderEntireApp();
}

function updateAvatarElement(imgEl, initialsEl, photoUrl, initialsText) {
  if (imgEl && photoUrl) {
    imgEl.src = photoUrl;
    imgEl.style.display = "block";
    if (initialsEl) initialsEl.style.display = "none";
  } else {
    if (imgEl) {
      imgEl.src = "";
      imgEl.style.display = "none";
    }
    if (initialsEl) {
      initialsEl.textContent = initialsText;
      initialsEl.style.display = "inline";
    }
  }
}

function renderHeaderProfileCluster(roleType, cand = null) {
  const anchor = document.getElementById("headerProfileAnchor");
  if (!anchor) return;
  anchor.style.display = "flex";

  const isCand = roleType === "CANDIDATE" && cand;
  const fullName = isCand ? (cand.fullName || "").trim() || cand.email.split("@")[0] : "Administrator";
  const email = isCand ? (cand.profileEmail || cand.email || "") : (appState.portalState?.admin?.email || "admin@interview-agent.dev");
  const initials = isCand ? computeNameInitials(fullName, email) : "AD";
  const photoUrl = isCand ? resolveCandidateAvatarPhotoUrl(cand) : "";

  updateAvatarElement(
    document.getElementById("headerProfileAvatarImg"),
    document.getElementById("headerProfileInitials"),
    photoUrl,
    initials
  );
  updateAvatarElement(
    document.getElementById("popoverAvatarImg"),
    document.getElementById("popoverAvatarInitials"),
    photoUrl,
    initials
  );

  const popName = document.getElementById("popoverUserName");
  const popEmail = document.getElementById("popoverUserEmail");
  if (popName) popName.textContent = fullName;
  if (popEmail) popEmail.textContent = email;

  const menuContainer = document.getElementById("popoverMenuItems");
  const bannerTitle = document.getElementById("popoverBannerTitle");
  const bannerSub = document.getElementById("popoverBannerSub");
  const bannerBtn = document.getElementById("popoverBannerOpenBtn");

  // Strictly Profile, Account Settings & Logout inside Profile Icon Menu (zero duplicated workspace links)
  if (isCand) {
    const myApps = (appState.portalState?.applications || []).filter((a) =>
      appBelongsToCurrentCandidate(a, cand)
    );
    const approvedCount = myApps.filter((a) => a.status === "APPROVED_FOR_INTERVIEW").length;

    if (menuContainer) {
      menuContainer.innerHTML = `
        <button type="button" class="popover-menu-item" data-pop-action="quick-profile">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>
          <span>Quick Profile Popup</span>
        </button>
        <button type="button" class="popover-menu-item" data-pop-action="full-profile">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>
          <span>Open Full Profile &amp; Photo</span>
        </button>
        <button type="button" class="popover-menu-item" data-pop-action="cand-settings">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <span>Settings &amp; Theme</span>
        </button>
      `;
    }
    if (bannerTitle) bannerTitle.textContent = "Interview Access";
    if (bannerSub) {
      bannerSub.textContent = approvedCount > 0
        ? `${approvedCount} approved interview ready`
        : `${myApps.length} submitted application${myApps.length === 1 ? "" : "s"}`;
    }
    if (bannerBtn) {
      bannerBtn.onclick = () => {
        closeTransientMenus();
        navigateToCandidateRoute(approvedCount > 0 ? "interview" : "open-roles");
      };
    }
  } else {
    const pendingCount = (appState.portalState?.applications || []).filter(
      (a) => a.status === "PENDING_ADMIN_VERIFICATION"
    ).length;

    if (menuContainer) {
      menuContainer.innerHTML = `
        <button type="button" class="popover-menu-item" data-pop-action="admin-security">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09a1.65 1.65 0 0 0-1.08-1.51 1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.604.852.997 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>
          <span>Settings &amp; Storage</span>
        </button>
      `;
    }
    if (bannerTitle) bannerTitle.textContent = "Admin Operations";
    if (bannerSub) bannerSub.textContent = `${pendingCount} pending verification`;
    if (bannerBtn) {
      bannerBtn.onclick = () => {
        closeTransientMenus();
        navigateToAdminRoute("applications");
      };
    }
  }

  menuContainer?.querySelectorAll("[data-pop-action]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const action = btn.getAttribute("data-pop-action");
      closeTransientMenus();
      if (action === "quick-profile") viewRenderers.openQuickProfileModal();
      else if (action === "full-profile") navigateToCandidateRoute("profile");
      else if (action === "cand-settings") navigateToCandidateRoute("settings");
      else if (action === "admin-security") navigateToAdminRoute("security");
    });
  });
}

export function renderEntireApp() {
  const bootLoader = document.getElementById("appBootLoader");
  if (bootLoader) bootLoader.style.display = "none";

  const rootContainer = document.getElementById("appRootContainer");
  const sidebar = document.getElementById("appSidebar");
  const topHeader = document.getElementById("portalTopHeader");
  const authTopBrand = document.getElementById("authTopBrand");
  const workspaceBreadcrumbs = document.getElementById("workspaceBreadcrumbBar");
  const candNav = document.getElementById("candidateNavTabs");
  const adminNav = document.getElementById("adminNavTabs");
  const headerProfileAnchor = document.getElementById("headerProfileAnchor");
  const headerNotifAnchor = document.getElementById("headerNotifAnchor");
  const headerNotifBtn = document.getElementById("headerNotifBtn");
  const headerStatusPill = document.getElementById("headerLiveStatusPill");
  const headerStatusText = document.getElementById("headerLiveStatusText");
  const themeToggleBtn = document.getElementById("themeToggleBtn");
  const sidebarSettingsBtn = document.getElementById("sidebarSettingsBtn");
  const backBtn = document.getElementById("portalBackBtn");

  const allSections = [
    "authPortalView",
    "candidateRolesView",
    "candidateApplicationsView",
    "candidateOpenRolesView",
    "candidateInboxView",
    "interviewStudioView",
    "pastResultsView",
    "profileAccountView",
    "candidateSettingsView",
    "adminDashboardView",
    "adminCreateRoleView",
    "adminActiveRolesView",
    "adminApplicationsView",
    "adminCompletedRolesView",
    "adminReportsView",
    "adminSecurityView"
  ];
  allSections.forEach((id) => {
    const el = document.getElementById(id);
    if (el) el.style.display = "none";
  });

  if (appState.activePortalRole === "ADMIN" && isAutomaticMode()) {
    appState.activePortalRole = null;
    clearPortalAuthSession();
  }

  if (!appState.activePortalRole) {
    rootContainer?.classList.add("auth-only-mode");
    rootContainer?.classList.remove("home-split-locked");
    if (sidebar) sidebar.style.display = "none";
    if (topHeader) topHeader.style.display = "flex";
    if (authTopBrand) authTopBrand.style.display = "flex";
    if (workspaceBreadcrumbs) workspaceBreadcrumbs.style.display = "none";
    if (candNav) candNav.style.display = "none";
    if (adminNav) adminNav.style.display = "none";
    if (headerProfileAnchor) headerProfileAnchor.style.display = "none";
    if (headerNotifAnchor) headerNotifAnchor.style.display = "none";
    if (headerNotifBtn) headerNotifBtn.style.display = "none";
    if (headerStatusPill) headerStatusPill.style.display = "none";
    if (themeToggleBtn) themeToggleBtn.style.display = "inline-flex";

    const authEl = document.getElementById("authPortalView");
    if (authEl) authEl.style.display = "block";
    viewRenderers.renderAuthPortalView();
    return;
  }

  const hideShellChrome =
    appState.isInterviewRunning || (appState.onboardingActive && appState.onboardingSlideIndex === 3);

  rootContainer?.classList.remove("auth-only-mode");
  if (sidebar) sidebar.style.display = hideShellChrome ? "none" : "flex";
  if (topHeader) topHeader.style.display = hideShellChrome ? "none" : "flex";
  if (authTopBrand) authTopBrand.style.display = "none";
  // Inside workspace, Dark/Light mode lives cleanly in the dedicated Settings page
  if (themeToggleBtn) themeToggleBtn.style.display = "none";

  if (appState.activePortalRole === "CANDIDATE") {
    const cand = getActiveCandidateObject();
    if (!cand) {
      appState.activePortalRole = null;
      clearPortalAuthSession();
      renderEntireApp();
      return;
    }

    const isCandidateHome =
      appState.activeCandidateRoute === "roles" && !appState.onboardingActive && !appState.isInterviewRunning;
    rootContainer?.classList.toggle("home-split-locked", isCandidateHome);

    if (candNav) candNav.style.display = "flex";
    if (adminNav) adminNav.style.display = "none";
    if (headerNotifAnchor) headerNotifAnchor.style.display = hideShellChrome ? "none" : "flex";
    if (headerNotifBtn) headerNotifBtn.style.display = "inline-flex";

    const showBackBtn = !isCandidateHome && !hideShellChrome;
    if (workspaceBreadcrumbs) workspaceBreadcrumbs.style.display = showBackBtn ? "flex" : "none";
    if (backBtn) {
      backBtn.style.display = showBackBtn ? "inline-flex" : "none";
      backBtn.title = "Go back";
    }

    const myApps = (appState.portalState?.applications || []).filter((a) =>
      appBelongsToCurrentCandidate(a, cand)
    );
    const approvedReady = myApps.filter((a) => a.status === "APPROVED_FOR_INTERVIEW");
    const openCount = (appState.portalState?.roles || []).filter(
      (r) => r.status === "OPEN_FOR_APPLICATIONS"
    ).length;

    if (headerStatusPill && headerStatusText) {
      headerStatusPill.style.display = "inline-flex";
      headerStatusText.textContent =
        approvedReady.length > 0
          ? `Approved Interview Ready (${approvedReady.length})`
          : `${openCount} Open Role${openCount === 1 ? "" : "s"} Live`;
    }

    document.querySelectorAll("[data-cand-route]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-cand-route") === appState.activeCandidateRoute);
    });
    sidebarSettingsBtn?.classList.toggle("active", appState.activeCandidateRoute === "settings");

    renderHeaderProfileCluster("CANDIDATE", cand);
    viewRenderers.renderNotificationCenter();

    if (appState.activeCandidateRoute === "roles") {
      document.getElementById("candidateRolesView").style.display = "block";
      viewRenderers.renderCandidateRolesView();
    } else if (appState.activeCandidateRoute === "applications") {
      document.getElementById("candidateApplicationsView").style.display = "block";
      viewRenderers.renderCandidateApplicationsView();
    } else if (appState.activeCandidateRoute === "open-roles") {
      document.getElementById("candidateOpenRolesView").style.display = "block";
      viewRenderers.renderCandidateOpenRolesView();
    } else if (appState.activeCandidateRoute === "inbox") {
      document.getElementById("candidateInboxView").style.display = "block";
      viewRenderers.renderCandidateInboxView();
    } else if (appState.activeCandidateRoute === "interview") {
      document.getElementById("interviewStudioView").style.display = "block";
      viewRenderers.renderCandidateInterviewStudioView();
    } else if (appState.activeCandidateRoute === "results") {
      document.getElementById("pastResultsView").style.display = "block";
      viewRenderers.renderCandidateResultsView();
    } else if (appState.activeCandidateRoute === "profile") {
      document.getElementById("profileAccountView").style.display = "block";
      viewRenderers.renderCandidateProfileView();
    } else if (appState.activeCandidateRoute === "settings") {
      document.getElementById("candidateSettingsView").style.display = "block";
      viewRenderers.renderCandidateSettingsView();
      syncSettingsControlsDom();
    }
    if (!hideShellChrome) {
      viewRenderers.maybeOfferGuidedTour(cand);
    }
    return;
  }

  if (appState.activePortalRole === "ADMIN") {
    rootContainer?.classList.remove("home-split-locked");
    if (candNav) candNav.style.display = "none";
    if (adminNav) adminNav.style.display = "flex";
    if (headerNotifAnchor) headerNotifAnchor.style.display = hideShellChrome ? "none" : "flex";
    if (headerNotifBtn) headerNotifBtn.style.display = "inline-flex";

    const showAdminBack = appState.activeAdminRoute !== "dashboard" && !hideShellChrome;
    if (workspaceBreadcrumbs) workspaceBreadcrumbs.style.display = showAdminBack ? "flex" : "none";
    if (backBtn) {
      backBtn.style.display = showAdminBack ? "inline-flex" : "none";
      backBtn.title = "Go back";
    }

    const pendingCount = (appState.portalState?.applications || []).filter(
      (a) => a.status === "PENDING_ADMIN_VERIFICATION" || a.status === "IDENTITY_REVIEW_REQUIRED"
    ).length;
    const badge = document.getElementById("adminPendingBadge");
    if (badge) badge.textContent = String(pendingCount);

    // No "Admin Pipeline Healthy" / pipeline clutter pill in Admin header
    if (headerStatusPill) {
      headerStatusPill.style.display = "none";
    }

    document.querySelectorAll("[data-admin-route]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-admin-route") === appState.activeAdminRoute);
    });
    sidebarSettingsBtn?.classList.toggle("active", appState.activeAdminRoute === "security");

    renderHeaderProfileCluster("ADMIN", null);
    viewRenderers.renderNotificationCenter();

    if (appState.activeAdminRoute === "dashboard") {
      document.getElementById("adminDashboardView").style.display = "block";
      viewRenderers.renderAdminDashboardView();
      refreshDynamicStorageStatsFromServer().then(() => applyStorageStatsToDashboardDom());
    } else if (appState.activeAdminRoute === "create-role") {
      document.getElementById("adminCreateRoleView").style.display = "block";
    } else if (appState.activeAdminRoute === "active-roles") {
      document.getElementById("adminActiveRolesView").style.display = "block";
      viewRenderers.renderAdminActiveRolesView();
    } else if (appState.activeAdminRoute === "applications") {
      document.getElementById("adminApplicationsView").style.display = "block";
      viewRenderers.renderAdminApplicationsView();
    } else if (appState.activeAdminRoute === "completed-roles") {
      document.getElementById("adminCompletedRolesView").style.display = "block";
      viewRenderers.renderAdminCompletedRolesView();
    } else if (appState.activeAdminRoute === "reports") {
      document.getElementById("adminReportsView").style.display = "block";
      viewRenderers.renderAdminReportsView();
    } else if (appState.activeAdminRoute === "security") {
      document.getElementById("adminSecurityView").style.display = "block";
      syncSettingsControlsDom();
      viewRenderers.renderAdminSecurityView();
    }
  }
}
