/* ==========================================================================
   Candidate Views: Roles, Applications, Notifications, Results & Profile
   ========================================================================== */

import { callBackendApi, savePortalDatabase, sendLifecycleEmail } from "./api.js";
import { STORAGE_KEY_V7, apiUrl } from "./config.js";
import {
  navigateToAdminRoute,
  navigateToCandidateRoute,
  renderEntireApp,
  signOutPortal
} from "./router.js";
import {
  appBelongsToCurrentCandidate,
  appState,
  clearPortalAuthSession,
  getActiveCandidateObject,
  getAutoResumeMinFit,
  getPassScoreCutoff,
  getReadNotificationIds,
  isAutomaticMode,
  markAllNotificationsAsRead,
  markNotificationAsRead,
  portalSyncBus,
  removeDeviceRememberedAccount,
  resolveCandidateAvatarPhotoUrl,
  saveDeviceRememberedAccount,
  savePortalAuthSession,
  syncSettingsControlsDom
} from "./state.js";
import {
  compressPhotoTo160Jpeg,
  computeNameInitials,
  copyTextToClipboard,
  createAvatarSvgDataUrl,
  debounce,
  escapeHtml,
  evaluateInterviewAccessWindow,
  formatCountdownRemaining,
  openEmailPreviewModal,
  sanitizeImageUrl,
  showToast
} from "./utils.js";

let beginOnboardingCb = () => {};
export function registerOnboardingLauncher(fn) {
  if (typeof fn === "function") beginOnboardingCb = fn;
}

function getNotificationStableId(m) {
  return String(
    m?.id || `${m?.eventType || "MSG"}_${m?.timestamp || ""}_${m?.previewHtmlFile || m?.subject || ""}`
  );
}

function buildAdminNotificationFeed() {
  const apps = appState.portalState?.applications || [];
  const actionable = apps.filter((a) =>
    [
      "PENDING_ADMIN_VERIFICATION",
      "IDENTITY_REVIEW_REQUIRED",
      "ATTEMPT_COMPLETED",
      "ATTEMPT_FLAGGED"
    ].includes(a.status)
  );
  return actionable
    .slice()
    .sort((a, b) => new Date(b.appliedAt || 0).getTime() - new Date(a.appliedAt || 0).getTime())
    .slice(0, 14)
    .map((app) => {
      const isPending = app.status === "PENDING_ADMIN_VERIFICATION" || app.status === "IDENTITY_REVIEW_REQUIRED";
      return {
        id: `admin_app_${app.id}_${app.status}`,
        title: isPending
          ? `Verification needed: ${app.candidateName || app.candidateEmail}`
          : `Interview recorded: ${app.candidateName || app.candidateEmail}`,
        meta: `${app.roleTitle || "Open Role"}${app.appliedAt ? ` • ${new Date(app.appliedAt).toLocaleDateString()}` : ""}`,
        targetRoute: isPending ? "applications" : "reports"
      };
    });
}

export function renderNotificationCenter() {
  const badgeEl = document.getElementById("headerNotifBadge");
  const listEl = document.getElementById("headerNotifList");
  const subLabelEl = document.getElementById("headerNotifSubLabel");
  const markReadBtn = document.getElementById("headerMarkAllReadBtn");
  const footerBtn = document.getElementById("headerOpenInboxBtn");
  const readSet = new Set(getReadNotificationIds());

  if (appState.activePortalRole === "ADMIN") {
    const feed = buildAdminNotificationFeed();
    appState.adminNotificationsCache = feed;
    const unreadFeed = feed.filter((item) => !readSet.has(item.id));
    const unreadCount = unreadFeed.length;

    if (badgeEl) {
      badgeEl.textContent = String(unreadCount);
      badgeEl.style.display = unreadCount > 0 ? "flex" : "none";
    }
    if (markReadBtn) {
      markReadBtn.style.display = unreadCount > 0 ? "inline-flex" : "none";
    }
    if (subLabelEl) {
      subLabelEl.textContent = unreadCount > 0 ? `${unreadCount} unread` : "No reminders yet";
    }
    if (footerBtn) footerBtn.textContent = "Open Verification Queue →";

    if (listEl) {
      if (unreadFeed.length === 0) {
        listEl.innerHTML = `<div class="notif-empty-state">No reminders yet.</div>`;
      } else {
        listEl.innerHTML = unreadFeed
          .map((item) => {
            return `
              <button type="button" class="notif-pop-item unread" data-admin-notif-id="${escapeHtml(item.id)}" data-admin-notif-route="${escapeHtml(item.targetRoute || "applications")}">
                <span class="notif-unread-dot active" aria-hidden="true"></span>
                <div class="notif-pop-copy">
                  <div class="notif-pop-title">${escapeHtml(item.title)}</div>
                  <div class="notif-pop-meta">${escapeHtml(item.meta)}</div>
                </div>
              </button>
            `;
          })
          .join("");

        listEl.querySelectorAll("[data-admin-notif-id]").forEach((row) => {
          row.addEventListener("click", () => {
            const nid = row.getAttribute("data-admin-notif-id");
            const targetRoute = row.getAttribute("data-admin-notif-route") || "applications";
            if (nid) markNotificationAsRead(nid);
            const notifPop = document.getElementById("headerNotifPopover");
            const notifBtn = document.getElementById("headerNotifBtn");
            if (notifPop) notifPop.style.display = "none";
            if (notifBtn) notifBtn.setAttribute("aria-expanded", "false");
            appState.isNotifPopoverOpen = false;
            renderNotificationCenter();
            navigateToAdminRoute(targetRoute);
          });
        });
      }
    }
    return;
  }

  if (appState.activePortalRole === "CANDIDATE") {
    const items = appState.candidateNotificationsCache || [];
    const unreadItems = items.filter((m) => !readSet.has(getNotificationStableId(m)));
    const unreadCount = unreadItems.length;

    if (badgeEl) {
      badgeEl.textContent = String(unreadCount);
      badgeEl.style.display = unreadCount > 0 ? "flex" : "none";
    }
    if (markReadBtn) {
      markReadBtn.style.display = unreadCount > 0 ? "inline-flex" : "none";
    }
    if (subLabelEl) {
      subLabelEl.textContent = unreadCount > 0 ? `${unreadCount} unread` : "No reminders yet";
    }
    if (footerBtn) footerBtn.textContent = "Open Full Inbox →";

    if (listEl) {
      if (unreadItems.length === 0) {
        listEl.innerHTML = `<div class="notif-empty-state">No reminders yet.</div>`;
      } else {
        const previewSlice = unreadItems.slice(0, 12);
        listEl.innerHTML = previewSlice
          .map((m, idx) => {
            const when = m.timestamp ? new Date(m.timestamp).toLocaleDateString() : "";
            return `
              <button type="button" class="notif-pop-item unread" data-cand-notif-idx="${idx}">
                <span class="notif-unread-dot active" aria-hidden="true"></span>
                <div class="notif-pop-copy">
                  <div class="notif-pop-title">${escapeHtml(m.subject || "Official Notification")}</div>
                  <div class="notif-pop-meta">${escapeHtml(m.recipient || "")}${when ? ` • ${escapeHtml(when)}` : ""}</div>
                </div>
              </button>
            `;
          })
          .join("");

        listEl.querySelectorAll("[data-cand-notif-idx]").forEach((row) => {
          row.addEventListener("click", () => {
            const m = previewSlice[Number(row.getAttribute("data-cand-notif-idx"))];
            if (!m) return;
            markNotificationAsRead(getNotificationStableId(m));
            const notifPop = document.getElementById("headerNotifPopover");
            const notifBtn = document.getElementById("headerNotifBtn");
            if (notifPop) notifPop.style.display = "none";
            if (notifBtn) notifBtn.setAttribute("aria-expanded", "false");
            appState.isNotifPopoverOpen = false;
            renderNotificationCenter();
            if (appState.activeCandidateRoute === "inbox") {
              appState.lastCandidateNotifSig = "";
              renderCandidateInboxView();
            }
            const previewUrl = apiUrl(`/api/email/preview/${encodeURIComponent(m.previewHtmlFile || "")}`);
            openEmailPreviewModal(
              previewUrl,
              m.subject || "Placement Notification",
              `Recipient: ${m.recipient || ""}`
            );
          });
        });
      }
    }
  }
}

export function markAllActiveNotificationsRead() {
  if (appState.activePortalRole === "ADMIN") {
    const ids = (appState.adminNotificationsCache || []).map((x) => x.id);
    markAllNotificationsAsRead(ids);
  } else if (appState.activePortalRole === "CANDIDATE") {
    const ids = (appState.candidateNotificationsCache || []).map(getNotificationStableId);
    markAllNotificationsAsRead(ids);
    if (appState.activeCandidateRoute === "inbox") {
      appState.lastCandidateNotifSig = "";
      renderCandidateInboxView();
    }
  }
  renderNotificationCenter();
  showToast("All notifications marked as read.");
}

export async function refreshCandidateNotificationsNow(silent = true) {
  if (appState.activePortalRole !== "CANDIDATE" || !appState.currentCandidateEmail || appState.isInterviewRunning) {
    return;
  }
  const cand = getActiveCandidateObject();
  if (!cand) return;
  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  await renderCandidateNotificationsWidget(cand, myApps, silent);
}

