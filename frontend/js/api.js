/* ==========================================================================
   Backend API Client, State Synchronization, Storage Metrics & Lifecycle Emails
   ========================================================================== */

import { STORAGE_KEY_V7, apiUrl } from "./config.js";
import { appState, portalSyncBus } from "./state.js";
import { computePbkdf2Sha256Hash, showToast } from "./utils.js";

export async function fetchWithTimeout(url, options = {}, timeoutMs = 4500) {
  if (!url) return null;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), Math.max(500, Number(timeoutMs) || 4500));
  try {
    const { timeoutMs: _discard, ...fetchOpts } = options || {};
    return await fetch(url, {
      credentials: "include",
      ...fetchOpts,
      signal: controller.signal
    });
  } finally {
    clearTimeout(timer);
  }
}

export async function callBackendApiWithStatus(endpointPath, options = {}) {
  try {
    const url = apiUrl(endpointPath);
    if (!url) return { ok: false, status: 0, data: null, error: "Backend URL not configured." };
    const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : 35000;
    const resp = await fetchWithTimeout(url, options, timeoutMs);
    if (!resp) return { ok: false, status: 0, data: null, error: "Unable to reach server." };
    const data = await resp.json().catch(() => null);
    if (!resp.ok) {
      const msg = (data && (data.detail || data.message || data.error)) || `Request failed (${resp.status})`;
      return { ok: false, status: resp.status, data, error: msg };
    }
    return { ok: true, status: resp.status, data, error: "" };
  } catch {
    return { ok: false, status: 0, data: null, error: "Network timeout or server unavailable." };
  }
}

export async function callBackendApi(endpointPath, options = {}) {
  try {
    const url = apiUrl(endpointPath);
    if (!url) return null;
    const timeoutMs = Number(options?.timeoutMs) > 0 ? Number(options.timeoutMs) : 35000;
    const resp = await fetchWithTimeout(url, options, timeoutMs);
    return resp && resp.ok ? await resp.json() : null;
  } catch {
    return null;
  }
}

export function hydrateCachedPortalState() {
  if (appState.portalState?.roles && appState.portalState?.admin) return true;
  try {
    const raw = localStorage.getItem(STORAGE_KEY_V7);
    if (raw) {
      const parsed = JSON.parse(raw);
      if (parsed && parsed.roles && parsed.admin) {
        appState.portalState = parsed;
        return true;
      }
    }
  } catch {}
  return false;
}

export async function initPortalDatabase() {
  hydrateCachedPortalState();

  let serverHadExplicitEmptyState = false;
  try {
    const [cfgResp, stResp] = await Promise.all([
      fetchWithTimeout(apiUrl("/api/config"), {}, 4000).catch(() => null),
      fetchWithTimeout(apiUrl("/api/state"), {}, 4500).catch(() => null)
    ]);

    if (cfgResp && cfgResp.ok) {
      const cfg = await cfgResp.json().catch(() => null);
      if (cfg) {
        appState.serverConfig = { ...appState.serverConfig, ...cfg };
        window.__PORTAL_PASS_CUTOFF = Number(appState.serverConfig.passScoreCutoff || 65);
      }
    }

    if (stResp && stResp.ok) {
      const stData = await stResp.json().catch(() => null);
      if (stData && stData.state && stData.state.roles) {
        appState.portalState = stData.state;
        try {
          localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(stData.state));
        } catch {}
      } else if (stData && stData.state === null) {
        serverHadExplicitEmptyState = true;
      }
    }
  } catch {}

  if (!appState.portalState || !appState.portalState.roles || !appState.portalState.admin) {
    const adminSalt = "a9f402c1e8b3719045d2c8f110293847";
    const adminHash = await computePbkdf2Sha256Hash("Admin@2026", adminSalt, 10000);
    appState.portalState = {
      admin: {
        email: "admin@interview-agent.dev",
        saltHex: adminSalt,
        passwordHash: adminHash,
        passwordChanged: false,
        updatedAt: new Date().toISOString()
      },
      roles: [],
      candidates: {},
      applications: []
    };
    if (serverHadExplicitEmptyState) {
      await savePortalDatabase();
    }
  }

  const badge = document.getElementById("envModelBadge");
  if (badge) {
    badge.textContent = `Model: ${appState.serverConfig.geminiModelName}`;
  }
}

export function estimateStorageUsageMb() {
  try {
    const bytes = new Blob([JSON.stringify(appState.portalState || {})]).size;
    return Math.max(0.02, Math.round((bytes / (1024 * 1024)) * 1000) / 1000);
  } catch {
    return 0.05;
  }
}

