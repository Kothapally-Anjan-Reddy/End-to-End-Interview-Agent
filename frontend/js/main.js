/* ==========================================================================
   Application Entry Point: Sidebar Shell, Partial Mounting & Session Restore
   ========================================================================== */

import {
  callBackendApi,
  hydrateCachedPortalState,
  initPortalDatabase,
  syncPortalStateFromServerNow
} from "./api.js";
import {
  handleVerifiedEmailRedirectLogin,
  initGoogleIdentityServicesIfConfigured,
  renderAuthPortalView,
  setAuthRoleSlide,
  wireAuthEvents
} from "./auth.js";
import {
  markAllActiveNotificationsRead,
  openQuickProfileModal,
  refreshCandidateNotificationsNow,
  registerOnboardingLauncher,
  renderCandidateApplicationsView,
  renderCandidateInboxView,
  renderCandidateOpenRolesView,
  renderCandidateProfileView,
  renderCandidateResultsView,
  renderCandidateRolesView,
  renderCandidateSettingsView,
  renderNotificationCenter,
  wireCandidateEvents
} from "./candidate.js";
import { DEVICE_ACCOUNTS_KEY, STORAGE_KEY_V7 } from "./config.js";
import {
  checkAndProcessExpiredRoleDeadlines,
  navigateBackPortal,
  navigateToAdminRoute,
  navigateToCandidateRoute,
  registerInterviewCleanup,
  registerRouteRenderers,
  renderEntireApp,
  signOutPortal
} from "./router.js";
import {
  appBelongsToCurrentCandidate,
  appState,
  applySidebarCollapseState,
  clearPortalAuthSession,
  portalSyncBus,
  restorePortalAuthSession,
  restoreSidebarCollapsePreference,
  restoreThemePreference,
  savePortalAuthSession,
  saveThemePreference,
  syncSettingsControlsDom,
  toggleSidebarCollapsePreference
} from "./state.js";
import {
  closeEmailPreviewModal,
  evaluateInterviewAccessWindow,
  formatCountdownRemaining,
  showToast
} from "./utils.js";
import { maybeOfferGuidedTour, wireGuidedTourEvents } from "./tour.js";

const PARTIAL_VERSION = "20261207_02";

let cachedAdminMod = null;
let pendingAdminModPromise = null;
let adminEventsWired = false;

async function ensureAdminModule() {
  if (cachedAdminMod) return cachedAdminMod;
  if (!pendingAdminModPromise) {
    pendingAdminModPromise = import(`./admin.js?v=${PARTIAL_VERSION}`)
      .then((mod) => {
        cachedAdminMod = mod;
        if (!adminEventsWired && typeof mod.wireAdminEvents === "function") {
          mod.wireAdminEvents();
          adminEventsWired = true;
        }
        return mod;
      })
      .catch((err) => {
        pendingAdminModPromise = null;
        throw err;
      });
  }
  return pendingAdminModPromise;
}

let cachedInterviewMod = null;
let pendingInterviewModPromise = null;
let interviewEventsWired = false;

async function ensureInterviewModule() {
  if (cachedInterviewMod) return cachedInterviewMod;
  if (!pendingInterviewModPromise) {
    pendingInterviewModPromise = import(`./interview.js?v=${PARTIAL_VERSION}`)
      .then((mod) => {
        cachedInterviewMod = mod;
        if (!interviewEventsWired && typeof mod.wireInterviewEvents === "function") {
          mod.wireInterviewEvents();
          interviewEventsWired = true;
        }
        return mod;
      })
      .catch((err) => {
        pendingInterviewModPromise = null;
        throw err;
      });
  }
  return pendingInterviewModPromise;
}

function showPortalErrorBanner(message) {
  const banner = document.getElementById("portalErrorBanner");
  const textEl = document.getElementById("portalErrorBannerText");
  if (!banner || !textEl) return;
  textEl.textContent = String(message || "An unexpected error occurred in this view.");
  banner.style.display = "flex";
}