export async function renderCandidateNotificationsWidget(cand, myApps, silent = false) {
  const container = document.getElementById("candidateNotificationsList");
  const refreshBtn = document.getElementById("refreshCandidateNotificationsBtn");
  if (!cand) return;
  if (appState.candidateNotifFetchInFlight && silent) return;

  const emailSet = new Set();
  if (cand.email && cand.email.includes("@")) emailSet.add(cand.email.trim().toLowerCase());
  (myApps || []).forEach((a) => {
    if (a.candidateEmail && a.candidateEmail.includes("@")) {
      emailSet.add(a.candidateEmail.trim().toLowerCase());
    }
  });
  const emailsParam = Array.from(emailSet).join(",");
  if (!emailsParam) {
    appState.lastCandidateNotifSig = "__NO_APPS__";
    appState.candidateNotificationsCache = [];
    renderNotificationCenter();
    if (container) {
      container.innerHTML = `<div style="font-size:12.5px;color:var(--text-muted);padding:16px;border-radius:12px;background:var(--bg-card);border:1px solid var(--border-subtle);">Apply for an open role first to receive official placement emails and previews here.</div>`;
    }
    return;
  }

  // Keep existing rendered rows untouched while refreshing so table height/ratios NEVER jump!
  if (!silent && refreshBtn) {
    refreshBtn.disabled = true;
    refreshBtn.textContent = "Refreshing...";
  }

  appState.candidateNotifFetchInFlight = true;
  let data = null;
  try {
    data = await callBackendApi(
      `/api/candidate/notifications?emails=${encodeURIComponent(emailsParam)}&_t=${Date.now()}`
    );
  } finally {
    appState.candidateNotifFetchInFlight = false;
    if (!silent && refreshBtn) {
      refreshBtn.disabled = false;
      refreshBtn.textContent = "Refresh";
    }
  }
  if (!data) return;

  const items = (data?.notifications || []).filter((m) => m?.eventType !== "EMAIL_VERIFICATION");
  appState.candidateNotificationsCache = items;
  renderNotificationCenter();

  const readSet = new Set(getReadNotificationIds());
  const nextSig = JSON.stringify(
    items.map((x) => `${getNotificationStableId(x)}|${readSet.has(getNotificationStableId(x)) ? "R" : "U"}|${x.status || ""}|${x.timestamp || ""}`)
  );
  if (!container) return;
  if (silent && nextSig === appState.lastCandidateNotifSig && container.children.length > 0) {
    return;
  }
  appState.lastCandidateNotifSig = nextSig;

  if (items.length === 0) {
    container.innerHTML = `
      <div style="font-size:12.5px;color:var(--text-muted);padding:16px;border-radius:12px;background:var(--bg-card);border:1px solid var(--border-subtle);">
        No official placement emails yet. Confirmations, approvals, cutoff deadlines, and result announcements appear here once triggered.
      </div>
    `;
    return;
  }

  const eventLabelMap = {
    WELCOME_REGISTRATION: "Welcome Member",
    IDENTITY_REVIEW_REQUIRED: "Re-Verification",
    STAGE1_BELOW_CUTOFF: "Screening Below Cutoff",
    APPLICATION_SUBMITTED: "Application Received",
    APPLICATION_APPROVED: "Application Approved",
    INTERVIEW_DEADLINE_SET: "Deadline Set",
    INTERVIEW_COMPLETED: "Responses Recorded",
    RESULTS_RELEASED: "Results Released"
  };

  container.innerHTML = items
    .map((m, idx) => {
      const nid = getNotificationStableId(m);
      const unread = !readSet.has(nid);
      const isDelivered = [
        "SENT_VIA_BREVO_API",
        "SENT_VIA_SMTP_RELAY",
        "SENT_VIA_GMAIL_SMTP"
      ].includes(m.status);
      const isWelcome = m.status === "SYSTEM_WELCOME";
      const isError = String(m.status || "").includes("ERROR");
      const badgeCls = isDelivered || isWelcome ? "emerald" : isError ? "danger" : "amber";
      const badgeText = isWelcome
        ? "Verified Member"
        : isDelivered
        ? m.provider === "gmail"
          ? "Sent via Gmail"
          : "Dispatched (Check Inbox/Spam)"
        : isError
        ? "Email Error"
        : "Preview Only";
      const tooltipNote = m.error ? `title="${escapeHtml(m.error)}"` : isDelivered ? `title="Dispatched to ${escapeHtml(m.recipient || "")} via ${escapeHtml(m.provider || "relay")}"` : "";
      const when = m.timestamp ? new Date(m.timestamp).toLocaleString() : "";
      return `
        <div class="inbox-row-grid open-cand-email-row" data-idx="${idx}" style="cursor:pointer;${unread ? "border-color: var(--border-hover); background: var(--bg-card);" : "opacity: 0.9;"}">
          <div style="display:flex;align-items:center;gap:8px;">
            <span class="notif-unread-dot ${unread ? "active" : "read"}" aria-hidden="true"></span>
            <span class="chip violet" style="font-size:10.5px;">${escapeHtml(eventLabelMap[m.eventType] || m.eventType)}</span>
          </div>
          <div style="min-width:0;">
            <strong style="font-size:13px;font-weight:${unread ? "700" : "600"};display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(m.subject || "Official Update")}</strong>
            <div style="font-size:11.5px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
              ${when ? escapeHtml(when) : escapeHtml(m.recipient || "")}
            </div>
          </div>
          <div>
            <span class="chip ${badgeCls}" ${tooltipNote} style="font-size:10.5px;">${badgeText}</span>
          </div>
          <div style="text-align:right;">
            <button
              type="button"
              class="btn btn-primary btn-sm open-cand-email-preview-btn"
              data-idx="${idx}"
            >
              Open
            </button>
          </div>
        </div>
      `;
    })
    .join("");

  const openItemPreview = (idx) => {
    const m = items[idx];
    if (!m) return;
    markNotificationAsRead(getNotificationStableId(m));
    renderNotificationCenter();
    appState.lastCandidateNotifSig = "";
    renderCandidateNotificationsWidget(cand, myApps, true);
    const previewUrl = m.previewHtmlFile
      ? apiUrl(`/api/email/preview/${encodeURIComponent(m.previewHtmlFile)}`)
      : "";
    openEmailPreviewModal(
      previewUrl,
      m.subject || "Placement Notification",
      `Recipient: ${m.recipient || ""}`,
      m.htmlContent || ""
    );
  };

  container.querySelectorAll(".open-cand-email-preview-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openItemPreview(Number(btn.getAttribute("data-idx")));
    });
  });

  container.querySelectorAll(".open-cand-email-row").forEach((row) => {
    row.addEventListener("click", () => {
      openItemPreview(Number(row.getAttribute("data-idx")));
    });
  });
}

const CARD_TILE_VARIANTS = ["pink", "indigo", "mint", "amber", "sky"];