export function getLiveDatabaseStorageSummary() {
  const sc = appState.serverConfig;
  const maxMb = Number(sc.maxStorageMb) > 0 ? Number(sc.maxStorageMb) : 1024;
  const localJsonMb = estimateStorageUsageMb();
  const usedMb =
    typeof sc.storageUsedMb === "number" && Number.isFinite(sc.storageUsedMb)
      ? Math.max(0, Number(sc.storageUsedMb))
      : localJsonMb;
  const remainingMb =
    typeof sc.storageRemainingMb === "number" && Number.isFinite(sc.storageRemainingMb)
      ? Math.max(0, Number(sc.storageRemainingMb))
      : Math.max(0, Number((maxMb - usedMb).toFixed(3)));
  const videoCount =
    typeof sc.videoCount === "number" && Number.isFinite(sc.videoCount)
      ? sc.videoCount
      : (appState.portalState?.applications || []).filter((a) => a.videoRecording?.videoId).length;
  const mediaUsedMb =
    typeof sc.mediaUsedMb === "number" && Number.isFinite(sc.mediaUsedMb) ? sc.mediaUsedMb : 0;
  const ratioPct = Math.min(100, Math.max(0, (usedMb / maxMb) * 100));
  return {
    usedMb: Number(usedMb.toFixed(3)),
    maxMb,
    remainingMb: Number(remainingMb.toFixed(3)),
    mediaUsedMb: Number(mediaUsedMb.toFixed(3)),
    videoCount,
    ratioPct
  };
}

export function applyStorageStatsToDashboardDom() {
  const { usedMb, maxMb, remainingMb, videoCount, ratioPct } = getLiveDatabaseStorageSummary();
  const warnPct = appState.serverConfig.storageWarnThresholdPct || 80;
  const pct = Math.min(100, Math.max(1, Math.round(ratioPct)));

  const stLabel = document.getElementById("storageBreakdownLabel");
  const stTxt = document.getElementById("storageUsageText");
  const stFill = document.getElementById("storageUsageFill");
  if (stLabel) {
    stLabel.textContent = `Database Storage Used (${videoCount} video${videoCount === 1 ? "" : "s"})`;
  }
  if (stTxt) {
    stTxt.textContent = `${usedMb.toFixed(2)} MB / ${maxMb} MB • ${remainingMb.toFixed(2)} MB Left (${ratioPct.toFixed(2)}%)`;
  }
  if (stFill) stFill.style.width = `${pct}%`;

  const alertBanner = document.getElementById("adminStorageAlertBanner");
  if (alertBanner) {
    if (ratioPct >= warnPct) {
      alertBanner.style.display = "flex";
      const desc = document.getElementById("storageAlertDesc");
      if (desc) {
        desc.textContent = `Storage has reached ${ratioPct.toFixed(1)}% capacity (${usedMb.toFixed(2)} MB used, ${remainingMb.toFixed(2)} MB left of ${maxMb} MB). Clean up older candidate interview videos or delete completed roles to free space.`;
      }
    } else {
      alertBanner.style.display = "none";
    }
  }
}

export async function refreshDynamicStorageStatsFromServer() {
  const cfg = await callBackendApi("/api/config");
  if (cfg) {
    appState.serverConfig = { ...appState.serverConfig, ...cfg };
    window.__PORTAL_PASS_CUTOFF = Number(appState.serverConfig.passScoreCutoff || 65);
  }
  return appState.serverConfig;
}

export async function savePortalDatabase() {
  try {
    localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
  } catch {}
  const maxMb = Number(appState.serverConfig.maxStorageMb) > 0 ? Number(appState.serverConfig.maxStorageMb) : 1024;
  const approxUsedMb = Number(
    (estimateStorageUsageMb() + (Number(appState.serverConfig.mediaUsedMb) || 0)).toFixed(3)
  );
  appState.serverConfig.storageUsedMb = approxUsedMb;
  appState.serverConfig.storageRemainingMb = Math.max(0, Number((maxMb - approxUsedMb).toFixed(3)));

  if (portalSyncBus) {
    try {
      portalSyncBus.postMessage({ type: "STATE_UPDATED", timestamp: Date.now() });
    } catch {}
  }

  const syncRes = await callBackendApi("/api/state/sync", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ state: appState.portalState })
  });
  if (syncRes && typeof syncRes.storageUsedMb === "number") {
    appState.serverConfig.storageUsedMb = syncRes.storageUsedMb;
    appState.serverConfig.storageRemainingMb = syncRes.storageRemainingMb;
    appState.serverConfig.maxStorageMb = syncRes.maxStorageMb;
    appState.serverConfig.mediaUsedMb = syncRes.mediaUsedMb;
    appState.serverConfig.videoCount = syncRes.videoCount;
    if (document.getElementById("adminDashboardView")?.style.display === "block") {
      applyStorageStatsToDashboardDom();
    }
  }
}