function installGlobalErrorBoundary() {
  window.addEventListener("error", (event) => {
    const msg = event?.message || "A runtime error occurred.";
    if (/ResizeObserver/i.test(msg)) return;
    console.warn("[Portal Boundary Error]", event?.error || msg);
    showPortalErrorBanner(msg);
  });

  window.addEventListener("unhandledrejection", (event) => {
    const msg = event?.reason?.message || String(event?.reason || "Unexpected async failure.");
    console.warn("[Portal Boundary Promise]", event?.reason || msg);
    if (!/AbortError/i.test(msg)) {
      showPortalErrorBanner(msg);
    }
  });

  document.getElementById("portalErrorDismissBtn")?.addEventListener("click", () => {
    const banner = document.getElementById("portalErrorBanner");
    if (banner) banner.style.display = "none";
  });

  document.getElementById("portalErrorRetryBtn")?.addEventListener("click", () => {
    const banner = document.getElementById("portalErrorBanner");
    if (banner) banner.style.display = "none";
    try {
      renderEntireApp();
    } catch {
      window.location.reload();
    }
  });
}

function setupFooterAndBackToTop() {
  const yearEl = document.getElementById("portalFooterYear");
  if (yearEl) yearEl.textContent = String(new Date().getFullYear());

  const backBtn = document.getElementById("backToTopBtn");
  if (!backBtn) return;

  const padEl = document.querySelector(".workspace-content-pad");
  const updateVisibility = () => {
    const winY = window.scrollY || document.documentElement.scrollTop || 0;
    const padY = padEl ? padEl.scrollTop || 0 : 0;
    const y = Math.max(winY, padY);
    backBtn.classList.toggle("visible", y > 240 && !appState.isInterviewRunning);
  };
  window.addEventListener("scroll", updateVisibility, { passive: true });
  padEl?.addEventListener("scroll", updateVisibility, { passive: true });
  backBtn.addEventListener("click", () => {
    if (padEl && (padEl.scrollTop || 0) > 0) {
      padEl.scrollTo({ top: 0, behavior: "smooth" });
    }
    window.scrollTo({ top: 0, behavior: "smooth" });
  });
  updateVisibility();
}

async function mountHtmlPartials() {
  const viewsMount = document.getElementById("appViewsMount");
  const modalsMount = document.getElementById("appModalsMount");
  if (!viewsMount || !modalsMount) return;

  const partialUrls = [
    `/partials/auth.html?v=${PARTIAL_VERSION}`,
    `/partials/candidate.html?v=${PARTIAL_VERSION}`,
    `/partials/admin.html?v=${PARTIAL_VERSION}`,
    `/partials/modals.html?v=${PARTIAL_VERSION}`
  ];

  const [authHtml, candHtml, adminHtml, modalsHtml] = await Promise.all(
    partialUrls.map((url) =>
      fetch(url)
        .then((r) => (r.ok ? r.text() : ""))
        .catch(() => "")
    )
  );

  viewsMount.innerHTML = `${authHtml}\n${candHtml}\n${adminHtml}`;
  modalsMount.innerHTML = modalsHtml;
}

function isUserActivelyEditingFormOrModal() {
  const formModalIds = [
    "roleApplicationModalBackdrop",
    "adminDeadlineModalBackdrop",
    "adminTimedScheduleModalBackdrop",
    "adminDeleteRoleConfirmModalBackdrop",
    "adminResetPortalConfirmModalBackdrop",
    "candidateDeleteAccountModalBackdrop"
  ];
  const hasActiveFormModal = formModalIds.some((id) => {
    const el = document.getElementById(id);
    return el && (el.style.display === "flex" || el.style.display === "block");
  });
  if (hasActiveFormModal) return true;

  const activeEl = document.activeElement;
  if (activeEl && ["INPUT", "TEXTAREA", "SELECT"].includes(activeEl.tagName)) {
    return true;
  }
  return false;
}