export function openQuickProfileModal() {
  const cand = getActiveCandidateObject();
  if (!cand) return;
  const modal = document.getElementById("quickProfileModalBackdrop");
  const body = document.getElementById("quickProfileModalBody");
  const titleEl = document.getElementById("quickProfileModalTitle");
  if (!modal || !body) return;

  const displayName = (cand.fullName || "").trim() || cand.email.split("@")[0];
  const displayEmail = (cand.profileEmail || cand.email || "").trim();
  const initials = computeNameInitials(displayName, cand.email);
  const photoUrl = resolveCandidateAvatarPhotoUrl(cand);
  const myApps = (appState.portalState?.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  const approvedCount = myApps.filter((a) => a.status === "APPROVED_FOR_INTERVIEW").length;
  const completedCount = myApps.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  ).length;
  const filledFields = [
    cand.fullName,
    cand.mobile,
    cand.address,
    cand.college,
    cand.branch,
    cand.skills
  ].filter((v) => String(v || "").trim().length > 0).length;
  const pct = Math.round((filledFields / 6) * 100);

  if (titleEl) titleEl.textContent = displayName;
  body.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;padding:12px;border-radius:14px;background:var(--bg-elevated);border:1px solid var(--border-subtle);">
      <div class="profile-avatar-lg chooser-avatar" style="width:62px;height:62px;font-size:20px;background:${escapeHtml(cand.avatarColor || "#4f46e5")};flex-shrink:0;">
        ${photoUrl ? `<img src="${photoUrl}" alt="${escapeHtml(displayName)}" style="width:100%;height:100%;object-fit:cover;" />` : escapeHtml(initials)}
      </div>
      <div style="min-width:0;flex:1;">
        <div style="font-size:15.5px;font-weight:700;color:var(--text-main);">${escapeHtml(displayName)}</div>
        <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(displayEmail)}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
          <span class="chip violet">${myApps.length} Applied</span>
          <span class="chip emerald">${approvedCount} Approved</span>
          <span class="chip amber">${completedCount} Completed</span>
        </div>
      </div>
    </div>

    <div class="ui-progress-wrapper" style="margin-top:12px;padding:12px 14px;">
      <div class="ui-progress-labels">
        <span>Profile Completeness</span>
        <strong>${pct}%</strong>
      </div>
      <div class="ui-progress-track" style="height:7px;">
        <div class="ui-progress-fill" style="width:${pct}%;"></div>
      </div>
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:12px;font-size:12.5px;">
      <div class="hash-audit-item" style="padding:10px 12px;">
        <div style="font-size:10.5px;color:var(--text-dim);font-weight:700;text-transform:uppercase;">College</div>
        <div style="margin-top:2px;font-weight:600;">${escapeHtml(cand.college || "Not added yet")}</div>
      </div>
      <div class="hash-audit-item" style="padding:10px 12px;">
        <div style="font-size:10.5px;color:var(--text-dim);font-weight:700;text-transform:uppercase;">Degree &amp; Year</div>
        <div style="margin-top:2px;font-weight:600;">${escapeHtml(cand.branch || "Not set")} (${escapeHtml(cand.gradYear || "2026")})</div>
      </div>
      <div class="hash-audit-item" style="grid-column:1 / -1;padding:10px 12px;">
        <div style="font-size:10.5px;color:var(--text-dim);font-weight:700;text-transform:uppercase;">Technical Skills</div>
        <div style="margin-top:2px;">${escapeHtml(cand.skills || "Add your skills inside Full Profile for better AI role alignment.")}</div>
      </div>
    </div>
  `;
  modal.style.display = "flex";
}

export function isRoleOneTimePolicy(role) {
  return String(role?.attemptPolicy || "ONE_TIME").trim().toUpperCase() === "ONE_TIME";
}

export function getRoleAttemptStatusForCandidate(role, myApps = []) {
  const roleApps = (myApps || [])
    .filter((a) => a.roleId === role?.id)
    .sort((a, b) => Date.parse(b.submittedAtIso || 0) - Date.parse(a.submittedAtIso || 0));
  const activeApp = roleApps.find((a) =>
    ["APPROVED_FOR_INTERVIEW", "PENDING_ADMIN_VERIFICATION", "IDENTITY_REVIEW_REQUIRED"].includes(a.status)
  );
  const oneTime = isRoleOneTimePolicy(role);
  const canApply = oneTime ? roleApps.length === 0 : !activeApp;
  return {
    oneTime,
    roleApps,
    attemptCount: roleApps.length,
    activeApp: activeApp || null,
    latestApp: roleApps[0] || null,
    canApply
  };
}

function isAppResultReleased(app, role) {
  return Boolean(app?.resultsReleasedAuto) || role?.status === "COMPLETED_RESULTS_RELEASED";
}

function computeCandidateAttemptIndexMap(apps = []) {
  const counts = {};
  const map = {};
  const chrono = apps
    .slice()
    .sort((a, b) => Date.parse(a.submittedAtIso || 0) - Date.parse(b.submittedAtIso || 0));
  chrono.forEach((a) => {
    const rid = a.roleId || "_";
    counts[rid] = (counts[rid] || 0) + 1;
    map[a.id] = counts[rid];
  });
  return map;
}

export function openQuickRoleDetailModal(roleId) {
  const role = (appState.portalState?.roles || []).find((r) => r.id === roleId);
  const cand = getActiveCandidateObject();
  if (!role || !cand) return;

  const modal = document.getElementById("quickRoleDetailModalBackdrop");
  const catEl = document.getElementById("quickRoleModalCategory");
  const titleEl = document.getElementById("quickRoleModalTitle");
  const bodyEl = document.getElementById("quickRoleModalBody");
  const actionBtn = document.getElementById("quickRolePrimaryActionBtn");
  if (!modal || !bodyEl) return;

  const myApps = (appState.portalState?.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  const att = getRoleAttemptStatusForCandidate(role, myApps);
  const minFit = getAutoResumeMinFit();
  const passCut = getPassScoreCutoff();

  if (catEl) {
    catEl.textContent = `${role.category} • ${role.level} • ${att.oneTime ? "One-Time Attempt" : "Unlimited Retakes"}`;
  }
  if (titleEl) titleEl.textContent = role.title;

  const ratioMap = {
    Beginner: "70% Resume Projects / 30% Core Role Topics",
    Medium: "50% Resume Projects / 50% Core Role Topics",
    Advanced: "30% Resume Projects / 70% Deep Technical Topics"
  };

  bodyEl.innerHTML = `
    <p style="font-size:13.5px;color:var(--text-base);line-height:1.55;">${escapeHtml(role.description)}</p>

    <div style="display:flex;flex-wrap:wrap;gap:6px;margin-top:12px;">
      <span class="chip ${att.oneTime ? "amber" : "emerald"}">${att.oneTime ? "One-Time Attempt Only" : `Unlimited Retakes (${att.attemptCount} applied)`}</span>
      ${(role.skills || []).map((s) => `<span class="chip violet">${escapeHtml(s)}</span>`).join("")}
    </div>

    <div style="display:grid;grid-template-columns:1fr 1fr;gap:10px;margin-top:14px;">
      <div class="hash-audit-item" style="padding:10px 12px;">
        <div style="font-size:10.5px;color:var(--text-dim);font-weight:700;text-transform:uppercase;">AI Interview Focus</div>
        <div style="margin-top:3px;font-weight:600;">${escapeHtml(ratioMap[role.level] || "Adaptive Evaluation")}</div>
      </div>
      <div class="hash-audit-item" style="padding:10px 12px;">
        <div style="font-size:10.5px;color:var(--text-dim);font-weight:700;text-transform:uppercase;">Format &amp; Length</div>
        <div style="margin-top:3px;font-weight:600;">${role.level === "Beginner" ? "8–10 Qs Foundational" : role.level === "Advanced" ? "12–15 Qs Comprehensive" : "10–12 Qs Standard"} AI Track${role.includeCoding ? " + Coding Challenge" : ""}</div>
      </div>
    </div>
  `;

  if (actionBtn) {
    if (att.activeApp?.status === "APPROVED_FOR_INTERVIEW") {
      actionBtn.textContent = "Start Interview →";
      actionBtn.onclick = () => {
        modal.style.display = "none";
        beginOnboardingCb(att.activeApp.id);
      };
    } else if (att.canApply && role.status === "OPEN_FOR_APPLICATIONS") {
      actionBtn.textContent = att.attemptCount > 0 ? "Apply Again / Retake →" : "Apply Now →";
      actionBtn.onclick = () => {
        modal.style.display = "none";
        openRoleApplicationModal(role.id);
      };
    } else {
      actionBtn.textContent = `View My Applications (${att.attemptCount})`;
      actionBtn.onclick = () => {
        modal.style.display = "none";
        navigateToCandidateRoute("applications");
      };
    }
  }
  modal.style.display = "flex";
}

function renderCandidateRightRail(cand, myApps, openRoles) {
  const stepperEl = document.getElementById("candQuestStepper");
  const summaryEl = document.getElementById("candQuestSummaryText");
  const bannerTitle = document.getElementById("railActionBannerTitle");
  const bannerDesc = document.getElementById("railActionBannerDesc");
  const primaryBtn = document.getElementById("railPrimaryActionBtn");
  const deadlinesList = document.getElementById("candDeadlinesRailList");
  const openChip = document.getElementById("railOpenCountChip");

  const hasProfile = Boolean((cand.college || "").trim() && (cand.skills || "").trim());
  const hasApplied = myApps.length > 0;
  const hasApproved = myApps.some(
    (a) =>
      a.status === "APPROVED_FOR_INTERVIEW" ||
      a.status === "ATTEMPT_COMPLETED" ||
      a.status === "ATTEMPT_FLAGGED"
  );
  const hasInterviewed = myApps.some(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  );
  const hasEvaluated = myApps.some((a) => {
    const r = (appState.portalState?.roles || []).find((x) => x.id === a.roleId);
    return (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED") && isAppResultReleased(a, r);
  });

  const milestones = [
    { label: "Profile", done: hasProfile },
    { label: "Applied", done: hasApplied },
    { label: "Verified", done: hasApproved },
    { label: "Interview", done: hasInterviewed },
    { label: "Results", done: hasEvaluated }
  ];
  const firstPendingIdx = milestones.findIndex((m) => !m.done);

  if (stepperEl) {
    stepperEl.innerHTML = milestones
      .map((m, idx) => {
        const cls = m.done ? "done" : idx === firstPendingIdx ? "current" : "";
        return `
          <div class="quest-step-node ${cls}">
            <div class="quest-node-circle">${m.done ? "&#10003;" : idx + 1}</div>
            <span class="quest-node-label">${m.label}</span>
          </div>
        `;
      })
      .join("");
  }

  const readyNowApp = myApps.find((a) => {
    const r = (appState.portalState?.roles || []).find((x) => x.id === a.roleId);
    return evaluateInterviewAccessWindow(a, r).allowed;
  });
  const upcomingTimedApp = !readyNowApp
    ? myApps.find((a) => {
        const r = (appState.portalState?.roles || []).find((x) => x.id === a.roleId);
        return evaluateInterviewAccessWindow(a, r).state === "BEFORE_WINDOW";
      })
    : null;

  if (summaryEl) {
    if (readyNowApp) {
      summaryEl.textContent = "Your identity is approved — launch your guided AI interview whenever ready.";
    } else if (upcomingTimedApp) {
      summaryEl.textContent = "Your timed assessment ticket is issued and will unlock automatically at start time.";
    } else if (hasEvaluated) {
      summaryEl.textContent = "Official evaluation scores are available under My Results.";
    } else {
      summaryEl.textContent = "Track each placement stage from application verification through final results.";
    }
  }

  if (bannerTitle && bannerDesc && primaryBtn) {
    if (readyNowApp) {
      const rObj = (appState.portalState?.roles || []).find((x) => x.id === readyNowApp.roleId);
      const win = evaluateInterviewAccessWindow(readyNowApp, rObj);
      bannerTitle.textContent = "Interview Unlocked!";
      bannerDesc.textContent =
        win.mode === "TIMED" && win.endIso
          ? `Active ticket until ${new Date(win.endIso).toLocaleString()}.`
          : "Your application is verified and ready in the Interview Studio.";
      primaryBtn.disabled = false;
      primaryBtn.textContent = "Start Interview →";
      primaryBtn.onclick = () => beginOnboardingCb(readyNowApp.id);
    } else if (upcomingTimedApp) {
      const rObj = (appState.portalState?.roles || []).find((x) => x.id === upcomingTimedApp.roleId);
      const win = evaluateInterviewAccessWindow(upcomingTimedApp, rObj);
      bannerTitle.textContent = "Timed Ticket Scheduled";
      bannerDesc.textContent = `Activates at ${win.startIso ? new Date(win.startIso).toLocaleString() : "scheduled start"}.`;
      primaryBtn.disabled = true;
      primaryBtn.textContent = "Locked Until Start Time";
      primaryBtn.onclick = null;
    } else if (!hasProfile) {
      bannerTitle.textContent = "Keep Portfolio Ready";
      bannerDesc.textContent = "Use your top-right Profile menu anytime to add skills & photo.";
      primaryBtn.disabled = false;
      primaryBtn.textContent = "Open Profile";
      primaryBtn.onclick = () => navigateToCandidateRoute("profile");
    } else {
      bannerTitle.textContent = `${openRoles.length} Open Role${openRoles.length === 1 ? "" : "s"}`;
      bannerDesc.textContent = "Browse open placement roles and inspect difficulty breakdown before applying.";
      primaryBtn.disabled = false;
      primaryBtn.textContent = "Explore Open Roles";
      primaryBtn.onclick = () => navigateToCandidateRoute("open-roles");
    }
  }

  if (openChip) openChip.textContent = `${openRoles.length} Open`;

  if (deadlinesList) {
    const countdownItems = myApps
      .map((app) => {
        const role = (appState.portalState?.roles || []).find((r) => r.id === app.roleId);
        return { app, role, win: evaluateInterviewAccessWindow(app, role) };
      })
      .filter((x) => x.role && (x.role.deadlineIso || x.app.scheduledSlot?.displayLabel || x.role.timedStartIso));

    if (countdownItems.length === 0) {
      deadlinesList.innerHTML = `<div style="font-size:12px;color:var(--text-muted);line-height:1.45;">No active deadlines or interview slots yet. Apply to an open role to track cutoff countdowns here.</div>`;
    } else {
      deadlinesList.innerHTML = countdownItems
        .slice(0, 4)
        .map(
          ({ app, role, win }) => `
            <div style="padding:10px 11px;border-radius:11px;background:var(--bg-elevated);border:1px solid var(--border-subtle);font-size:12px;">
              <div style="font-weight:700;color:var(--text-main);">${escapeHtml(role.title)}</div>
              ${
                app.scheduledSlot?.displayLabel
                  ? `<div style="color:var(--emerald);margin-top:3px;">Ticket: <strong>${escapeHtml(app.scheduledSlot.displayLabel)}</strong></div>`
                  : ""
              }
              ${
                win.state === "BEFORE_WINDOW" && win.startIso
                  ? `<div style="color:var(--accent);margin-top:3px;">Opens in: <strong class="live-role-countdown" data-deadline="${escapeHtml(win.startIso)}">${escapeHtml(formatCountdownRemaining(win.startIso))}</strong></div>`
                  : win.mode === "TIMED" && win.state === "OPEN" && win.endIso
                  ? `<div style="color:var(--amber);margin-top:3px;">Closes in: <strong class="live-role-countdown" data-deadline="${escapeHtml(win.endIso)}">${escapeHtml(formatCountdownRemaining(win.endIso))}</strong></div>`
                  : role.status === "APPLICATIONS_CLOSED_COUNTDOWN" && role.deadlineIso
                  ? `<div style="color:var(--amber);margin-top:3px;">Ends in: <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">${escapeHtml(formatCountdownRemaining(role.deadlineIso))}</strong></div>`
                  : ""
              }
            </div>
          `
        )
        .join("");
    }
  }
}

export function renderCandidateRolesView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;

  document.getElementById("homeWelcomeHeading").textContent = `Welcome, ${cand.fullName}`;
  document.getElementById("homeAccountSub").textContent = cand.profileEmail || cand.email;

  const heroPhotoImg = document.getElementById("heroProfilePhotoImg");
  const heroDefaultSvg = document.getElementById("heroDefaultBadgeSvg");
  const photoUrl = resolveCandidateAvatarPhotoUrl(cand);
  if (heroPhotoImg && heroDefaultSvg) {
    if (photoUrl) {
      heroPhotoImg.src = photoUrl;
      heroPhotoImg.style.display = "block";
      heroDefaultSvg.style.display = "none";
    } else {
      heroPhotoImg.style.display = "none";
      heroDefaultSvg.style.display = "block";
    }
  }

  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  const openRoles = (appState.portalState.roles || []).filter(
    (r) => r.status === "OPEN_FOR_APPLICATIONS"
  );
  const verifiedReadyCount = myApps.filter((a) => a.status === "APPROVED_FOR_INTERVIEW").length;
  const writtenCount = myApps.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  ).length;

  document.getElementById("statAppliedCount").textContent = String(myApps.length);
  document.getElementById("statVerifiedReadyCount").textContent = String(verifiedReadyCount);
  document.getElementById("statCompletedCount").textContent = String(writtenCount);

  const hubEl = document.getElementById("homeQuickHubCards");
  if (hubEl) {
    hubEl.innerHTML = `
      <div class="course-card clickable-stat-card" data-hub-route="applications">
        <div class="nx-card-pastel-head">
          <div class="nx-icon-tile indigo" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>
          </div>
          <span class="chip violet">${myApps.length} Total</span>
        </div>
        <div style="font-size:15.5px;font-weight:700;">My Applications</div>
        <div style="font-size:12.5px;color:var(--text-muted);">Inspect verification status, interview passes, and launch approved interviews.</div>
        <div class="hub-card-action"><span>Open Applications</span><span class="hub-arrow">&rarr;</span></div>
      </div>
      <div class="course-card clickable-stat-card" data-hub-route="open-roles">
        <div class="nx-card-pastel-head">
          <div class="nx-icon-tile pink" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>
          </div>
          <span class="chip emerald">${openRoles.length} Live</span>
        </div>
        <div style="font-size:15.5px;font-weight:700;">Open Roles</div>
        <div style="font-size:12.5px;color:var(--text-muted);">Browse active role openings by track, inspect rubrics, and apply online.</div>
        <div class="hub-card-action"><span>Browse Roles</span><span class="hub-arrow">&rarr;</span></div>
      </div>
      <div class="course-card clickable-stat-card" data-hub-route="inbox">
        <div class="nx-card-pastel-head">
          <div class="nx-icon-tile amber" aria-hidden="true">
            <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/></svg>
          </div>
          <span class="chip amber">Notifications</span>
        </div>
        <div style="font-size:15.5px;font-weight:700;">Email Inbox</div>
        <div style="font-size:12.5px;color:var(--text-muted);">Preview confirmations, scheduling passes, and official result emails.</div>
        <div class="hub-card-action"><span>Open Inbox</span><span class="hub-arrow">&rarr;</span></div>
      </div>
    `;
    hubEl.querySelectorAll("[data-hub-route]").forEach((card) => {
      card.addEventListener("click", () => {
        navigateToCandidateRoute(card.getAttribute("data-hub-route"));
      });
    });
  }

  renderCandidateRightRail(cand, myApps, openRoles);
  if (appState.lastCandidateNotifSig === "") {
    refreshCandidateNotificationsNow(true);
  }
}

export function renderCandidateApplicationsView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;

  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );

  const statusSelect = document.getElementById("appStatusFilterSelect");
  if (statusSelect) {
    statusSelect.value = appState.candidateAppFilterStatus || "ALL";
  }

  const attemptIndexById = computeCandidateAttemptIndexMap(myApps);
  const filteredApps = myApps
    .filter((app) => {
      const f = appState.candidateAppFilterStatus || "ALL";
      if (f === "ALL") return true;
      if (f === "APPROVED") return app.status === "APPROVED_FOR_INTERVIEW";
      if (f === "PENDING") return app.status === "PENDING_ADMIN_VERIFICATION" || app.status === "IDENTITY_REVIEW_REQUIRED";
      if (f === "COMPLETED") {
        return (
          app.status === "ATTEMPT_COMPLETED" ||
          app.status === "ATTEMPT_FLAGGED" ||
          app.status === "STAGE1_REJECTED_AUTO"
        );
      }
      return true;
    })
    .slice()
    .sort((a, b) => Date.parse(b.submittedAtIso || 0) - Date.parse(a.submittedAtIso || 0));

  const appsGrid = document.getElementById("candidateApplicationsGrid");
  if (!appsGrid) return;
  if (myApps.length === 0) {
    appsGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No applications submitted yet. Visit <strong>Open Roles</strong> to apply for a position.
      </div>
    `;
    return;
  }
  if (filteredApps.length === 0) {
    appsGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:20px;">
        No applications match this filter tab.
      </div>
    `;
    return;
  }

  appsGrid.innerHTML = filteredApps
    .map((app, idx) => {
      const role = appState.portalState.roles.find((r) => r.id === app.roleId);
      if (!role) return "";

      const tileTone = CARD_TILE_VARIANTS[idx % CARD_TILE_VARIANTS.length];
      let statusBadge = "";
      let actionHtml = "";

      if (app.status === "PENDING_ADMIN_VERIFICATION") {
        statusBadge = `<span class="chip amber">Pending Verification</span>`;
        actionHtml = `<span style="font-size:12px;color:var(--text-muted);">Waiting for Administrator approval</span>`;
      } else if (app.status === "IDENTITY_REVIEW_REQUIRED") {
        statusBadge = `<span class="chip danger">Identity Review Pending</span>`;
        actionHtml = `<span style="font-size:12px;color:var(--danger);font-weight:600;">Identity verification requires Administrator review. Your interview is paused until cleared.</span>`;
      } else if (app.status === "REJECTED") {
        statusBadge = `<span class="chip danger">Declined</span>`;
        actionHtml = `<span style="font-size:12px;color:var(--danger);">Application not approved</span>`;
      } else if (app.status === "STAGE1_REJECTED_AUTO") {
        const fitPct = app.resumeScore ?? app.resumeMatchAnalysis?.matchPercentage ?? 0;
        const minFitReq = getAutoResumeMinFit();
        statusBadge = `<span class="chip danger">Below ${minFitReq}% Fit (${fitPct}%)</span>`;
        actionHtml = `<span style="font-size:12px;color:var(--danger);font-weight:600;">Stage-1 resume match (${fitPct}%) fell below ${minFitReq}%. ${isRoleOneTimePolicy(role) ? "One-Time limit used." : "Retake anytime after strengthening your resume."}</span>`;
      } else if (app.status === "APPROVED_FOR_INTERVIEW") {
        const win = evaluateInterviewAccessWindow(app, role);
        const ticketPassLink = app.scheduledSlot?.confirmationHtmlFile
          ? ` (<a href="${escapeHtml(apiUrl(`/api/scheduling/artifact/${encodeURIComponent(app.scheduledSlot.confirmationHtmlFile)}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);">Pass &nearr;</a>)`
          : app.scheduledSlot?.confirmationId
          ? ` (<strong style="margin-right:4px;">${escapeHtml(app.scheduledSlot.confirmationId)}</strong><button type="button" class="btn btn-ghost btn-sm" data-copy-ticket-id="${escapeHtml(app.scheduledSlot.confirmationId)}" title="Copy Ticket ID" aria-label="Copy ticket ID" style="padding:1px 6px;font-size:10.5px;min-height:auto;">Copy</button>)`
          : "";
        const ticketPassHtml = app.scheduledSlot?.displayLabel
          ? `<div style="font-size:11.5px;color:var(--accent);margin-bottom:6px;">Ticket: <strong>${escapeHtml(app.scheduledSlot.displayLabel)}</strong>${ticketPassLink}</div>`
          : "";

        if (win.state === "CLOSED_ROLE" || win.state === "EXPIRED") {
          statusBadge = `<span class="chip danger">Window Expired</span>`;
          actionHtml = `
            <div>
              ${ticketPassHtml}
              <span style="font-size:12px;color:var(--danger);font-weight:600;">${escapeHtml(win.reason || "Assessment window closed.")}</span>
            </div>
          `;
        } else if (win.state === "BEFORE_WINDOW") {
          statusBadge = `<span class="chip amber">Scheduled &bull; Locked</span>`;
          actionHtml = `
            <div>
              ${ticketPassHtml}
              <div style="font-size:11.5px;color:var(--amber);font-weight:600;margin-bottom:6px;">
                Opens in: <strong class="live-role-countdown" data-deadline="${escapeHtml(win.startIso || "")}">${escapeHtml(formatCountdownRemaining(win.startIso || ""))}</strong>
              </div>
              <button type="button" class="btn btn-secondary" disabled style="opacity:0.7;cursor:not-allowed;">
                Locked Until Start Time
              </button>
            </div>
          `;
        } else {
          statusBadge = `<span class="chip emerald">${win.mode === "TIMED" ? "Active Window" : "Any Time Ready"}</span>`;
          const closesInHtml =
            win.mode === "TIMED" && win.endIso
              ? `<div style="font-size:11px;color:var(--amber);font-weight:600;margin-bottom:6px;">Closes in: <strong class="live-role-countdown" data-deadline="${escapeHtml(win.endIso)}">${escapeHtml(formatCountdownRemaining(win.endIso))}</strong></div>`
              : "";
          actionHtml = `
            <div>
              ${ticketPassHtml}
              ${closesInHtml}
              <button type="button" class="btn btn-emerald launch-verified-interview-btn" data-appid="${escapeHtml(app.id)}">
                Start Interview
              </button>
            </div>
          `;
        }
      } else if (app.status === "ATTEMPT_COMPLETED") {
        statusBadge = `<span class="chip violet">Completed</span>`;
        if (isAppResultReleased(app, role)) {
          actionHtml = `
            <button type="button" class="btn btn-primary view-released-result-btn" data-appid="${escapeHtml(app.id)}">
              View Results
            </button>
          `;
        } else {
          actionHtml = `<span class="chip emerald">Submitted • Awaiting Results Release</span>`;
        }
      } else if (app.status === "ATTEMPT_FLAGGED") {
        statusBadge = `<span class="chip danger">Flagged (Violations)</span>`;
        actionHtml = isAppResultReleased(app, role)
          ? `<button type="button" class="btn btn-secondary view-released-result-btn" data-appid="${escapeHtml(app.id)}">Inspect Flag Report</button>`
          : `<span class="chip danger">Attempt Locked</span>`;
      }

      const countdownBanner =
        role.status === "APPLICATIONS_CLOSED_COUNTDOWN" && role.deadlineIso
          ? `<div class="deadline-countdown-banner">
               <span>Closing Countdown:</span>
               <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
                 ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
               </strong>
             </div>`
          : "";

      return `
        <div class="course-card">
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div class="nx-card-pastel-head">
              <div class="nx-icon-tile ${tileTone}" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="2" y="7" width="20" height="14" rx="2"/><path d="M16 7V5a2 2 0 0 0-2-2h-4a2 2 0 0 0-2 2v2"/></svg>
              </div>
              <div style="display:flex;align-items:center;gap:6px;">
                ${statusBadge}
                <button type="button" class="nx-round-arrow-btn quick-role-preview-btn" data-roleid="${escapeHtml(role.id)}" title="Quick View Role">&rarr;</button>
              </div>
            </div>
            <div style="font-size:16px;font-weight:700;letter-spacing:-0.015em;">${escapeHtml(role.title)}</div>
            <div style="font-size:12px;color:var(--accent);font-weight:600;">${escapeHtml(role.level)} &bull; Attempt #${attemptIndexById[app.id] || 1} (${isRoleOneTimePolicy(role) ? "One-Time" : "Unlimited"}) &bull; ${escapeHtml(app.candidateEmail || "")}</div>
            <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
            ${countdownBanner}
          </div>
          <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;justify-content:space-between;align-items:center;">
            ${actionHtml}
          </div>
        </div>
      `;
    })
    .join("");

  appsGrid.querySelectorAll(".launch-verified-interview-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      beginOnboardingCb(btn.getAttribute("data-appid"));
    });
  });

  appsGrid.querySelectorAll(".view-released-result-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.selectedCandidateAttemptId = btn.getAttribute("data-appid");
      navigateToCandidateRoute("results");
    });
  });

  appsGrid.querySelectorAll(".quick-role-preview-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openQuickRoleDetailModal(btn.getAttribute("data-roleid"));
    });
  });
}

export function renderCandidateOpenRolesView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;

  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );

  const openGrid = document.getElementById("openRolesCatalogGrid");
  const openRoles = (appState.portalState.roles || []).filter(
    (r) => r.status === "OPEN_FOR_APPLICATIONS"
  );

  const catSelect = document.getElementById("openRolesCategorySelect");
  if (catSelect) {
    const categories = Array.from(new Set(openRoles.map((r) => (r.category || "General").trim()).filter(Boolean)));
    if (
      appState.candidateRoleCategoryFilter !== "ALL" &&
      !categories.includes(appState.candidateRoleCategoryFilter)
    ) {
      appState.candidateRoleCategoryFilter = "ALL";
    }
    catSelect.innerHTML = [
      `<option value="ALL">All Roles (${openRoles.length})</option>`,
      ...categories.map(
        (cat) => {
          const count = openRoles.filter((r) => (r.category || "General").trim() === cat).length;
          return `<option value="${escapeHtml(cat)}">${escapeHtml(cat)} (${count})</option>`;
        }
      )
    ].join("");
    catSelect.value = appState.candidateRoleCategoryFilter || "ALL";
  }

  const query = (appState.candidateRoleSearchQuery || "").trim().toLowerCase();
  const visibleOpenRoles = openRoles.filter((r) => {
    const catOk =
      appState.candidateRoleCategoryFilter === "ALL" ||
      (r.category || "General").trim() === appState.candidateRoleCategoryFilter;
    if (!catOk) return false;
    if (!query) return true;
    const blob = `${r.title} ${r.category} ${r.description} ${(r.skills || []).join(" ")}`.toLowerCase();
    return blob.includes(query);
  });

  if (!openGrid) return;
  if (openRoles.length === 0) {
    openGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No open roles are currently accepting new applications.
      </div>
    `;
    return;
  }
  if (visibleOpenRoles.length === 0) {
    openGrid.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No open roles match your current category or search query.
      </div>
    `;
    return;
  }

  openGrid.innerHTML = visibleOpenRoles
    .map((role, idx) => {
      const tileTone = CARD_TILE_VARIANTS[(idx + 1) % CARD_TILE_VARIANTS.length];
      const att = getRoleAttemptStatusForCandidate(role, myApps);
      const policyChipHtml = att.oneTime
        ? `<span class="chip amber" title="Strictly 1 application per user">One-Time Attempt</span>`
        : `<span class="chip emerald" title="Unlimited attempts; prior scorecards stay preserved">Unlimited${att.attemptCount > 0 ? ` (${att.attemptCount})` : ""}</span>`;
      let actionBtnHtml = "";
      if (att.activeApp?.status === "APPROVED_FOR_INTERVIEW") {
        actionBtnHtml = `<button type="button" class="btn btn-emerald launch-open-role-interview-btn" data-appid="${escapeHtml(att.activeApp.id)}">Start Interview</button>`;
      } else if (att.activeApp) {
        actionBtnHtml = `<span class="chip amber">Pending Verification</span>`;
      } else if (att.canApply) {
        const applyLabel = att.attemptCount > 0 ? `Apply Again (#${att.attemptCount + 1})` : "Apply Now";
        actionBtnHtml = `<button type="button" class="btn btn-primary open-apply-modal-btn" data-roleid="${escapeHtml(role.id)}">${applyLabel}</button>`;
      } else {
        actionBtnHtml = `<span class="chip emerald">Attempt Used • One-Time</span>`;
      }

      return `
        <div class="course-card">
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div class="nx-card-pastel-head">
              <div class="nx-icon-tile ${tileTone}" aria-hidden="true">
                <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="16 18 22 12 16 6"/><polyline points="8 6 2 12 8 18"/></svg>
              </div>
              <div style="display:flex;align-items:center;gap:6px;flex-wrap:wrap;justify-content:flex-end;">
                ${policyChipHtml}
                <span class="chip violet">${escapeHtml(role.category)}</span>
                <button type="button" class="nx-round-arrow-btn quick-role-preview-btn" data-roleid="${escapeHtml(role.id)}" title="Preview Role Popup">&rarr;</button>
              </div>
            </div>
            <div style="display:flex;justify-content:space-between;align-items:center;">
              <span style="font-size:16px;font-weight:700;letter-spacing:-0.015em;">${escapeHtml(role.title)}</span>
              <span style="font-size:11.5px;color:var(--text-muted);font-weight:600;">${escapeHtml(role.level)}</span>
            </div>
            <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
            <div style="display:flex;flex-wrap:wrap;gap:5px;margin-top:2px;">
              ${(role.skills || []).map((s) => `<span class="chip" style="background:var(--bg-elevated);border:1px solid var(--border-subtle);">${escapeHtml(s)}</span>`).join("")}
            </div>
          </div>
          <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;justify-content:space-between;align-items:center;">
            <span style="font-size:11.5px;color:var(--text-muted);">${role.level === "Beginner" ? "8–10 Qs Track" : role.level === "Advanced" ? "12–15 Qs Track" : "10–12 Qs Track"}${role.includeCoding ? " + Coding" : ""}</span>
            ${actionBtnHtml}
          </div>
        </div>
      `;
    })
    .join("");

  openGrid.querySelectorAll(".open-apply-modal-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openRoleApplicationModal(btn.getAttribute("data-roleid"));
    });
  });

  openGrid.querySelectorAll(".launch-open-role-interview-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      beginOnboardingCb(btn.getAttribute("data-appid"));
    });
  });

  openGrid.querySelectorAll(".quick-role-preview-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openQuickRoleDetailModal(btn.getAttribute("data-roleid"));
    });
  });
}