export async function sendLifecycleEmail(eventType, payload, toastPrefix = "") {
  try {
    const res = await callBackendApi("/api/email/notify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ eventType, ...payload })
    });
    if (portalSyncBus) {
      try {
        portalSyncBus.postMessage({ type: "NOTIFICATIONS_UPDATED", eventType, timestamp: Date.now() });
      } catch {}
    }
    if (!res) return null;
    if (res.delivered) {
      if (toastPrefix) showToast(`${toastPrefix} — Email sent to ${payload.candidateEmail}.`);
    } else if (res.status === "SAVED_TO_OUTBOX") {
      if (toastPrefix) showToast(`${toastPrefix} — No email sender configured (saved in preview outbox only).`);
    } else if (res.error) {
      showToast(`${toastPrefix || "Email warning"}: ${res.error}`);
    }
    return res;
  } catch (err) {
    console.warn("[Email Dispatch Error]", err);
    return null;
  }
}

export async function dispatchRoleResultsEmails(role, forceDispatch = false) {
  if (!role || (role._resultsEmailsDispatched && !forceDispatch)) return;
  const completedApps = (appState.portalState.applications || []).filter(
    (a) =>
      a.roleId === role.id &&
      (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED") &&
      a.candidateEmail &&
      a.candidateEmail.includes("@")
  );
  role._resultsEmailsDispatched = true;
  if (completedApps.length === 0) return;

  const res = await callBackendApi("/api/email/notify-results", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      roleTitle: role.title,
      difficultyLevel: role.level || "Medium",
      recipients: completedApps.map((a) => ({
        email: a.candidateEmail,
        name: a.fullName,
        totalScore: a.totalScore,
        selectionDecision: a.selectionDecision,
        summaryFeedback: a.aiSummaryFeedback || "",
        flagged: Boolean(a.flagged),
        violationReason: a.violationReason || ""
      }))
    })
  });
  if (portalSyncBus) {
    try {
      portalSyncBus.postMessage({ type: "NOTIFICATIONS_UPDATED", eventType: "RESULTS_RELEASED", timestamp: Date.now() });
    } catch {}
  }
  if (res && res.sentCount > 0) {
    showToast(`Results released & emailed to ${res.sentCount} candidate(s)!`);
  } else if (res && res.outboxCount > 0) {
    showToast(`Results released! Official notifications ready in candidate inbox (${res.outboxCount}).`);
  }
}

export async function deleteVideosFromServer(videoIds = [], purgeAll = false) {
  const resp = await fetch(apiUrl("/api/media/videos/delete"), {
    method: "POST",
    credentials: "include",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ videoIds, purgeAll })
  });
  const data = await resp.json().catch(() => ({}));
  if (!resp.ok || !data?.ok) {
    throw new Error(data?.detail || "Failed to delete video recordings from database.");
  }
  if (data.state) {
    appState.portalState = data.state;
    try {
      localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
    } catch {}
  }
  if (data.storageMetrics) {
    appState.serverConfig = { ...appState.serverConfig, ...data.storageMetrics };
  }
  if (portalSyncBus) {
    try {
      portalSyncBus.postMessage({ type: "STATE_UPDATED", timestamp: Date.now() });
    } catch {}
  }
  return data;
}

export async function syncPortalStateFromServerNow(onChangedCb = null) {
  if (appState.stateSyncInFlight) return false;
  appState.stateSyncInFlight = true;
  try {
    const stData = await callBackendApi(`/api/state?_t=${Date.now()}`, {
      cache: "no-store",
      timeoutMs: 4000
    });
    if (stData && stData.state && stData.state.roles) {
      const incomingStr = JSON.stringify(stData.state);
      const currStr = JSON.stringify(appState.portalState);
      if (incomingStr !== currStr) {
        appState.portalState = stData.state;
        try {
          localStorage.setItem(STORAGE_KEY_V7, incomingStr);
        } catch {}
        if (typeof onChangedCb === "function") onChangedCb(true);
        return true;
      }
    }
    return false;
  } finally {
    appState.stateSyncInFlight = false;
  }
}