function wireGlobalShellEvents() {
  document.getElementById("themeToggleBtn")?.addEventListener("click", () => {
    const current = document.documentElement.getAttribute("data-theme") === "light" ? "light" : "dark";
    saveThemePreference(current === "light" ? "dark" : "light");
  });

  // Centralized Settings page controls (Theme cards, Compact Sidebar & Session Privacy)
  document.querySelectorAll("[data-set-theme]").forEach((cardBtn) => {
    cardBtn.addEventListener("click", () => {
      const next = cardBtn.getAttribute("data-set-theme") === "dark" ? "dark" : "light";
      saveThemePreference(next);
      showToast(`Switched to ${next === "dark" ? "Dark" : "Light"} Mode.`);
    });
  });

  ["candSettingsSidebarToggle", "adminSettingsSidebarToggle"].forEach((id) => {
    document.getElementById(id)?.addEventListener("change", (e) => {
      const collapsed = Boolean(e.target.checked);
      try {
        localStorage.setItem("PORTAL_SIDEBAR_COLLAPSED_V8", collapsed ? "1" : "0");
      } catch {}
      applySidebarCollapseState(collapsed);
    });
  });

  document.getElementById("candSettingsRememberToggle")?.addEventListener("change", (e) => {
    appState.rememberMeOnDevice = Boolean(e.target.checked);
    savePortalAuthSession();
    showToast(
      appState.rememberMeOnDevice
        ? "Session will be remembered on this site."
        : "Persistent remembering disabled for future visits."
    );
  });

  document.getElementById("candClearDeviceAccountsBtn")?.addEventListener("click", () => {
    try {
      localStorage.removeItem(DEVICE_ACCOUNTS_KEY);
    } catch {}
    showToast("Cleared saved quick-login accounts on this device.");
  });

  document.getElementById("sidebarCollapseBtn")?.addEventListener("click", () => {
    toggleSidebarCollapsePreference();
  });

  document.getElementById("mobileSidebarMenuBtn")?.addEventListener("click", () => {
    document.getElementById("appRootContainer")?.classList.toggle("mobile-sidebar-open");
  });

  document.getElementById("sidebarMobileBackdrop")?.addEventListener("click", () => {
    document.getElementById("appRootContainer")?.classList.remove("mobile-sidebar-open");
  });

  document.getElementById("sidebarSettingsBtn")?.addEventListener("click", () => {
    if (appState.isInterviewRunning) return;
    if (appState.activePortalRole === "CANDIDATE") navigateToCandidateRoute("settings");
    else if (appState.activePortalRole === "ADMIN") navigateToAdminRoute("security");
  });

  document.getElementById("sidebarSignOutBtn")?.addEventListener("click", signOutPortal);
  document.getElementById("popoverLogoutBtn")?.addEventListener("click", signOutPortal);

  // Top-right circular Profile Avatar Popup & Notification Popover toggle + outside-click close
  const profileBtn = document.getElementById("headerProfileBtn");
  const profilePopover = document.getElementById("headerProfilePopover");
  const notifBtn = document.getElementById("headerNotifBtn");
  const notifPopover = document.getElementById("headerNotifPopover");

  profileBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!profilePopover) return;
    if (notifPopover && notifPopover.style.display === "flex") {
      notifPopover.style.display = "none";
      notifBtn?.setAttribute("aria-expanded", "false");
      appState.isNotifPopoverOpen = false;
    }
    const isOpen = profilePopover.style.display === "block";
    profilePopover.style.display = isOpen ? "none" : "block";
    profileBtn.setAttribute("aria-expanded", String(!isOpen));
  });

  notifBtn?.addEventListener("click", (e) => {
    e.stopPropagation();
    if (!notifPopover) return;
    if (profilePopover && profilePopover.style.display === "block") {
      profilePopover.style.display = "none";
      profileBtn?.setAttribute("aria-expanded", "false");
    }
    const nextOpen = notifPopover.style.display !== "flex";
    notifPopover.style.display = nextOpen ? "flex" : "none";
    notifBtn.setAttribute("aria-expanded", String(nextOpen));
    appState.isNotifPopoverOpen = nextOpen;
    if (nextOpen) {
      renderNotificationCenter();
      if (appState.activePortalRole === "CANDIDATE") {
        refreshCandidateNotificationsNow(true);
      }
    }
  });

  document.getElementById("headerMarkAllReadBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    markAllActiveNotificationsRead();
  });

  document.getElementById("headerOpenInboxBtn")?.addEventListener("click", () => {
    if (notifPopover) notifPopover.style.display = "none";
    notifBtn?.setAttribute("aria-expanded", "false");
    appState.isNotifPopoverOpen = false;
    if (appState.activePortalRole === "CANDIDATE") {
      navigateToCandidateRoute("inbox");
    } else if (appState.activePortalRole === "ADMIN") {
      navigateToAdminRoute("applications");
    }
  });

  const dismissModalBackdrop = (backdropEl) => {
    if (!(backdropEl instanceof HTMLElement)) return;
    if (backdropEl.id === "proctorStrikeOverlayModal" || backdropEl.id === "onboardingSpotlightLayer") return;
    const closeBtn = backdropEl.querySelector(".modal-close-x");
    if (closeBtn instanceof HTMLElement) {
      closeBtn.click();
    } else {
      backdropEl.style.display = "none";
    }
  };

  document.addEventListener("click", (e) => {
    const target = e.target;
    if (profilePopover && profilePopover.style.display === "block" && !target.closest("#headerProfileAnchor")) {
      profilePopover.style.display = "none";
      profileBtn?.setAttribute("aria-expanded", "false");
    }
    if (notifPopover && notifPopover.style.display === "flex" && !target.closest("#headerNotifAnchor")) {
      notifPopover.style.display = "none";
      notifBtn?.setAttribute("aria-expanded", "false");
      appState.isNotifPopoverOpen = false;
    }
    if (target instanceof HTMLElement && target.classList.contains("modal-backdrop")) {
      dismissModalBackdrop(target);
    }
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      if (profilePopover?.style.display === "block") {
        profilePopover.style.display = "none";
        profileBtn?.setAttribute("aria-expanded", "false");
      }
      if (notifPopover?.style.display === "flex") {
        notifPopover.style.display = "none";
        notifBtn?.setAttribute("aria-expanded", "false");
        appState.isNotifPopoverOpen = false;
      }
      const openBackdrops = Array.from(document.querySelectorAll(".modal-backdrop")).filter(
        (el) =>
          el.id !== "proctorStrikeOverlayModal" &&
          el.id !== "onboardingSpotlightLayer" &&
          el.style.display !== "none" &&
          getComputedStyle(el).display !== "none"
      );
      if (openBackdrops.length > 0) {
        openBackdrops.sort(
          (a, b) => (parseInt(getComputedStyle(b).zIndex || "0", 10) || 0) - (parseInt(getComputedStyle(a).zIndex || "0", 10) || 0)
        );
        dismissModalBackdrop(openBackdrops[0]);
      }
    }
  });

  document.getElementById("headerLiveStatusPill")?.addEventListener("click", () => {
    if (appState.activePortalRole === "CANDIDATE") {
      const hasApproved = (appState.portalState?.applications || []).some(
        (a) => appBelongsToCurrentCandidate(a) && a.status === "APPROVED_FOR_INTERVIEW"
      );
      navigateToCandidateRoute(hasApproved ? "interview" : "open-roles");
    } else if (appState.activePortalRole === "ADMIN") {
      navigateToAdminRoute("applications");
    }
  });

  document.getElementById("brandHomeTrigger")?.addEventListener("click", () => {
    if (appState.isInterviewRunning) return;
    if (appState.activePortalRole === "ADMIN") navigateToAdminRoute("dashboard");
    else if (appState.activePortalRole === "CANDIDATE") navigateToCandidateRoute("roles");
  });

  document.getElementById("portalBackBtn")?.addEventListener("click", navigateBackPortal);
  document.getElementById("closeEmailPreviewModalBtn")?.addEventListener("click", closeEmailPreviewModal);
  document.getElementById("closeEmailPreviewFooterBtn")?.addEventListener("click", closeEmailPreviewModal);

  const syncRouteFromLocation = (stateObj = null) => {
    if (appState.isInterviewRunning) return;
    if (appState.onboardingActive) {
      appState.onboardingActive = false;
      stopAllInterviewTimersAndStreams();
      appState.activeInterviewAppId = null;
      appState.activeInterviewRole = null;
    }
    const h = String(window.location.hash || "");
    if (stateObj?.portalRole === "CANDIDATE" && appState.activePortalRole === "CANDIDATE") {
      navigateToCandidateRoute(stateObj.route || "roles", false);
    } else if (stateObj?.portalRole === "ADMIN" && appState.activePortalRole === "ADMIN") {
      navigateToAdminRoute(stateObj.route || "dashboard", false);
    } else if (appState.activePortalRole === "CANDIDATE" && h.startsWith("#/candidate/")) {
      navigateToCandidateRoute(h.slice("#/candidate/".length) || "roles", false);
    } else if (appState.activePortalRole === "ADMIN" && h.startsWith("#/admin/")) {
      navigateToAdminRoute(h.slice("#/admin/".length) || "dashboard", false);
    }
  };

  window.addEventListener("popstate", (e) => syncRouteFromLocation(e.state));
  window.addEventListener("hashchange", () => syncRouteFromLocation(null));

  const performLiveStateSync = async () => {
    if (appState.isInterviewRunning) return;
    const changed = await syncPortalStateFromServerNow((didChange) => {
      if (didChange && !isUserActivelyEditingFormOrModal()) {
        renderEntireApp();
      }
    });
    if (!changed && appState.activePortalRole === "CANDIDATE") {
      refreshCandidateNotificationsNow(true);
    }
  };

  window.addEventListener("focus", performLiveStateSync);
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) performLiveStateSync();
  });

  if (portalSyncBus) {
    portalSyncBus.onmessage = async (event) => {
      if (appState.isInterviewRunning) return;
      if (event.data && event.data.type === "STATE_UPDATED") {
        const raw = localStorage.getItem(STORAGE_KEY_V7);
        if (raw) {
          try {
            appState.portalState = JSON.parse(raw);
            if (!isUserActivelyEditingFormOrModal()) renderEntireApp();
          } catch {}
        }
        performLiveStateSync();
      } else if (event.data && event.data.type === "NOTIFICATIONS_UPDATED") {
        appState.lastCandidateNotifSig = "";
        refreshCandidateNotificationsNow(true);
      } else if (event.data && event.data.type === "PORTAL_HARD_RESET") {
        clearPortalAuthSession();
        signOutPortal();
      } else if (
        event.data &&
        event.data.type === "CANDIDATE_DELETED" &&
        appState.activePortalRole === "CANDIDATE" &&
        event.data.email === appState.currentCandidateEmail
      ) {
        clearPortalAuthSession();
        signOutPortal();
      }
    };
  }

  window.addEventListener("storage", (e) => {
    if (e.key === STORAGE_KEY_V7 && e.newValue) {
      if (appState.isInterviewRunning) return;
      try {
        appState.portalState = JSON.parse(e.newValue);
        if (!isUserActivelyEditingFormOrModal()) renderEntireApp();
      } catch {}
    }
  });

  setInterval(() => {
    if (!document.hidden) performLiveStateSync();
  }, 5000);

  let lastAccessWindowSig = "";
  if (appState.globalDeadlineTickerId) clearInterval(appState.globalDeadlineTickerId);
  appState.globalDeadlineTickerId = setInterval(() => {
    const expired = checkAndProcessExpiredRoleDeadlines();
    if (
      !expired &&
      appState.activePortalRole === "CANDIDATE" &&
      !appState.isInterviewRunning &&
      !appState.onboardingActive &&
      appState.portalState?.applications
    ) {
      const roles = appState.portalState.roles || [];
      const candApps = appState.portalState.applications.filter(
        (a) => appBelongsToCurrentCandidate(a) && a.status === "APPROVED_FOR_INTERVIEW"
      );
      const nextSig = candApps
        .map((a) => {
          const r = roles.find((x) => x.id === a.roleId);
          return `${a.id}:${evaluateInterviewAccessWindow(a, r).state}`;
        })
        .join("|");
      if (lastAccessWindowSig && nextSig !== lastAccessWindowSig && !isUserActivelyEditingFormOrModal()) {
        lastAccessWindowSig = nextSig;
        renderEntireApp();
        return;
      }
      lastAccessWindowSig = nextSig;
    }
    if (!expired) {
      document.querySelectorAll(".live-role-countdown").forEach((el) => {
        const iso = el.getAttribute("data-deadline");
        if (iso) el.textContent = formatCountdownRemaining(iso);
      });
    }
  }, 1000);
}