export function renderCandidateInboxView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;
  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  renderCandidateNotificationsWidget(cand, myApps, false);
}

export function renderCandidateSettingsView() {
  syncSettingsControlsDom();
}

export function openRoleApplicationModal(roleId) {
  const role = appState.portalState.roles.find((r) => r.id === roleId);
  const cand = getActiveCandidateObject();
  if (!role || !cand) return;

  const myApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  const att = getRoleAttemptStatusForCandidate(role, myApps);
  if (!att.canApply) {
    showToast(
      att.oneTime
        ? "This role allows only one attempt per candidate."
        : "You already have an active application ready for this role."
    );
    return;
  }

  document.getElementById("appModalRoleId").value = role.id;
  document.getElementById("appModalRoleTitle").textContent = `Apply — ${role.title}${att.attemptCount > 0 ? ` (Attempt #${att.attemptCount + 1})` : ""}`;

  appState.pendingAppPhotoDataUrl = "";
  appState.hasUploadedOrCapturedAppPhoto = false;
  const placeholderSvg = createAvatarSvgDataUrl("PHOTO", "#3f3f46");
  document.getElementById("appFormPhotoPreview").src = placeholderSvg;
  const fileInp = document.getElementById("appFormPhotoFileInput");
  if (fileInp) fileInp.value = "";
  const resumeInp = document.getElementById("appResumeFileInput");
  if (resumeInp) resumeInp.value = "";
  const notice = document.getElementById("appResumeFileLoadedNotice");
  if (notice) notice.textContent = "";

  const setVal = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val || "";
  };
  setVal("appFullName", cand.fullName);
  setVal("appEmail", cand.profileEmail || cand.email);
  setVal("appMobile", cand.mobile);
  setVal("appCityState", cand.cityState);
  setVal("appAddress", cand.address);
  setVal("appTenthSchool", [cand.tenthSchool, cand.tenthBoard].filter(Boolean).join(" • "));
  setVal("appTenthGrade", cand.tenthGrade);
  setVal("appTwelfthSchool", [cand.twelfthSchool, cand.twelfthBoard].filter(Boolean).join(" • "));
  setVal("appTwelfthGrade", cand.twelfthGrade);
  setVal("appCollege", cand.college);
  setVal("appBranch", cand.branch);
  setVal("appCgpa", cand.cgpa);
  setVal("appGradYear", cand.gradYear);
  setVal("appSkills", cand.skills);
  setVal("appPortfolioUrl", cand.portfolioUrl);
  setVal("appResumeProjects", cand.resumeProjects);

  document
    .querySelectorAll("#candidateApplicationForm .field-required-invalid, #candidateApplicationForm .field-required-flash")
    .forEach((el) => el.classList.remove("field-required-invalid", "field-required-flash"));
  const valBanner = document.getElementById("appFormValidationBanner");
  if (valBanner) {
    valBanner.style.display = "none";
    valBanner.textContent = "";
  }

  document.getElementById("roleApplicationModalBackdrop").style.display = "flex";
}