window.addEventListener("beforeunload", () => {
  savePortalAuthSession();
});

window.addEventListener("DOMContentLoaded", async () => {
  try {
    installGlobalErrorBoundary();
    setupFooterAndBackToTop();
    restoreThemePreference();
    restoreSidebarCollapsePreference();

    const makeLazyAdminRenderer = (fnName, expectedRoute) => () => {
      if (cachedAdminMod && typeof cachedAdminMod[fnName] === "function") {
        cachedAdminMod[fnName]();
        return;
      }
      ensureAdminModule()
        .then((mod) => {
          if (appState.activePortalRole === "ADMIN" && (!expectedRoute || appState.activeAdminRoute === expectedRoute)) {
            mod[fnName]?.();
          }
        })
        .catch((err) => showPortalErrorBanner(err?.message || "Failed to load Administrator module."));
    };

    registerRouteRenderers({
      renderAuthPortalView,
      resetAuthRoleSlide: () => setAuthRoleSlide("candidate"),
      openQuickProfileModal,
      renderCandidateRolesView,
      renderCandidateApplicationsView,
      renderCandidateOpenRolesView,
      renderCandidateInboxView,
      renderCandidateInterviewStudioView: () => {
        if (cachedInterviewMod?.renderCandidateInterviewStudioView) {
          cachedInterviewMod.renderCandidateInterviewStudioView();
          return;
        }
        ensureInterviewModule()
          .then((mod) => {
            if (appState.activePortalRole === "CANDIDATE" && appState.activeCandidateRoute === "interview") {
              mod.renderCandidateInterviewStudioView();
            }
          })
          .catch((err) => showPortalErrorBanner(err?.message || "Failed to load Interview Studio module."));
      },
      renderCandidateResultsView,
      renderCandidateProfileView,
      renderCandidateSettingsView,
      renderNotificationCenter,
      maybeOfferGuidedTour,
      renderAdminDashboardView: makeLazyAdminRenderer("renderAdminDashboardView", "dashboard"),
      renderAdminActiveRolesView: makeLazyAdminRenderer("renderAdminActiveRolesView", "active-roles"),
      renderAdminApplicationsView: makeLazyAdminRenderer("renderAdminApplicationsView", "applications"),
      renderAdminCompletedRolesView: makeLazyAdminRenderer("renderAdminCompletedRolesView", "completed-roles"),
      renderAdminReportsView: makeLazyAdminRenderer("renderAdminReportsView", "reports"),
      renderAdminSecurityView: makeLazyAdminRenderer("renderAdminSecurityView", "security")
    });
    registerInterviewCleanup(() => {
      cachedInterviewMod?.stopAllInterviewTimersAndStreams?.();
    });
    registerOnboardingLauncher(async (appObj, roleObj) => {
      const mod = await ensureInterviewModule();
      return mod.beginOnboardingForVerifiedApplication(appObj, roleObj);
    });

    await mountHtmlPartials();
    syncSettingsControlsDom();

    hydrateCachedPortalState();
    restorePortalAuthSession();

    wireGlobalShellEvents();
    wireAuthEvents();
    wireCandidateEvents();
    wireGuidedTourEvents();

    if (appState.activePortalRole === "ADMIN") {
      await ensureAdminModule();
    } else if (appState.activePortalRole === "CANDIDATE" && appState.activeCandidateRoute === "interview") {
      await ensureInterviewModule();
    }

    // Render auth or cached workspace immediately instead of holding "Restoring..." while backend connects
    renderEntireApp();

    await initPortalDatabase();
    restorePortalAuthSession();
    initGoogleIdentityServicesIfConfigured();

    if (appState.activePortalRole === "ADMIN") {
      await ensureAdminModule();
    } else if (appState.activePortalRole === "CANDIDATE" && appState.activeCandidateRoute === "interview") {
      await ensureInterviewModule();
    }

    try {
      const sp = new URLSearchParams(window.location.search || "");
      const verifiedFlag = sp.get("verified");
      const verifiedEmail = sp.get("verified_email");
      if (verifiedFlag === "1" && verifiedEmail) {
        window.history.replaceState({}, "", window.location.pathname + (window.location.hash || ""));
        await handleVerifiedEmailRedirectLogin(verifiedEmail);
        return;
      }
    } catch {}

    if (!isUserActivelyEditingFormOrModal()) {
      renderEntireApp();
    }
  } catch (err) {
    console.error("[Portal Boot Error]", err);
    try {
      renderEntireApp();
    } catch {
      const loader = document.getElementById("appBootLoader");
      if (loader) loader.style.display = "none";
      const authView = document.getElementById("authPortalView");
      if (authView) authView.style.display = "block";
    }
  }
});