export function closeRoleApplicationModal() {
  if (appState.appFormStream) {
    appState.appFormStream.getTracks().forEach((t) => t.stop());
    appState.appFormStream = null;
  }
  const vid = document.getElementById("appFormWebcamVideo");
  if (vid) vid.style.display = "none";
  document.getElementById("appFormSnapPhotoBtn").style.display = "none";
  document.getElementById("roleApplicationModalBackdrop").style.display = "none";
}

export function renderCandidateResultsView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;

  const listEl = document.getElementById("pastTestsListContainer");
  const detailEl = document.getElementById("selectedTestResultDetail");

  const writtenApps = appState.portalState.applications
    .filter(
      (a) =>
        appBelongsToCurrentCandidate(a, cand) &&
        (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED")
    )
    .slice()
    .sort((a, b) => Date.parse(b.completedAtIso || b.submittedAtIso || 0) - Date.parse(a.completedAtIso || a.submittedAtIso || 0));

  const myAllApps = (appState.portalState.applications || []).filter((a) =>
    appBelongsToCurrentCandidate(a, cand)
  );
  const attemptIndexById = computeCandidateAttemptIndexMap(myAllApps);

  if (writtenApps.length === 0) {
    listEl.innerHTML = `
      <div class="stat-card" style="grid-column: 1 / -1; text-align:center; color:var(--text-muted); padding:22px;">
        No completed interviews yet.
      </div>
    `;
    detailEl.innerHTML = "";
    return;
  }

  if (
    !appState.selectedCandidateAttemptId ||
    !writtenApps.some((a) => a.id === appState.selectedCandidateAttemptId)
  ) {
    appState.selectedCandidateAttemptId = writtenApps[0].id;
  }

  listEl.innerHTML = writtenApps
    .map((app) => {
      const role = appState.portalState.roles.find((r) => r.id === app.roleId);
      const isReleased = isAppResultReleased(app, role);
      const isSelected = app.id === appState.selectedCandidateAttemptId;
      const attemptNum = attemptIndexById[app.id] || 1;
      const statusChipHtml = app.flagged
        ? `<span class="chip danger">Flagged (Violations)</span>`
        : isReleased
        ? `<span class="chip ${String(app.selectionDecision || "").toLowerCase().includes("selected") && !String(app.selectionDecision || "").toLowerCase().includes("not") ? "emerald" : "danger"}">${escapeHtml(app.selectionDecision)}</span>`
        : `<span class="chip amber">Under Review</span>`;

      return `
        <div class="course-card" style="cursor:pointer;border-color:${isSelected ? "var(--border-focus)" : "var(--border-subtle)"}" data-select-attempt="${escapeHtml(app.id)}">
          <div style="display:flex;justify-content:space-between;align-items:center;">
            ${statusChipHtml}
            <span style="font-size:11.5px;color:var(--text-muted);">#${attemptNum} &bull; ${new Date(app.completedAtIso).toLocaleDateString()}</span>
          </div>
          <div style="font-size:16px;font-weight:700;margin-top:4px;">${escapeHtml(role?.title || "Role")}</div>
          <div style="font-size:12.5px;color:var(--text-muted);display:flex;justify-content:space-between;">
            <span>${
              app.flagged
                ? "Score: 0/100 (Locked)"
                : isReleased
                ? `Score: ${app.totalScore}/100`
                : role?.resultsManualReleaseOnly
                ? "Awaiting Results Dispatch"
                : "Awaiting Cutoff Date"
            }</span>
            <strong>View Report</strong>
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-select-attempt]").forEach((card) => {
    card.addEventListener("click", () => {
      appState.selectedCandidateAttemptId = card.getAttribute("data-select-attempt");
      savePortalAuthSession();
      renderCandidateResultsView();
    });
  });

  const activeApp = writtenApps.find((a) => a.id === appState.selectedCandidateAttemptId);
  if (!activeApp) return;
  const role = appState.portalState.roles.find((r) => r.id === activeApp.roleId);
  const isReleased = isAppResultReleased(activeApp, role);

  if (activeApp.flagged) {
    detailEl.innerHTML = `
      <div class="section-block" style="border-color:var(--danger);">
        <span class="chip danger">Flagged Submission</span>
        <h3 style="font-size:19px;font-weight:700;margin-top:8px;">${escapeHtml(role?.title || "Assessment")}</h3>
        <p style="font-size:13px;color:var(--danger);font-weight:600;margin-top:6px;">
          Reason: ${escapeHtml(activeApp.violationReason)}
        </p>
        <p style="font-size:12.5px;color:var(--text-muted);margin-top:6px;">
          ${isRoleOneTimePolicy(role)
            ? "This one-time attempt was terminated and locked. Retakes are not permitted."
            : "This attempt was terminated and flagged. Since this track allows unlimited attempts, you may apply for a new session from Open Roles."}
        </p>
      </div>
    `;
    return;
  }

  if (!isReleased) {
    const countdownHtml =
      role?.status === "APPLICATIONS_CLOSED_COUNTDOWN" && !role?.resultsManualReleaseOnly && role.deadlineIso
        ? `<div class="deadline-countdown-banner" style="margin-top:12px;">
             <span>Results Release Countdown:</span>
             <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
               ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
             </strong>
           </div>`
        : "";

    detailEl.innerHTML = `
      <div class="section-block" style="border-color:var(--border-hover);">
        <span class="chip emerald">Responses Recorded</span>
        <h3 style="font-size:19px;font-weight:700;margin-top:8px;">${escapeHtml(role?.title || "Interview")}</h3>
        <p style="font-size:13.5px;color:var(--text-base);margin-top:8px;line-height:1.55;">
          Thank you for attending the interview. All responses and recordings have been cleanly submitted to the hiring panel. Official results will appear <strong>here in the portal</strong> as well as <strong>via email</strong> once released.
        </p>
        ${countdownHtml}
      </div>
    `;
    return;
  }

  const rSc = activeApp?.resumeScore ?? activeApp?.resumeMatchAnalysis?.matchPercentage ?? null;
  const iSc = activeApp?.interviewResponseScore ?? activeApp?.totalScore ?? null;
  const cSc = activeApp?.combinedFinalScore ?? activeApp?.totalScore ?? null;

  detailEl.innerHTML = `
    <div class="section-block" style="border-color:var(--emerald);">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
        <div>
          <span class="chip emerald">Official Evaluation Report</span>
          <h3 style="font-size:20px;font-weight:700;margin-top:6px;">${escapeHtml(role?.title || "Interview")}</h3>
          <p style="font-size:13px;color:var(--text-muted);">
            Status: <strong style="color:var(--emerald);">${escapeHtml(activeApp.selectionDecision)}</strong>
          </p>
        </div>
        <div class="stat-card" style="text-align:center;min-width:120px;">
          <div class="stat-label">SCORE</div>
          <div class="stat-value" style="color:var(--emerald);">${activeApp.totalScore}/100</div>
        </div>
      </div>

      ${
        cSc !== null
          ? `<div style="margin-top:12px;padding:10px 14px;border-radius:8px;background:var(--emerald-soft);border:1px solid rgba(16,185,129,0.25);font-size:12.5px;color:var(--text-muted);">
               <strong style="color:var(--emerald);">Score Summary:</strong>
               <span style="margin-left:6px;">
                 Profile &amp; Resume Fit (${rSc !== null ? `${rSc}%` : "N/A"}) + Interview Responses (${iSc !== null ? `${iSc}%` : "N/A"}) &rarr; <strong>${cSc}/100</strong>
               </span>
             </div>`
          : ""
      }

      ${
        activeApp.aiSummaryFeedback
          ? `<div style="margin-top:12px;padding:12px 14px;border-radius:8px;background:var(--accent-soft);border:1px solid rgba(59,130,246,0.25);font-size:13px;line-height:1.5;">
               <strong style="color:var(--accent);display:block;margin-bottom:4px;">AI Panel Assessment Summary:</strong>
               ${escapeHtml(activeApp.aiSummaryFeedback)}
             </div>`
          : ""
      }

      <div style="margin-top:14px;display:flex;flex-direction:column;gap:10px;">
        ${(activeApp.answers || [])
          .map((ans, idx) => {
            const isIntro = ans.unscored || ans.sourceType === "INTRO";
            return `
              <div class="course-card">
                <div style="display:flex;justify-content:space-between;align-items:center;">
                  <span class="chip ${isIntro ? "amber" : "violet"}">${isIntro ? "Warm-up Intro" : `Q${idx}`} • ${escapeHtml(ans.topic)}</span>
                  ${isIntro ? `<span class="chip amber">Unscored</span>` : `<strong style="color:var(--emerald);">${ans.score ?? 0}/100</strong>`}
                </div>
                <div style="font-size:14px;font-weight:700;">${escapeHtml(ans.questionText)}</div>
                <div style="font-size:12.5px;color:var(--text-muted);background:var(--bg-card);padding:10px;border-radius:8px;border:1px solid var(--border-subtle);">
                  "${escapeHtml(ans.transcript)}"
                </div>
                ${
                  ans.feedback
                    ? `<div style="font-size:12px;color:var(--accent);background:var(--accent-soft);padding:8px 10px;border-radius:6px;">
                         <strong>AI Grader Note:</strong> ${escapeHtml(ans.feedback)}
                       </div>`
                    : ""
                }
              </div>
            `;
          })
          .join("")}
      </div>
    </div>
  `;
}

export function renderCandidateProfileView() {
  const cand = getActiveCandidateObject();
  if (!cand) return;

  const displayName = (cand.fullName || "").trim() || cand.email.split("@")[0];
  const displayEmail = (cand.profileEmail || cand.email || "").trim();
  const initials = computeNameInitials(displayName, cand.email);
  cand.initials = initials;

  const avatarEl = document.getElementById("profileInitialsAvatar");
  if (avatarEl) {
    const photoUrl = resolveCandidateAvatarPhotoUrl(cand);
    avatarEl.style.background = cand.avatarColor || "#2563eb";
    if (photoUrl) {
      avatarEl.innerHTML = `<img src="${escapeHtml(sanitizeImageUrl(photoUrl, ""))}" alt="${escapeHtml(displayName)}" style="width:100%;height:100%;object-fit:cover;display:block;" />`;
    } else {
      avatarEl.textContent = initials;
    }
  }
  const nameEl = document.getElementById("profileDisplayName");
  const emailDisplayEl = document.getElementById("profileDisplayEmail");
  if (nameEl) nameEl.textContent = displayName;
  if (emailDisplayEl) emailDisplayEl.textContent = displayEmail;

  const bindProfileField = (id, val) => {
    const el = document.getElementById(id);
    if (el) el.value = val || "";
  };
  bindProfileField("profFullName", cand.fullName);
  const emInput = document.getElementById("profEmail");
  if (emInput) {
    emInput.value = displayEmail;
    emInput.readOnly = false;
  }
  bindProfileField("profMobile", cand.mobile);
  bindProfileField("profCityState", cand.cityState);
  bindProfileField("profAddress", cand.address);
  bindProfileField("profTenthSchool", cand.tenthSchool);
  bindProfileField("profTenthBoard", cand.tenthBoard);
  bindProfileField("profTenthGrade", cand.tenthGrade);
  bindProfileField("profTenthYear", cand.tenthYear);
  bindProfileField("profTwelfthSchool", cand.twelfthSchool);
  bindProfileField("profTwelfthBoard", cand.twelfthBoard);
  bindProfileField("profTwelfthGrade", cand.twelfthGrade);
  bindProfileField("profTwelfthYear", cand.twelfthYear);
  bindProfileField("profCollege", cand.college);
  bindProfileField("profBranch", cand.branch);
  bindProfileField("profCgpa", cand.cgpa);
  bindProfileField("profGradYear", cand.gradYear);
  bindProfileField("profSkills", cand.skills);
  bindProfileField("profPortfolioUrl", cand.portfolioUrl);
  bindProfileField("profResumeProjects", cand.resumeProjects);
}

export function openCandidateDeleteAccountModal() {
  const modal = document.getElementById("candidateDeleteAccountModalBackdrop");
  const emailEl = document.getElementById("deleteAccountTargetEmailDisplay");
  if (emailEl) emailEl.textContent = appState.currentCandidateEmail || "your account";
  if (modal) modal.style.display = "flex";
}

export function closeCandidateDeleteAccountModal() {
  const modal = document.getElementById("candidateDeleteAccountModalBackdrop");
  if (modal) modal.style.display = "none";
}

export async function executeCandidateDeleteAccount() {
  if (!appState.currentCandidateEmail) return;
  const targetEmail = appState.currentCandidateEmail.trim().toLowerCase();
  const btn = document.getElementById("confirmDeleteAccountActionBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Deleting Account & Data...";
  }
  try {
    const res = await callBackendApi("/api/candidate/delete-account", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ candidateEmail: targetEmail })
    });
    if (res && res.ok) {
      removeDeviceRememberedAccount(targetEmail);
      if (appState.portalState?.candidates && appState.portalState.candidates[targetEmail]) {
        delete appState.portalState.candidates[targetEmail];
      }
      if (appState.portalState?.applications) {
        appState.portalState.applications = appState.portalState.applications.filter(
          (a) =>
            (a.candidateEmail || "").toLowerCase() !== targetEmail &&
            (a.ownerEmail || "").toLowerCase() !== targetEmail
        );
      }
      try {
        localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
      } catch {}
      closeCandidateDeleteAccountModal();
      clearPortalAuthSession();
      appState.activePortalRole = null;
      appState.currentCandidateEmail = null;
      appState.currentCandidateSessionHash = null;
      if (portalSyncBus) {
        try {
          portalSyncBus.postMessage({
            type: "CANDIDATE_DELETED",
            email: targetEmail,
            timestamp: Date.now()
          });
        } catch {}
      }
      showToast("Your candidate account and all associated applications have been permanently deleted.");
      signOutPortal();
    } else {
      showToast(res?.detail || "Failed to delete candidate account.");
    }
  } catch {
    showToast("Error deleting candidate account.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Yes, Delete My Account";
    }
  }
}

export function wireCandidateEvents() {
  document.querySelectorAll("[data-cand-route]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToCandidateRoute(btn.getAttribute("data-cand-route"));
    });
  });

  document.querySelectorAll("[data-cand-route-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToCandidateRoute(btn.getAttribute("data-cand-route-jump"));
    });
  });

  document.getElementById("refreshCandidateNotificationsBtn")?.addEventListener("click", () => {
    appState.lastCandidateNotifSig = "";
    refreshCandidateNotificationsNow(false);
  });

  document.getElementById("resultsViewInboxBtn")?.addEventListener("click", () => {
    navigateToCandidateRoute("inbox");
  });

  document.getElementById("closeAppModalBtn")?.addEventListener("click", closeRoleApplicationModal);
  document.getElementById("cancelAppModalBtn")?.addEventListener("click", closeRoleApplicationModal);

  const clearReqErrorState = (el) => {
    if (el) el.classList.remove("field-required-invalid", "field-required-flash");
  };

  document.getElementById("appFormPhotoFileInput")?.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        compressPhotoTo160Jpeg(img, (compressed) => {
          appState.pendingAppPhotoDataUrl = compressed || reader.result;
          appState.hasUploadedOrCapturedAppPhoto = Boolean(appState.pendingAppPhotoDataUrl);
          document.getElementById("appFormPhotoPreview").src = appState.pendingAppPhotoDataUrl;
          clearReqErrorState(document.getElementById("appPhotoCaptureSection"));
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  document.getElementById("appFormOpenCameraBtn")?.addEventListener("click", async () => {
    const vid = document.getElementById("appFormWebcamVideo");
    const snapBtn = document.getElementById("appFormSnapPhotoBtn");
    try {
      if (navigator.mediaDevices && navigator.mediaDevices.getUserMedia) {
        appState.appFormStream = await navigator.mediaDevices.getUserMedia({ video: true });
        vid.srcObject = appState.appFormStream;
        vid.style.display = "block";
        snapBtn.style.display = "inline-flex";
      } else {
        showToast("Camera ready.");
      }
    } catch {
      showToast("Camera snapshot ready.");
    }
  });

  document.getElementById("appFormSnapPhotoBtn")?.addEventListener("click", () => {
    const vid = document.getElementById("appFormWebcamVideo");
    if (vid && vid.readyState >= 2) {
      compressPhotoTo160Jpeg(vid, (compressed) => {
        if (compressed) {
          appState.pendingAppPhotoDataUrl = compressed;
          appState.hasUploadedOrCapturedAppPhoto = true;
          document.getElementById("appFormPhotoPreview").src = appState.pendingAppPhotoDataUrl;
          clearReqErrorState(document.getElementById("appPhotoCaptureSection"));
          showToast("Photo captured and compressed.");
        }
      });
    }
  });

  [
    "appFullName",
    "appEmail",
    "appMobile",
    "appCityState",
    "appAddress",
    "appCollege",
    "appBranch",
    "appCgpa",
    "appGradYear",
    "appSkills",
    "appResumeProjects"
  ].forEach((fid) => {
    document.getElementById(fid)?.addEventListener("input", (ev) => {
      if (String(ev.target.value || "").trim()) clearReqErrorState(ev.target);
    });
  });

  document.getElementById("appResumeFileInput")?.addEventListener("change", async (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const notice = document.getElementById("appResumeFileLoadedNotice");
    if (notice) notice.textContent = `Parsing ${file.name}...`;

    if (file.type.includes("text") || file.name.toLowerCase().endsWith(".txt")) {
      const text = (await file.text()).trim();
      document.getElementById("appResumeProjects").value = text.slice(0, 6000);
      clearReqErrorState(document.getElementById("appResumeProjects"));
      if (notice) notice.textContent = `Loaded ${text.length} chars from ${file.name}`;
    } else {
      try {
        const dataUrl = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result || ""));
          reader.onerror = reject;
          reader.readAsDataURL(file);
        });
        const parsed = await callBackendApi("/api/resume/parse-file", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ filename: file.name, fileDataBase64: dataUrl })
        });
        if (parsed && parsed.ok && parsed.resumeText && parsed.resumeText.length > 25) {
          document.getElementById("appResumeProjects").value = parsed.resumeText;
          clearReqErrorState(document.getElementById("appResumeProjects"));
          if (notice) notice.textContent = `Extracted ${parsed.charCount} chars from ${file.name}`;
        } else {
          document.getElementById("appResumeProjects").value = "";
          if (notice) notice.textContent = `Could not extract text from ${file.name}. Paste resume text below.`;
          showToast("Could not extract readable text from that PDF/DOCX. Please paste your resume summary text directly.");
        }
      } catch {
        if (notice) notice.textContent = `Failed reading ${file.name}`;
      }
    }
  });

  document.getElementById("candidateApplicationForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const roleId = document.getElementById("appModalRoleId").value;
    const cand = getActiveCandidateObject();
    if (!roleId || !cand) return;

    const fullName = document.getElementById("appFullName").value.trim();
    const appEmail = document.getElementById("appEmail").value.trim().toLowerCase();
    const mobile = document.getElementById("appMobile").value.trim();
    const cityState = document.getElementById("appCityState").value.trim();
    const address = document.getElementById("appAddress").value.trim();
    const tenthSchool = (document.getElementById("appTenthSchool")?.value || "").trim();
    const tenthGrade = (document.getElementById("appTenthGrade")?.value || "").trim();
    const twelfthSchool = (document.getElementById("appTwelfthSchool")?.value || "").trim();
    const twelfthGrade = (document.getElementById("appTwelfthGrade")?.value || "").trim();
    const college = document.getElementById("appCollege").value.trim();
    const branch = document.getElementById("appBranch").value.trim();
    const cgpa = document.getElementById("appCgpa").value.trim();
    const gradYear = document.getElementById("appGradYear").value.trim();
    const skills = document.getElementById("appSkills").value.trim();
    const portfolioUrl = (document.getElementById("appPortfolioUrl")?.value || "").trim();
    const resumeProjects = document.getElementById("appResumeProjects").value.trim();

    const missingControls = [];
    const checkRequired = (elId, label, valid) => {
      const el = document.getElementById(elId);
      if (!el) return;
      el.classList.remove("field-required-invalid", "field-required-flash");
      if (!valid) {
        missingControls.push({ el, label });
      }
    };

    checkRequired(
      "appPhotoCaptureSection",
      "Identity Photo",
      Boolean(appState.hasUploadedOrCapturedAppPhoto && appState.pendingAppPhotoDataUrl)
    );
    checkRequired("appFullName", "Full Name", Boolean(fullName));
    checkRequired("appEmail", "Application Email", Boolean(appEmail && appEmail.includes("@")));
    checkRequired("appMobile", "Mobile Number", Boolean(mobile));
    checkRequired("appCityState", "Place / City, State & PIN", Boolean(cityState));
    checkRequired("appAddress", "Residential Address", Boolean(address));
    checkRequired("appCollege", "College / University", Boolean(college));
    checkRequired("appBranch", "Degree & Branch", Boolean(branch));
    checkRequired("appCgpa", "CGPA", Boolean(cgpa));
    checkRequired("appGradYear", "Graduation Year", Boolean(gradYear));
    checkRequired("appSkills", "Technical Skills", Boolean(skills));
    checkRequired("appResumeProjects", "Resume Content / Upload", Boolean(resumeProjects));

    const valBanner = document.getElementById("appFormValidationBanner");
    if (missingControls.length > 0) {
      missingControls.forEach(({ el }) => {
        void el.offsetWidth; // trigger single red highlight pulse once without blinking
        el.classList.add("field-required-invalid", "field-required-flash");
      });
      missingControls[0].el.scrollIntoView({ behavior: "smooth", block: "center" });
      if (valBanner) {
        valBanner.textContent = `Please fill required (*) fields: ${missingControls.map((m) => m.label).join(", ")}`;
        valBanner.style.display = "block";
      }
      showToast(`Fill required (*) fields highlighted above (${missingControls.length} missing).`);
      return;
    }
    if (valBanner) {
      valBanner.style.display = "none";
      valBanner.textContent = "";
    }

    const targetRole = appState.portalState.roles.find((r) => r.id === roleId);
    const currentCandApps = (appState.portalState.applications || []).filter((a) =>
      appBelongsToCurrentCandidate(a, cand)
    );
    const policyCheck = getRoleAttemptStatusForCandidate(targetRole, currentCandApps);
    if (!policyCheck.canApply) {
      showToast(
        policyCheck.oneTime
          ? "This role permits only one application per user."
          : "You already have an active pending/approved application for this role."
      );
      return;
    }

    const submitBtn = document.getElementById("submitRoleApplicationBtn");
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = "Analyzing Resume & Skills Fit...";
    }
    let resumeMatchAnalysis = null;
    try {
      const res = await callBackendApi("/api/gemini/analyze-resume-match", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          resumeText: resumeProjects,
          candidateSkills: skills,
          roleTitle: targetRole ? targetRole.title : "",
          roleCategory: targetRole ? targetRole.category : "",
          roleSkills: targetRole ? targetRole.skills : [],
          roleDescription: targetRole ? targetRole.description : ""
        })
      });
      if (res && res.analysis) resumeMatchAnalysis = res.analysis;
    } catch {}
    if (submitBtn) {
      submitBtn.disabled = false;
      submitBtn.textContent = "Submit Application";
    }

    const newApp = {
      id: `app_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      roleId,
      ownerEmail: cand.email,
      candidateEmail: appEmail,
      fullName,
      mobile,
      cityState,
      address,
      college,
      branch,
      cgpa,
      gradYear,
      skills,
      tenthSchool,
      tenthGrade,
      twelfthSchool,
      twelfthGrade,
      portfolioUrl,
      resumeProjects,
      resumeMatchAnalysis,
      resumeScore:
        typeof resumeMatchAnalysis?.matchPercentage === "number"
          ? Math.round(resumeMatchAnalysis.matchPercentage)
          : null,
      photoDataUrl: appState.pendingAppPhotoDataUrl,
      status: "PENDING_ADMIN_VERIFICATION",
      submittedAtIso: new Date().toISOString()
    };

    appState.portalState.applications.push(newApp);
    if (!cand.photoDataUrl && appState.pendingAppPhotoDataUrl) {
      cand.photoDataUrl = appState.pendingAppPhotoDataUrl;
    }
    await savePortalDatabase();

    if (isAutomaticMode()) {
      let autoToast = "Application screened by AI!";
      try {
        const autoRes = await callBackendApi("/api/automatic/process-application", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ applicationId: newApp.id })
        });
        if (autoRes?.application) {
          const idx = appState.portalState.applications.findIndex((a) => a.id === newApp.id);
          if (idx >= 0) appState.portalState.applications[idx] = autoRes.application;
          try {
            localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
          } catch {}
        }
        autoToast = autoRes?.approved
          ? `Resume match ${autoRes.matchPercentage}% (>= ${autoRes.minRequired}%). Auto-approved! Start your interview from My Applications.`
          : `Resume match ${autoRes?.matchPercentage ?? 0}% (< ${autoRes?.minRequired ?? getAutoResumeMinFit()}% cutoff). Interview stays locked; explore Unlimited tracks anytime.`;
      } catch (err) {
        autoToast = `Application saved, but automatic screening encountered an issue: ${err?.message || "retry later"}`;
      }
      closeRoleApplicationModal();
      renderEntireApp();
      showToast(autoToast);
      return;
    }

    closeRoleApplicationModal();
    renderEntireApp();
    sendLifecycleEmail(
      "APPLICATION_SUBMITTED",
      {
        candidateEmail: appEmail,
        candidateName: fullName,
        roleTitle: targetRole ? targetRole.title : "Technical Role",
        roleCategory: targetRole ? targetRole.category : "",
        difficultyLevel: targetRole ? targetRole.level : "Medium"
      },
      "Application analyzed"
    );
  });

  document.getElementById("closeQuickProfileModalBtn")?.addEventListener("click", () => {
    document.getElementById("quickProfileModalBackdrop").style.display = "none";
  });
  document.getElementById("quickProfileCloseFooterBtn")?.addEventListener("click", () => {
    document.getElementById("quickProfileModalBackdrop").style.display = "none";
  });
  document.getElementById("quickProfileOpenFullBtn")?.addEventListener("click", () => {
    document.getElementById("quickProfileModalBackdrop").style.display = "none";
    navigateToCandidateRoute("profile");
  });

  document.getElementById("closeQuickRoleModalBtn")?.addEventListener("click", () => {
    document.getElementById("quickRoleDetailModalBackdrop").style.display = "none";
  });
  document.getElementById("quickRoleCloseFooterBtn")?.addEventListener("click", () => {
    document.getElementById("quickRoleDetailModalBackdrop").style.display = "none";
  });

  document.getElementById("appStatusFilterSelect")?.addEventListener("change", (e) => {
    appState.candidateAppFilterStatus = e.target.value || "ALL";
    renderCandidateApplicationsView();
  });

  document.getElementById("openRolesCategorySelect")?.addEventListener("change", (e) => {
    appState.candidateRoleCategoryFilter = e.target.value || "ALL";
    renderCandidateOpenRolesView();
  });

  document.getElementById("candidateRoleSearchInput")?.addEventListener(
    "input",
    debounce((e) => {
      appState.candidateRoleSearchQuery = String(e.target.value || "");
      renderCandidateOpenRolesView();
    }, 160)
  );

  document.getElementById("candidateApplicationsGrid")?.addEventListener("click", (e) => {
    const copyBtn = e.target.closest("[data-copy-ticket-id]");
    if (!copyBtn) return;
    const ticketId = copyBtn.getAttribute("data-copy-ticket-id");
    if (ticketId) copyTextToClipboard(ticketId, `Ticket ID ${ticketId} copied.`);
  });

  document.getElementById("profilePhotoUploadInput")?.addEventListener("change", (e) => {
    const file = e.target.files && e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        compressPhotoTo160Jpeg(img, async (compressed) => {
          const cand = getActiveCandidateObject();
          if (!cand) return;
          cand.photoDataUrl = compressed || reader.result;
          await savePortalDatabase();
          savePortalAuthSession();
          showToast("Profile photo updated.");
          renderEntireApp();
        });
      };
      img.src = reader.result;
    };
    reader.readAsDataURL(file);
  });

  const profNameInp = document.getElementById("profFullName");
  profNameInp?.addEventListener("input", () => {
    const liveName = profNameInp.value.trim();
    const cand = getActiveCandidateObject();
    if (liveName) {
      const nameEl = document.getElementById("profileDisplayName");
      if (nameEl) nameEl.textContent = liveName;
      const avatarEl = document.getElementById("profileInitialsAvatar");
      if (avatarEl && !resolveCandidateAvatarPhotoUrl(cand)) {
        avatarEl.textContent = computeNameInitials(liveName, cand?.email || "");
      }
    }
  });

  document.getElementById("profileForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const cand = getActiveCandidateObject();
    if (!cand) return;
    const nextName = document.getElementById("profFullName").value.trim() || cand.email.split("@")[0];
    const nextProfileEmail = (document.getElementById("profEmail").value || "").trim().toLowerCase();
    const readProfVal = (id) => (document.getElementById(id)?.value || "").trim();
    cand.fullName = nextName;
    cand.profileEmail = nextProfileEmail || cand.email;
    cand.initials = computeNameInitials(nextName, cand.email);
    cand.mobile = readProfVal("profMobile");
    cand.cityState = readProfVal("profCityState");
    cand.address = readProfVal("profAddress");
    cand.tenthSchool = readProfVal("profTenthSchool");
    cand.tenthBoard = readProfVal("profTenthBoard");
    cand.tenthGrade = readProfVal("profTenthGrade");
    cand.tenthYear = readProfVal("profTenthYear");
    cand.twelfthSchool = readProfVal("profTwelfthSchool");
    cand.twelfthBoard = readProfVal("profTwelfthBoard");
    cand.twelfthGrade = readProfVal("profTwelfthGrade");
    cand.twelfthYear = readProfVal("profTwelfthYear");
    cand.college = readProfVal("profCollege");
    cand.branch = readProfVal("profBranch");
    cand.cgpa = readProfVal("profCgpa");
    cand.gradYear = readProfVal("profGradYear");
    cand.skills = readProfVal("profSkills");
    cand.portfolioUrl = readProfVal("profPortfolioUrl");
    cand.resumeProjects = readProfVal("profResumeProjects");
    await savePortalDatabase();
    if (appState.rememberMeOnDevice !== false) {
      saveDeviceRememberedAccount({ ...cand, role: "CANDIDATE" });
    }
    savePortalAuthSession();
    showToast("Portfolio saved! Filled details will pre-fill in your next application.");
    renderEntireApp();
  });

  document.getElementById("openDeleteAccountConfirmBtn")?.addEventListener("click", openCandidateDeleteAccountModal);
  document.getElementById("closeDeleteAccountConfirmBtn")?.addEventListener("click", closeCandidateDeleteAccountModal);
  document.getElementById("cancelDeleteAccountConfirmBtn")?.addEventListener("click", closeCandidateDeleteAccountModal);
  document.getElementById("confirmDeleteAccountActionBtn")?.addEventListener("click", executeCandidateDeleteAccount);
}
