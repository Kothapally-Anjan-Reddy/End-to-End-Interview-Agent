/* ==========================================================================
   Administrator Modules: Dashboard, Roles, Applications, Reports, Storage
   ========================================================================== */

import {
  applyStorageStatsToDashboardDom,
  callBackendApi,
  deleteVideosFromServer,
  getLiveDatabaseStorageSummary,
  refreshDynamicStorageStatsFromServer,
  savePortalDatabase,
  sendLifecycleEmail
} from "./api.js";
import { DEVICE_ACCOUNTS_KEY, MAX_TAB_SWITCH_STRIKES, STORAGE_KEY_V7, apiUrl } from "./config.js";
import {
  navigateToAdminRoute,
  releaseRoleResultsImmediately,
  renderEntireApp,
  signOutPortal
} from "./router.js";
import { appState, portalSyncBus, savePortalAuthSession } from "./state.js";
import {
  computeDifficultyRatioBreakdown,
  computePbkdf2Sha256Hash,
  escapeHtml,
  formatCandidateOutcomeBadge,
  formatCountdownRemaining,
  formatReplayDurationMs,
  formatSecondsMMSS,
  generateSaltHex,
  getMinimumSelectableCalendarDate,
  openEmailPreviewModal,
  sanitizeResumeText,
  showToast
} from "./utils.js";

const adminCodingReplayStore = {};
const activeCodingReplayTimers = {};

function clearActiveCodingReplayTimers() {
  Object.keys(activeCodingReplayTimers).forEach((k) => {
    clearTimeout(activeCodingReplayTimers[k]);
    delete activeCodingReplayTimers[k];
  });
}

function buildProctorBreakdownHtml(app) {
  const p = app?.proctorSummary || null;
  if (!p) {
    return `<div style="font-size:12px;color:var(--text-muted);margin-top:8px;">Proctoring Telemetry: No detailed violation counters recorded for this session.</div>`;
  }
  const metrics = [
    { label: "Multiple Faces / Half-Face", val: p.multipleFacesCount || 0 },
    { label: "Not In Camera", val: p.notInCameraCount || 0 },
    { label: "Camera Covered", val: p.cameraCoveredCount || 0 },
    { label: "Phone / Device", val: p.phoneDetectedCount || 0 },
    { label: "Out of Tab", val: p.tabSwitchCount || 0 },
    { label: "Window Focus Lost", val: p.windowBlurCount || 0 },
    { label: "Fullscreen Exit", val: p.fullscreenExitCount || 0 },
    { label: "Copy / Paste", val: p.copyPasteAttemptCount || 0 },
    { label: "Identity Mismatch", val: p.identityMismatchCount || 0 }
  ];
  const hasAny = (p.totalViolationsCount || 0) > 0 || app.flagged;
  const borderCol = app.flagged
    ? "var(--danger)"
    : (p.totalViolationsCount || 0) > 0
    ? "var(--amber)"
    : "var(--emerald)";
  return `
    <div style="margin-top:10px;padding:12px 14px;border-radius:10px;background:var(--bg-card);border:1px solid ${borderCol};">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;margin-bottom:8px;">
        <strong style="font-size:12.5px;color:${borderCol};">
          Admin Proctoring &amp; Violation Tracker &mdash; ${hasAny ? `${p.totalViolationsCount || 0} Total Incident(s)` : "Clean Session (0 Violations)"}
        </strong>
        <span style="font-size:11.5px;color:var(--text-muted);">
          Strikes: <strong>${p.strikesTotal || 0}/${MAX_TAB_SWITCH_STRIKES}</strong> • Max Absence Streak: <strong>${p.maxContinuousAbsenceSec || 0}s</strong>
        </span>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:6px;">
        ${metrics
          .map(
            (m) => `
          <span class="chip ${m.val > 0 ? "danger" : ""}" style="font-size:11px;${m.val === 0 ? "background:var(--bg-elevated);color:var(--text-muted);border-color:var(--border-subtle);" : ""}">
            ${escapeHtml(m.label)}: <strong>${m.val}</strong>
          </span>
        `
          )
          .join("")}
      </div>
      ${
        Array.isArray(p.timeline) && p.timeline.length > 0
          ? `<details style="margin-top:8px;font-size:11.5px;color:var(--text-muted);">
               <summary style="cursor:pointer;font-weight:600;color:var(--accent);">View Violation Timeline Log (${p.timeline.length} event${p.timeline.length === 1 ? "" : "s"})</summary>
               <div style="margin-top:6px;display:flex;flex-direction:column;gap:4px;max-height:140px;overflow-y:auto;">
                 ${p.timeline
                   .map(
                     (ev) => `<div style="padding:3px 6px;border-radius:6px;background:var(--danger-soft);"><strong>[${escapeHtml(ev.timeLabel)}]</strong> ${escapeHtml(ev.label)} &mdash; ${escapeHtml(ev.detail)}</div>`
                   )
                   .join("")}
               </div>
             </details>`
          : ""
      }
    </div>
  `;
}

function buildStage5CompositeBannerHtml(app) {
  const rSc = app?.resumeScore ?? app?.resumeMatchAnalysis?.matchPercentage ?? null;
  const iSc = app?.interviewResponseScore ?? app?.totalScore ?? null;
  const cSc = app?.combinedFinalScore ?? app?.totalScore ?? null;
  if (cSc === null) return "";
  return `
    <div style="margin-top:10px;padding:10px 14px;border-radius:8px;background:var(--emerald-soft);border:1px solid rgba(16,185,129,0.28);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;font-size:12px;">
      <div>
        <strong style="color:var(--emerald);">Final Recommendation:</strong>
        <span style="color:var(--text-muted);margin-left:6px;">
          Resume Fit (${rSc !== null ? `${rSc}%` : "N/A"} &times; 30%) + Interview Score (${iSc !== null ? `${iSc}%` : "N/A"} &times; 70%) = <strong>${cSc}/100</strong>
        </span>
      </div>
      <a href="${escapeHtml(apiUrl(`/api/identity/log/${encodeURIComponent(app.id)}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;text-decoration:none;">
        Identity Verification Log &nearr;
      </a>
    </div>
  `;
}

function buildStage4ReasoningTraceHtml(app) {
  const traces =
    Array.isArray(app?.reasoningTraceLog) && app.reasoningTraceLog.length > 0
      ? app.reasoningTraceLog
      : (app?.answers || []).map((a) => a.reasoningTrace).filter(Boolean);
  if (!traces.length) return "";
  return `
    <details style="margin-top:10px;padding:10px 12px;border-radius:8px;background:var(--accent-soft);border:1px solid rgba(59,130,246,0.22);font-size:12px;">
      <summary style="cursor:pointer;font-weight:700;color:var(--accent);display:flex;justify-content:space-between;">
        <span>Decision Audit Log (${traces.length} Decision Transitions)</span>
        <a href="${escapeHtml(apiUrl(`/api/interview/trace/${encodeURIComponent(app.id)}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;text-decoration:none;">Raw JSON &nearr;</a>
      </summary>
      <div style="margin-top:8px;display:flex;flex-direction:column;gap:8px;">
        ${traces
          .map(
            (t, idx) => `
          <div style="padding:8px 10px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border-subtle);">
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
              <strong style="color:var(--text-main);">Turn #${idx + 1} Decision:</strong>
              <span class="chip ${t.decision === "BROAD_PIVOT" ? "emerald" : t.decision === "NARROW_FOLLOWUP" ? "amber" : "violet"}" style="font-size:10.5px;">
                ${escapeHtml(t.decision || "NEXT_COMPETENCY")}
              </span>
            </div>
            <div style="margin-top:4px;color:var(--text-muted);"><strong>Trigger Phrase:</strong> "${escapeHtml(t.trigger_phrase_from_candidate || "")}"</div>
            <div style="margin-top:2px;color:var(--text-muted);"><strong>Reasoning:</strong> ${escapeHtml(t.reasoning || "")}</div>
            <div style="margin-top:2px;color:var(--accent);"><strong>Question Asked:</strong> ${escapeHtml(t.question_asked || "")}</div>
          </div>
        `
          )
          .join("")}
      </div>
    </details>
  `;
}

function collectVideoTimelineMarkers(app) {
  const breaches = [];
  const milestones = [];
  const pTimeline = Array.isArray(app?.proctorSummary?.timeline) ? app.proctorSummary.timeline : [];
  const mList = Array.isArray(app?.sessionMilestones)
    ? app.sessionMilestones
    : Array.isArray(app?.proctorSummary?.milestones)
    ? app.proctorSummary.milestones
    : [];

  let maxSec = Number(app?.videoRecording?.durationSec) || 0;
  pTimeline.forEach((t, idx) => {
    const sec = Number.isFinite(Number(t?.atSec)) ? Math.max(0, Number(t.atSec)) : idx * 12;
    maxSec = Math.max(maxSec, sec);
    breaches.push({
      kind: "BREACH",
      sec,
      timeLabel: t?.timeLabel || formatSecondsMMSS(sec),
      label: t?.label || t?.type || "Breach",
      detail: t?.detail || ""
    });
  });

  if (mList.length > 0) {
    mList.forEach((m) => {
      const sec = Math.max(0, Number(m?.atSec || 0));
      maxSec = Math.max(maxSec, sec);
      milestones.push({
        kind: "MILESTONE",
        sec,
        timeLabel: m?.timeLabel || formatSecondsMMSS(sec),
        label: m?.label || m?.kind || "Event",
        detail: m?.detail || ""
      });
    });
  } else {
    milestones.push({ kind: "MILESTONE", sec: 0, timeLabel: "00:00", label: "Session Started", detail: "" });
    const answers = Array.isArray(app?.answers) ? app.answers : [];
    if (answers.length > 0 && maxSec > 4) {
      const step = Math.max(1, Math.floor((maxSec * 0.8) / Math.max(1, answers.length)));
      answers.forEach((ans, idx) => {
        const s = Math.min(maxSec, Math.max(1, (idx + 1) * step));
        milestones.push({
          kind: "MILESTONE",
          sec: s,
          timeLabel: formatSecondsMMSS(s),
          label: ans?.unscored ? "Intro Submitted" : `Q${idx} Submitted`,
          detail: ans?.topic || ""
        });
      });
    }
    if (maxSec > 2) {
      milestones.push({
        kind: "MILESTONE",
        sec: maxSec,
        timeLabel: formatSecondsMMSS(maxSec),
        label: app?.flagged ? "Terminated" : "Final Submitted",
        detail: ""
      });
    }
  }

  return { breaches, milestones, durationHint: Math.max(1, maxSec || 30) };
}

function buildUnifiedInterviewVideoHtml(app) {
  const vid = app?.videoRecording;
  if (vid && vid.videoId) {
    const bytes = Number(vid.byteSize) || 0;
    const sizeText =
      bytes >= 1048576
        ? `${(bytes / (1024 * 1024)).toFixed(2)} MB`
        : `${Math.max(1, Math.round(bytes / 1024))} KB`;
    const { breaches, milestones, durationHint } = collectVideoTimelineMarkers(app);
    const durText = vid.durationSec ? formatSecondsMMSS(vid.durationSec) : "Full Session";
    const markerDotsHtml = [
      ...milestones.map((m) => {
        const pct = Math.min(99, Math.max(1, (m.sec / durationHint) * 100));
        return `<button type="button" class="ivp-marker-dot ivp-marker-milestone" data-seek-sec="${m.sec}" style="left:${pct.toFixed(2)}%;" title="${escapeHtml(`${m.timeLabel} • ${m.label}`)}"></button>`;
      }),
      ...breaches.map((b) => {
        const pct = Math.min(99, Math.max(1, (b.sec / durationHint) * 100));
        return `<button type="button" class="ivp-marker-dot ivp-marker-breach" data-seek-sec="${b.sec}" style="left:${pct.toFixed(2)}%;" title="${escapeHtml(`${b.timeLabel} • BREACH: ${b.label}${b.detail ? ` — ${b.detail}` : ""}`)}"></button>`;
      })
    ].join("");

    const jumpChipsHtml = [
      ...breaches.map(
        (b) => `<button type="button" class="ivp-jump-chip breach" data-seek-sec="${Math.max(0, b.sec - 2)}" title="${escapeHtml(b.detail || b.label)}">&#9679; ${escapeHtml(b.timeLabel)} ${escapeHtml(b.label)}</button>`
      ),
      ...milestones.map(
        (m) => `<button type="button" class="ivp-jump-chip milestone" data-seek-sec="${m.sec}" title="${escapeHtml(m.detail || m.label)}">&#9679; ${escapeHtml(m.timeLabel)} ${escapeHtml(m.label)}</button>`
      )
    ].join("");

    return `
      <div class="ivp-container" data-duration-hint="${durationHint}" data-breach-secs="${escapeHtml(JSON.stringify(breaches.map((b) => Math.max(0, b.sec - 2))))}" style="margin-top:12px;padding:12px;border-radius:10px;background:var(--bg-card);border:1px solid var(--border-subtle);">
        <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <strong style="font-size:12.5px;color:var(--accent);">Full Interview Video (Candidate + Interviewer Voices)</strong>
            <span class="chip violet" style="font-size:10.5px;">${escapeHtml(durText)}</span>
            <span class="chip" style="font-size:10.5px;background:var(--bg-elevated);border-color:var(--border-subtle);">${escapeHtml(sizeText)}</span>
            ${breaches.length > 0 ? `<span class="chip danger" style="font-size:10.5px;">${breaches.length} Breach Marker${breaches.length === 1 ? "" : "s"}</span>` : `<span class="chip emerald" style="font-size:10.5px;">0 Breaches</span>`}
          </div>
          <button type="button" class="btn btn-danger btn-sm admin-delete-single-video-btn" data-videoid="${escapeHtml(vid.videoId)}" style="padding:4px 10px;font-size:11px;">
            Delete Video
          </button>
        </div>

        <div class="ivp-player-shell">
          <video class="ivp-video-el" preload="metadata" playsinline src="${escapeHtml(apiUrl(`/api/media/video/${encodeURIComponent(vid.videoId)}`))}" data-duration-hint="${durationHint}"></video>
          <div class="ivp-white-bar">
            <div class="ivp-timeline" title="Click or drag anywhere on timeline • Red dots = breaches • Green dots = key timestamps">
              <div class="ivp-track">
                <div class="ivp-fill"></div>
                <div class="ivp-thumb"></div>
                ${markerDotsHtml}
              </div>
            </div>
            <div class="ivp-controls-row">
              <div class="ivp-controls-left">
                <button type="button" class="ivp-btn ivp-btn-play">Play</button>
                <span class="ivp-time-txt">00:00 / ${escapeHtml(formatSecondsMMSS(durationHint))}</span>
                ${breaches.length > 0 ? `<button type="button" class="ivp-btn ivp-btn-breach ivp-next-breach-btn">Next Breach &rarr;</button>` : ""}
              </div>
              <div class="ivp-controls-right">
                <button type="button" class="ivp-btn ivp-mute-btn">Mute</button>
                <input type="range" class="ivp-vol-slider" min="0" max="1" step="0.05" value="1" aria-label="Volume" />
                <select class="ivp-speed-sel" aria-label="Playback Speed">
                  <option value="1">1x</option>
                  <option value="1.25">1.25x</option>
                  <option value="1.5">1.5x</option>
                  <option value="2">2x</option>
                </select>
                <button type="button" class="ivp-btn ivp-fs-btn">Full</button>
              </div>
            </div>
          </div>
        </div>

        ${
          jumpChipsHtml
            ? `<div style="margin-top:10px;max-width:680px;margin-left:auto;margin-right:auto;">
                 <div style="font-size:11px;font-weight:700;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.04em;">Jump to Breaches &amp; Important Timestamps</div>
                 <div class="ivp-chapters-strip">${jumpChipsHtml}</div>
               </div>`
            : ""
        }
      </div>
    `;
  }
  if (app?.videoPurged) {
    return `
      <div style="margin-top:12px;padding:8px 12px;border-radius:8px;background:var(--bg-card);border:1px dashed var(--border-subtle);font-size:11.5px;color:var(--text-muted);">
        Interview video deleted from storage (scores, transcripts, code replay &amp; proctor logs preserved).
      </div>
    `;
  }
  return "";
}

function buildLeetCodeReplayWidgetHtml(app) {
  const sub = app?.codingSubmission;
  if (!sub) return "";
  const rawFrames =
    Array.isArray(sub.replayFrames) && sub.replayFrames.length > 0
      ? sub.replayFrames
      : [{ tMs: 0, code: sub.code || "", language: sub.language || "python" }];
  adminCodingReplayStore[app.id] = rawFrames;

  const lastIdx = Math.max(0, rawFrames.length - 1);
  const lastFrame =
    rawFrames[lastIdx] || { tMs: 0, code: sub.code || "", language: sub.language || "python" };
  return `
    <div class="lc-replay-card" data-appid="${escapeHtml(app.id)}" style="margin-top:12px;padding:12px;border-radius:10px;background:var(--emerald-soft);border:1px solid rgba(16,185,129,0.28);">
      <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap;">
        <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
          <strong style="font-size:12.5px;color:var(--emerald);">Live Code Recording</strong>
          <span class="chip emerald" style="font-size:10.5px;">${escapeHtml(sub.language || "code")}</span>
          <span class="chip" style="font-size:10.5px;background:var(--bg-card);border-color:var(--border-subtle);">${rawFrames.length} edit snapshot${rawFrames.length === 1 ? "" : "s"}</span>
          <span class="chip violet" style="font-size:10.5px;">Code Score: ${sub.score ?? "-"}/100</span>
        </div>
      </div>
      <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin-top:10px;">
        <button type="button" class="btn btn-primary btn-sm lc-play-btn" data-appid="${escapeHtml(app.id)}" style="padding:4px 10px;font-size:11.5px;">Play Replay</button>
        <button type="button" class="btn btn-secondary btn-sm lc-reset-btn" data-appid="${escapeHtml(app.id)}" style="padding:4px 9px;font-size:11.5px;">Reset</button>
        <select class="lc-speed-select voice-select" data-appid="${escapeHtml(app.id)}" style="padding:3px 7px;font-size:11.5px;">
          <option value="1">1x</option>
          <option value="2" selected>2x</option>
          <option value="4">4x</option>
          <option value="8">8x</option>
        </select>
        <input type="range" class="lc-scrubber" data-appid="${escapeHtml(app.id)}" min="0" max="${lastIdx}" value="${lastIdx}" style="flex:1;min-width:120px;cursor:pointer;" />
        <span class="lc-time-label mono" data-appid="${escapeHtml(app.id)}" style="font-size:11px;color:var(--text-muted);">Frame ${rawFrames.length}/${rawFrames.length} • ${formatReplayDurationMs(lastFrame.tMs)}</span>
      </div>
      <pre class="lc-code-viewport" data-appid="${escapeHtml(app.id)}" style="margin:10px 0 0 0;padding:12px;border-radius:8px;background:var(--code-bg);border:1px solid var(--code-border);color:var(--code-fg);font-size:12px;line-height:1.5;max-height:260px;overflow:auto;white-space:pre-wrap;word-break:break-word;">${escapeHtml(lastFrame.code || "")}</pre>
    </div>
  `;
}

function wireAdminReportMediaAndReplays(containerEl, activeReportModalAppId = null) {
  if (!containerEl) return;

  containerEl.querySelectorAll(".ivp-container").forEach((wrap) => {
    const video = wrap.querySelector(".ivp-video-el");
    const playBtn = wrap.querySelector(".ivp-btn-play");
    const muteBtn = wrap.querySelector(".ivp-mute-btn");
    const volSlider = wrap.querySelector(".ivp-vol-slider");
    const speedSel = wrap.querySelector(".ivp-speed-sel");
    const fsBtn = wrap.querySelector(".ivp-fs-btn");
    const timeline = wrap.querySelector(".ivp-timeline");
    const fill = wrap.querySelector(".ivp-fill");
    const thumb = wrap.querySelector(".ivp-thumb");
    const timeTxt = wrap.querySelector(".ivp-time-txt");
    const nextBreachBtn = wrap.querySelector(".ivp-next-breach-btn");
    if (!video) return;

    const hintDur = Math.max(1, Number(wrap.getAttribute("data-duration-hint")) || 30);
    let breachSecs = [];
    try {
      breachSecs = JSON.parse(wrap.getAttribute("data-breach-secs") || "[]");
    } catch {}
    let breachCursor = 0;

    const getTotalDuration = () => {
      const d = video.duration;
      return Number.isFinite(d) && d > 0 ? d : hintDur;
    };

    const syncProgressUi = () => {
      const total = getTotalDuration();
      const cur = Math.min(total, Math.max(0, video.currentTime || 0));
      const pct = Math.min(100, Math.max(0, (cur / total) * 100));
      if (fill) fill.style.width = `${pct.toFixed(2)}%`;
      if (thumb) thumb.style.left = `${pct.toFixed(2)}%`;
      if (timeTxt) {
        timeTxt.textContent = `${formatSecondsMMSS(Math.floor(cur))} / ${formatSecondsMMSS(Math.round(total))}`;
      }
      if (playBtn) {
        playBtn.textContent = video.paused || video.ended ? "Play" : "Pause";
      }
    };

    const seekAndPlayAt = (targetSec) => {
      const total = getTotalDuration();
      const clamped = Math.min(total, Math.max(0, Number(targetSec) || 0));
      try {
        video.currentTime = clamped;
      } catch {}
      syncProgressUi();
      video.play().catch(() => {});
    };

    const togglePlay = () => {
      if (video.paused || video.ended) {
        video.play().catch(() => {});
      } else {
        video.pause();
      }
    };

    video.addEventListener("click", togglePlay);
    playBtn?.addEventListener("click", togglePlay);
    video.addEventListener("play", syncProgressUi);
    video.addEventListener("pause", syncProgressUi);
    video.addEventListener("ended", syncProgressUi);
    video.addEventListener("timeupdate", syncProgressUi);
    video.addEventListener("loadedmetadata", syncProgressUi);
    video.addEventListener("durationchange", syncProgressUi);

    timeline?.addEventListener("click", (e) => {
      if (e.target.closest(".ivp-marker-dot")) return;
      const rect = timeline.getBoundingClientRect();
      if (!rect.width) return;
      const ratio = Math.min(1, Math.max(0, (e.clientX - rect.left) / rect.width));
      seekAndPlayAt(ratio * getTotalDuration());
    });

    wrap.querySelectorAll("[data-seek-sec]").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        seekAndPlayAt(Number(btn.getAttribute("data-seek-sec") || 0));
      });
    });

    nextBreachBtn?.addEventListener("click", () => {
      if (!breachSecs.length) return;
      const target = breachSecs[breachCursor % breachSecs.length];
      breachCursor = (breachCursor + 1) % breachSecs.length;
      seekAndPlayAt(target);
    });

    muteBtn?.addEventListener("click", () => {
      video.muted = !video.muted;
      if (muteBtn) muteBtn.textContent = video.muted ? "Unmute" : "Mute";
      if (volSlider) volSlider.value = video.muted ? "0" : String(video.volume);
    });

    volSlider?.addEventListener("input", () => {
      const v = Math.min(1, Math.max(0, Number(volSlider.value || 1)));
      video.volume = v;
      video.muted = v === 0;
      if (muteBtn) muteBtn.textContent = video.muted ? "Unmute" : "Mute";
    });

    speedSel?.addEventListener("change", () => {
      video.playbackRate = Math.max(0.5, Number(speedSel.value || 1));
    });

    fsBtn?.addEventListener("click", () => {
      const shell = wrap.querySelector(".ivp-player-shell") || video;
      if (document.fullscreenElement) {
        document.exitFullscreen().catch(() => {});
      } else if (shell.requestFullscreen) {
        shell.requestFullscreen().catch(() => {});
      }
    });
  });

  containerEl.querySelectorAll(".admin-delete-single-video-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const videoId = btn.getAttribute("data-videoid");
      if (!videoId) return;
      btn.disabled = true;
      btn.textContent = "Deleting...";
      try {
        const res = await deleteVideosFromServer([videoId], false);
        showToast(
          `Interview video deleted (${res.deletedCount || 1} file). ${Number(appState.serverConfig.storageRemainingMb || 0).toFixed(2)} MB remaining.`
        );
        renderAdminCompletedRolesView();
        renderAdminReportsView();
        renderAdminDashboardView();
        if (activeReportModalAppId) {
          openAdminCandidateReportModal(activeReportModalAppId);
        }
      } catch (e) {
        showToast(e?.message || "Could not delete interview video.");
        btn.disabled = false;
        btn.textContent = "Delete Video";
      }
    });
  });

  const renderFrameForApp = (appId, frameIdx) => {
    const frames = adminCodingReplayStore[appId] || [];
    if (frames.length === 0) return;
    const safeIdx = Math.max(0, Math.min(frames.length - 1, frameIdx));
    const frame = frames[safeIdx];
    const codeEl = containerEl.querySelector(`.lc-code-viewport[data-appid="${CSS.escape(appId)}"]`);
    const sliderEl = containerEl.querySelector(`.lc-scrubber[data-appid="${CSS.escape(appId)}"]`);
    const labelEl = containerEl.querySelector(`.lc-time-label[data-appid="${CSS.escape(appId)}"]`);
    if (codeEl) codeEl.textContent = frame.code || "";
    if (sliderEl) sliderEl.value = String(safeIdx);
    if (labelEl) {
      labelEl.textContent = `Frame ${safeIdx + 1}/${frames.length} • ${formatReplayDurationMs(frame.tMs)} (${frame.language || "code"})`;
    }
  };

  const stopReplay = (appId) => {
    if (activeCodingReplayTimers[appId]) {
      clearTimeout(activeCodingReplayTimers[appId]);
      delete activeCodingReplayTimers[appId];
    }
    const playBtn = containerEl.querySelector(`.lc-play-btn[data-appid="${CSS.escape(appId)}"]`);
    if (playBtn) playBtn.textContent = "Play Replay";
  };

  containerEl.querySelectorAll(".lc-play-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const appId = btn.getAttribute("data-appid");
      const frames = adminCodingReplayStore[appId] || [];
      if (frames.length === 0) return;

      if (activeCodingReplayTimers[appId]) {
        stopReplay(appId);
        return;
      }

      const sliderEl = containerEl.querySelector(`.lc-scrubber[data-appid="${CSS.escape(appId)}"]`);
      let curIdx = Number(sliderEl?.value || 0);
      if (curIdx >= frames.length - 1) {
        curIdx = 0;
        renderFrameForApp(appId, 0);
      }

      btn.textContent = "Pause";

      const stepNext = () => {
        if (curIdx >= frames.length - 1) {
          stopReplay(appId);
          return;
        }
        const nextIdx = curIdx + 1;
        const speedSel = containerEl.querySelector(`.lc-speed-select[data-appid="${CSS.escape(appId)}"]`);
        const speed = Math.max(1, Number(speedSel?.value || 2));
        const deltaMs = Math.max(0, (frames[nextIdx].tMs || 0) - (frames[curIdx].tMs || 0));
        const delayMs = Math.min(900, Math.max(45, Math.round(deltaMs / speed)));

        activeCodingReplayTimers[appId] = setTimeout(() => {
          curIdx = nextIdx;
          renderFrameForApp(appId, curIdx);
          stepNext();
        }, delayMs);
      };

      stepNext();
    });
  });

  containerEl.querySelectorAll(".lc-reset-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const appId = btn.getAttribute("data-appid");
      stopReplay(appId);
      renderFrameForApp(appId, 0);
    });
  });

  containerEl.querySelectorAll(".lc-scrubber").forEach((slider) => {
    slider.addEventListener("input", () => {
      const appId = slider.getAttribute("data-appid");
      stopReplay(appId);
      renderFrameForApp(appId, Number(slider.value || 0));
    });
  });
}

export function renderAdminDashboardView() {
  const activeRoles = appState.portalState.roles.filter(
    (r) => r.status !== "COMPLETED_RESULTS_RELEASED"
  );
  const completedRoles = appState.portalState.roles.filter(
    (r) => r.status === "COMPLETED_RESULTS_RELEASED"
  );
  const pendingApps = appState.portalState.applications.filter(
    (a) => a.status === "PENDING_ADMIN_VERIFICATION"
  );
  const completedAttempts = appState.portalState.applications.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  );

  document.getElementById("adminStatActiveRoles").textContent = String(activeRoles.length);
  document.getElementById("adminStatPendingApps").textContent = String(pendingApps.length);
  document.getElementById("adminStatTotalSubmissions").textContent = String(completedAttempts.length);
  document.getElementById("adminStatCompletedRoles").textContent = String(completedRoles.length);

  applyStorageStatsToDashboardDom();
}

export function renderAdminActiveRolesView() {
  const activeRoles = appState.portalState.roles.filter(
    (r) => r.status !== "COMPLETED_RESULTS_RELEASED"
  );
  const activeList = document.getElementById("adminActiveRolesList");

  if (activeRoles.length === 0) {
    activeList.innerHTML = `<div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);">No active roles. Click <strong>Create Role</strong> to publish one.</div>`;
    return;
  }

  activeList.innerHTML = activeRoles
    .map((role) => {
      const roleApps = appState.portalState.applications.filter((a) => a.roleId === role.id);
      const writtenCount = roleApps.filter(
        (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
      ).length;
      const isCountdown = role.status === "APPLICATIONS_CLOSED_COUNTDOWN";
      const ratio = computeDifficultyRatioBreakdown(role.level, role.questionCount || 3);

      return `
        <div class="course-card">
          <div style="display:flex;flex-direction:column;gap:8px;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              ${
                isCountdown
                  ? `<span class="chip amber">Applications Closed • Countdown Active</span>`
                  : `<span class="chip emerald">Open for Applications</span>`
              }
              <span class="chip violet">${escapeHtml(role.level)} (${ratio.resumePct}% Resume / ${ratio.unknownPct}% Role)</span>
            </div>
            <div style="font-size:16px;font-weight:700;">${escapeHtml(role.title)}</div>
            <div style="font-size:12.5px;color:var(--text-muted);">${escapeHtml(role.description)}</div>
            <div style="font-size:12px;color:var(--text-muted);">
              Questions: <strong>${ratio.totalCount}</strong> (${ratio.resumeCount} Resume + ${ratio.unknownCount} Role) • Applicants: <strong>${roleApps.length}</strong> • Taken: <strong>${writtenCount}</strong>
            </div>
            ${
              role.isTimedInterview && (role.timedStartIso || role.timedEndIso)
                ? `<div style="font-size:11.5px;color:var(--accent);font-weight:600;padding:6px 10px;border-radius:8px;background:var(--accent-soft);">
                     Timed Window: ${role.timedStartIso ? new Date(role.timedStartIso).toLocaleString() : "Now"} &rarr; ${role.timedEndIso ? new Date(role.timedEndIso).toLocaleString() : "Open"}
                   </div>`
                : `<div style="font-size:11.5px;color:var(--emerald);font-weight:600;">Access Policy: Untimed (Any Time Once)</div>`
            }
            ${
              isCountdown && role.deadlineIso
                ? `<div class="deadline-countdown-banner">
                     <span>Cutoff: ${new Date(role.deadlineIso).toLocaleDateString()}</span>
                     <strong class="live-role-countdown" data-deadline="${escapeHtml(role.deadlineIso)}">
                       ${escapeHtml(formatCountdownRemaining(role.deadlineIso))}
                     </strong>
                   </div>`
                : ""
            }
          </div>

          <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;flex-wrap:wrap;gap:8px;justify-content:space-between;align-items:center;">
            ${
              !isCountdown
                ? `<button type="button" class="btn btn-amber admin-open-deadline-modal-btn" data-roleid="${escapeHtml(role.id)}">
                     End Applications
                   </button>`
                : `<button type="button" class="btn btn-emerald admin-fastforward-deadline-btn" data-roleid="${escapeHtml(role.id)}">
                     Review &amp; Send Results
                   </button>`
            }
            <div style="display:flex;gap:8px;flex-wrap:wrap;">
              <button type="button" class="btn btn-secondary btn-sm admin-review-role-apps-btn" data-roleid="${escapeHtml(role.id)}">
                Verify (${roleApps.length})
              </button>
              <button type="button" class="btn btn-secondary btn-sm admin-inspect-role-btn" data-roleid="${escapeHtml(role.id)}">
                Results &amp; Selection
              </button>
              <button type="button" class="btn btn-danger btn-sm admin-attempt-delete-active-role-btn" data-roleid="${escapeHtml(role.id)}" title="Only completed roles can be deleted">
                Delete Role
              </button>
            </div>
          </div>
        </div>
      `;
    })
    .join("");

  activeList.querySelectorAll(".admin-open-deadline-modal-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      openAdminDeadlineModal(btn.getAttribute("data-roleid"));
    });
  });

  activeList.querySelectorAll(".admin-fastforward-deadline-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.selectedAdminReportRoleId = btn.getAttribute("data-roleid");
      savePortalAuthSession();
      navigateToAdminRoute("reports");
    });
  });

  activeList.querySelectorAll(".admin-review-role-apps-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.adminAppFilterRole = btn.getAttribute("data-roleid") || "ALL";
      savePortalAuthSession();
      navigateToAdminRoute("applications");
    });
  });

  activeList.querySelectorAll(".admin-inspect-role-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      appState.selectedAdminReportRoleId = btn.getAttribute("data-roleid");
      savePortalAuthSession();
      navigateToAdminRoute("reports");
    });
  });

  activeList.querySelectorAll(".admin-attempt-delete-active-role-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const r = appState.portalState.roles.find(
        (item) => item.id === btn.getAttribute("data-roleid")
      );
      showToast(
        `Running role "${r?.title || ""}" cannot be deleted yet. End applications, wait for the deadline to pass, and release results first.`
      );
    });
  });
}

function buildRoleStudentsTableHtml(role, apps, showActionCol = true, selectionOpts = null) {
  if (!apps || apps.length === 0) {
    return `<div class="stat-card" style="text-align:center;color:var(--text-muted);padding:18px;">No candidates match the current filter in this role.</div>`;
  }
  const selectable = Boolean(selectionOpts && selectionOpts.selectable);
  const selectedSet = selectionOpts?.selectedSet || new Set();
  return `
    <div class="excel-table-wrap">
      <table class="excel-marks-table">
        <thead>
          <tr>
            ${selectable ? `<th style="width:42px;text-align:center;">Select</th>` : ""}
            <th>Candidate</th>
            <th>Email</th>
            <th>College &amp; CGPA</th>
            <th>Proctoring</th>
            <th>Score</th>
            <th>Decision</th>
            ${showActionCol ? `<th style="text-align:right">Inspect Details</th>` : ""}
          </tr>
        </thead>
        <tbody>
          ${apps
            .map((a) => {
              const outcome = formatCandidateOutcomeBadge(a);
              const isAttempted = a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED";
              const isEligibleSelect = isAttempted && !a.flagged;
              const isChecked = selectedSet.has(a.id);
              const proctorText = a.flagged
                ? `<span style="color:var(--danger);font-weight:700;">Flagged (${a.proctorSummary?.totalViolationsCount || 0} strikes)</span>`
                : a.status === "ATTEMPT_COMPLETED"
                ? (a.proctorSummary?.totalViolationsCount || 0) > 0
                  ? `<span style="color:var(--amber);font-weight:700;">${a.proctorSummary.totalViolationsCount} Warning(s)</span>`
                  : `<span style="color:var(--emerald);font-weight:700;">Clean</span>`
                : "—";

              return `
                <tr class="${isAttempted ? "report-row-clickable open-cand-report-row" : "report-row-clickable open-cand-verify-row"}" data-appid="${escapeHtml(a.id)}">
                  ${
                    selectable
                      ? `<td style="text-align:center;">
                           ${
                             isEligibleSelect
                               ? `<input type="checkbox" class="report-cand-select-cb" data-appid="${escapeHtml(a.id)}" ${isChecked ? "checked" : ""} title="Select candidate for congratulations email; unselected evaluated applicants receive consoling email" />`
                               : `<span style="font-size:11px;color:var(--text-dim);">—</span>`
                           }
                         </td>`
                      : ""
                  }
                  <td><strong>${escapeHtml(a.fullName)}</strong></td>
                  <td>${escapeHtml(a.candidateEmail)}</td>
                  <td>${escapeHtml(a.college)} (${escapeHtml(a.cgpa)})</td>
                  <td>${proctorText}</td>
                  <td><strong>${a.totalScore !== undefined ? `${a.totalScore}/100` : "—"}</strong></td>
                  <td><span class="chip ${outcome.chipClass}" style="font-size:11px;">${escapeHtml(outcome.label)}</span></td>
                  ${
                    showActionCol
                      ? `<td style="text-align:right;">
                           <button type="button" class="btn btn-primary btn-sm ${isAttempted ? "open-cand-report-btn" : "open-cand-verify-btn"}" data-appid="${escapeHtml(a.id)}">
                             ${isAttempted ? "Details & Video" : "Inspect"}
                           </button>
                         </td>`
                      : ""
                  }
                </tr>
              `;
            })
            .join("")}
        </tbody>
      </table>
    </div>
  `;
}

export function closeAdminCandidateReportModal() {
  clearActiveCodingReplayTimers();
  const modal = document.getElementById("adminCandidateReportModalBackdrop");
  if (modal) {
    modal.querySelectorAll("video, audio").forEach((mediaEl) => {
      try {
        mediaEl.pause();
        mediaEl.muted = true;
        mediaEl.currentTime = 0;
        mediaEl.removeAttribute("src");
        mediaEl.load();
      } catch {}
    });
    const bodyEl = document.getElementById("candReportModalBody");
    if (bodyEl) bodyEl.innerHTML = "";
    modal.style.display = "none";
  }
}

export function openAdminCandidateReportModal(appId) {
  const app = (appState.portalState?.applications || []).find((a) => a.id === appId);
  if (!app) return;
  const role = (appState.portalState?.roles || []).find((r) => r.id === app.roleId);
  const outcome = formatCandidateOutcomeBadge(app);

  const pillEl = document.getElementById("candReportModalStatusPill");
  const titleEl = document.getElementById("candReportModalTitle");
  const subEl = document.getElementById("candReportModalSub");
  const bodyEl = document.getElementById("candReportModalBody");
  const modal = document.getElementById("adminCandidateReportModalBackdrop");
  if (!modal || !bodyEl) return;

  if (pillEl) {
    pillEl.className = `section-pill ${outcome.passed ? "emerald-pill" : ""}`;
    pillEl.textContent = outcome.label;
  }
  if (titleEl) titleEl.textContent = `${app.fullName} — ${role?.title || "Interview Report"}`;
  if (subEl) subEl.textContent = `${app.candidateEmail || ""} • ${app.mobile || ""} • ${app.college || ""} (CGPA ${app.cgpa || "-"})`;

  clearActiveCodingReplayTimers();

  const videoBlock =
    buildUnifiedInterviewVideoHtml(app) ||
    `<div style="margin-top:12px;padding:12px;border-radius:10px;background:var(--bg-card);border:1px dashed var(--border-subtle);font-size:12px;color:var(--text-muted);">
       No webcam interview recording available for this attempt.
     </div>`;

  bodyEl.innerHTML = `
    <div style="display:flex;align-items:center;justify-content:space-between;gap:14px;flex-wrap:wrap;padding:12px 14px;border-radius:12px;background:var(--bg-card);border:1px solid var(--border-subtle);">
      <div style="display:flex;align-items:center;gap:12px;min-width:0;">
        <img src="${app.photoDataUrl}" alt="Candidate" class="app-verify-photo" />
        <div style="min-width:0;">
          <div style="font-size:15px;font-weight:700;">${escapeHtml(app.fullName)}</div>
          <div style="font-size:12px;color:var(--text-muted);">${escapeHtml(app.cityState || "")} • ${escapeHtml(app.branch || "")} (${escapeHtml(app.gradYear || "")})</div>
          <div style="margin-top:5px;display:flex;gap:6px;flex-wrap:wrap;">
            <span class="chip ${outcome.chipClass}">${escapeHtml(outcome.label)}</span>
            ${app.totalScore !== undefined ? `<span class="chip violet">Final Score: ${app.totalScore}/100</span>` : ""}
          </div>
        </div>
      </div>
    </div>

    ${videoBlock}
    ${buildLeetCodeReplayWidgetHtml(app)}
    ${!app.flagged ? buildStage5CompositeBannerHtml(app) : ""}
    ${buildProctorBreakdownHtml(app)}
    ${
      !app.flagged && app.aiSummaryFeedback
        ? `<div style="margin-top:12px;padding:11px 13px;border-radius:10px;background:var(--accent-soft);border:1px solid rgba(59,130,246,0.22);font-size:12.5px;line-height:1.5;">
             <strong style="color:var(--accent);">AI Evaluation Summary:</strong> ${escapeHtml(app.aiSummaryFeedback)}
           </div>`
        : ""
    }
    ${buildStage4ReasoningTraceHtml(app)}
    ${
      (app.answers || []).length > 0
        ? `<details style="margin-top:12px;" open>
             <summary style="cursor:pointer;font-size:12.5px;font-weight:700;color:var(--text-main);">
               Question-by-Question Responses (${app.answers.length})
             </summary>
             <div style="margin-top:10px;display:flex;flex-direction:column;gap:8px;">
               ${app.answers
                 .map((ans, idx) => {
                   const isIntro = ans.unscored || ans.sourceType === "INTRO";
                   return `
                     <div style="background:var(--bg-card);padding:10px 12px;border-radius:10px;border:1px solid var(--border-subtle);">
                       <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;">
                         <strong style="font-size:12.5px;">${isIntro ? "Intro" : `Q${idx}`} (${escapeHtml(ans.sourceType || "ROLE")}): ${escapeHtml(ans.questionText)}</strong>
                         ${isIntro ? `<span class="chip amber" style="font-size:10.5px;">Unscored</span>` : `<span class="chip emerald" style="font-size:10.5px;">${ans.score ?? 0}/100</span>`}
                       </div>
                       <div style="font-size:12px;color:var(--text-muted);margin:6px 0;">"${escapeHtml(ans.transcript || "")}"</div>
                       ${
                         ans.feedback
                           ? `<div style="font-size:11.5px;color:var(--accent);margin-bottom:6px;"><strong>AI Note:</strong> ${escapeHtml(ans.feedback)}</div>`
                           : ""
                       }
                       ${
                         ans.audioDataUrl
                           ? `<audio controls src="${ans.audioDataUrl}" style="height:30px;max-width:100%;"></audio>`
                           : ""
                       }
                     </div>
                   `;
                 })
                 .join("")}
             </div>
           </details>`
        : ""
    }
  `;

  modal.style.display = "flex";
  wireAdminReportMediaAndReplays(bodyEl, app.id);
}

export function renderAdminCompletedRolesView() {
  const completedRoles = appState.portalState.roles.filter(
    (r) => r.status === "COMPLETED_RESULTS_RELEASED"
  );
  const compList = document.getElementById("adminCompletedRolesList");
  const detailContainer = document.getElementById("adminCompletedSelectedRoleContainer");

  if (completedRoles.length === 0) {
    if (compList) {
      compList.innerHTML = `<div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);padding:24px;">No roles have been marked Completed yet. Finalize a cycle from Running Roles, or review conducted roles in Placement Reports.</div>`;
    }
    if (detailContainer) detailContainer.innerHTML = "";
    return;
  }

  if (
    !appState.selectedAdminCompletedRoleId ||
    !completedRoles.some((r) => r.id === appState.selectedAdminCompletedRoleId)
  ) {
    appState.selectedAdminCompletedRoleId = completedRoles[0].id;
  }

  if (compList) {
    compList.innerHTML = completedRoles
      .map((role) => {
        const isSelected = role.id === appState.selectedAdminCompletedRoleId;
        const roleApps = appState.portalState.applications.filter(
          (a) =>
            a.roleId === role.id &&
            (a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED")
        );
        const vidCount = roleApps.filter((a) => a.videoRecording && a.videoRecording.videoId).length;
        return `
          <div class="course-card clickable-stat-card" data-select-completed-role="${escapeHtml(role.id)}" style="${isSelected ? "border-color:var(--emerald);box-shadow:var(--shadow-card);" : ""}">
            <div>
              <span class="chip emerald">${isSelected ? "Selected • Results Released" : "Results Released"}</span>
              <div style="font-size:16px;font-weight:700;margin-top:6px;">${escapeHtml(role.title)}</div>
              <p style="font-size:12.5px;color:var(--text-muted);margin-top:4px;">
                Evaluated: <strong>${roleApps.length}</strong> • Videos: <strong>${vidCount}</strong> • Completed ${new Date(role.completedAtIso || Date.now()).toLocaleDateString()}
              </p>
            </div>
            <div style="display:flex;gap:8px;flex-wrap:wrap;padding-top:10px;border-top:1px solid var(--border-subtle);">
              <button type="button" class="btn btn-emerald btn-sm admin-download-excel-btn" data-roleid="${escapeHtml(role.id)}">
                Export Excel
              </button>
              <button type="button" class="btn btn-secondary btn-sm admin-select-completed-roster-btn" data-roleid="${escapeHtml(role.id)}">
                ${isSelected ? "Viewing Roster" : "Show Candidates"}
              </button>
              ${
                (!role.deadlineIso || new Date(role.deadlineIso).getTime() <= Date.now()) &&
                role.status === "COMPLETED_RESULTS_RELEASED"
                  ? `<button type="button" class="btn btn-danger btn-sm admin-delete-completed-role-btn" data-roleid="${escapeHtml(role.id)}">
                       Delete Role
                     </button>`
                  : ""
              }
            </div>
          </div>
        `;
      })
      .join("");

    compList.querySelectorAll("[data-select-completed-role]").forEach((card) => {
      card.addEventListener("click", (e) => {
        if (e.target.closest("button")) return;
        appState.selectedAdminCompletedRoleId = card.getAttribute("data-select-completed-role");
        renderAdminCompletedRolesView();
      });
    });

    compList.querySelectorAll(".admin-download-excel-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        downloadRoleExcelSpreadsheet(btn.getAttribute("data-roleid"));
      });
    });

    compList.querySelectorAll(".admin-select-completed-roster-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        appState.selectedAdminCompletedRoleId = btn.getAttribute("data-roleid");
        renderAdminCompletedRolesView();
      });
    });

    compList.querySelectorAll(".admin-delete-completed-role-btn").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        openDeleteCompletedRoleModal(btn.getAttribute("data-roleid"));
      });
    });
  }

  const selectedRole = completedRoles.find((r) => r.id === appState.selectedAdminCompletedRoleId);
  if (detailContainer && selectedRole) {
    const roleApps = (appState.portalState.applications || []).filter((a) => a.roleId === selectedRole.id);
    detailContainer.innerHTML = `
      <div class="course-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;">
          <div>
            <span class="chip violet">${escapeHtml(selectedRole.category || "General")} • ${escapeHtml(selectedRole.level || "Medium")} Ratio</span>
            <h4 style="font-size:17px;font-weight:700;margin-top:4px;">${escapeHtml(selectedRole.title)} — Candidate Evaluation Roster</h4>
            <p style="font-size:12px;color:var(--text-muted);margin-top:2px;">Click any student row to inspect their Pass/Fail decision, AI grading, and recorded test video.</p>
          </div>
          <button type="button" class="btn btn-emerald btn-sm" id="completedSelectedExportBtn">Export Excel</button>
        </div>
        ${buildRoleStudentsTableHtml(selectedRole, roleApps, true)}
      </div>
    `;

    document.getElementById("completedSelectedExportBtn")?.addEventListener("click", () => {
      downloadRoleExcelSpreadsheet(selectedRole.id);
    });

    detailContainer.querySelectorAll(".open-cand-report-row, .open-cand-report-btn").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        openAdminCandidateReportModal(el.getAttribute("data-appid"));
      });
    });

    detailContainer.querySelectorAll(".open-cand-verify-row, .open-cand-verify-btn").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        openAdminApplicationDetailModal(el.getAttribute("data-appid"));
      });
    });
  }
}

export function openDeleteCompletedRoleModal(roleId) {
  const role = appState.portalState.roles.find((r) => r.id === roleId);
  if (!role) return;
  const deadlinePassed = !role.deadlineIso || new Date(role.deadlineIso).getTime() <= Date.now();
  if (role.status !== "COMPLETED_RESULTS_RELEASED" || !deadlinePassed) {
    showToast("Only completed roles whose deadline has passed and results are released can be deleted.");
    return;
  }

  const modal = document.getElementById("adminDeleteRoleConfirmModalBackdrop");
  const targetInput = document.getElementById("deleteRoleConfirmTargetId");
  const descEl = document.getElementById("deleteRoleConfirmDesc");
  if (!modal || !targetInput) return;

  const appCount = (appState.portalState.applications || []).filter((a) => a.roleId === role.id).length;
  const videoCount = (appState.portalState.applications || []).filter(
    (a) => a.roleId === role.id && a.videoRecording && a.videoRecording.videoId
  ).length;

  targetInput.value = role.id;
  if (descEl) {
    descEl.textContent = `Role "${role.title}" has passed its deadline and released results. Deleting it permanently removes this role, ${appCount} application(s), and ${videoCount} interview video recording(s) from storage.`;
  }
  modal.style.display = "flex";
}

export function closeDeleteCompletedRoleModal() {
  const modal = document.getElementById("adminDeleteRoleConfirmModalBackdrop");
  const targetInput = document.getElementById("deleteRoleConfirmTargetId");
  if (targetInput) targetInput.value = "";
  if (modal) modal.style.display = "none";
}

export async function executeDeleteCompletedRole() {
  const roleId = document.getElementById("deleteRoleConfirmTargetId")?.value;
  const confirmBtn = document.getElementById("confirmDeleteRoleActionBtn");
  if (!roleId) return;

  if (confirmBtn) {
    confirmBtn.disabled = true;
    confirmBtn.textContent = "Deleting Role...";
  }
  try {
    const resp = await fetch(apiUrl(`/api/roles/${encodeURIComponent(roleId)}`), {
      method: "DELETE",
      credentials: "include"
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.ok) {
      showToast(data?.detail || "Unable to delete role. Only completed roles with results released can be deleted.");
      return;
    }

    if (data.state) {
      appState.portalState = data.state;
      try {
        localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
      } catch {}
    } else {
      appState.portalState.roles = (appState.portalState.roles || []).filter((r) => r.id !== roleId);
      appState.portalState.applications = (appState.portalState.applications || []).filter(
        (a) => a.roleId !== roleId
      );
    }

    if (data.storageMetrics) {
      appState.serverConfig = { ...appState.serverConfig, ...data.storageMetrics };
    }
    if (appState.selectedAdminReportRoleId === roleId) {
      appState.selectedAdminReportRoleId = null;
    }
    if (portalSyncBus) {
      try {
        portalSyncBus.postMessage({ type: "STATE_UPDATED", timestamp: Date.now() });
      } catch {}
    }

    closeDeleteCompletedRoleModal();
    renderAdminCompletedRolesView();
    renderAdminDashboardView();
    showToast(
      `Deleted "${data.deletedRoleTitle || "role"}" (${data.deletedApplicationsCount || 0} applications, ${data.deletedVideosCount || 0} videos). ${Number(appState.serverConfig.storageRemainingMb || 0).toFixed(2)} MB left.`
    );
  } catch (e) {
    console.error("[Delete Role] Error:", e);
    showToast("Failed to delete role from database.");
  } finally {
    if (confirmBtn) {
      confirmBtn.disabled = false;
      confirmBtn.textContent = "Yes, Delete Role";
    }
  }
}

function toLocalDateTimeInputStr(isoOrDate) {
  const d = isoOrDate ? new Date(isoOrDate) : new Date();
  if (Number.isNaN(d.getTime())) return "";
  const yyyy = d.getFullYear();
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const hh = String(d.getHours()).padStart(2, "0");
  const min = String(d.getMinutes()).padStart(2, "0");
  return `${yyyy}-${mm}-${dd}T${hh}:${min}`;
}

export function openAdminDeadlineModal(roleId) {
  const role = appState.portalState.roles.find((r) => r.id === roleId);
  if (!role) return;

  const minDateStr = getMinimumSelectableCalendarDate();
  document.getElementById("deadlineModalRoleId").value = role.id;
  document.getElementById("deadlineModalRoleTitle").textContent = `End Applications — ${role.title}`;

  const picker = document.getElementById("deadlineDatePicker");
  if (picker) {
    picker.min = minDateStr;
    picker.value = minDateStr;
  }

  const startInp = document.getElementById("deadlineStartDateTimeInput");
  const endInp = document.getElementById("deadlineEndDateTimeInput");
  const nowStart = new Date(Date.now() + 5 * 60000);
  const plus2Days = new Date(Date.now() + 2 * 86400000);
  if (startInp) {
    startInp.value = role.timedStartIso
      ? toLocalDateTimeInputStr(role.timedStartIso)
      : toLocalDateTimeInputStr(nowStart);
  }
  if (endInp) {
    endInp.value = role.timedEndIso
      ? toLocalDateTimeInputStr(role.timedEndIso)
      : toLocalDateTimeInputStr(plus2Days);
  }

  const initMode = role.isTimedInterview ? "TIMED" : "IMMEDIATE";
  document.querySelectorAll("#deadlineModeSegmented [data-deadline-mode]").forEach((btn) => {
    btn.classList.toggle("active", btn.getAttribute("data-deadline-mode") === initMode);
  });
  const immediateWrap = document.getElementById("deadlineImmediateNoteWrap");
  const timedWrap = document.getElementById("deadlineTimedRangeWrap");
  const untimedWrap = document.getElementById("deadlineUntimedDateWrap");
  if (immediateWrap) immediateWrap.style.display = initMode === "IMMEDIATE" ? "block" : "none";
  if (timedWrap) timedWrap.style.display = initMode === "TIMED" ? "block" : "none";
  if (untimedWrap) untimedWrap.style.display = initMode === "FLEXIBLE" ? "block" : "none";
  if (picker) picker.required = initMode === "FLEXIBLE";

  document.getElementById("deadlineValidationError").style.display = "none";
  document.getElementById("adminDeadlineModalBackdrop").style.display = "flex";
}

function openAdminResumeFitModal(appId) {
  const app = appState.portalState.applications.find((a) => a.id === appId);
  if (!app || !app.resumeMatchAnalysis) return;
  const fit = app.resumeMatchAnalysis;
  const role = appState.portalState.roles.find((r) => r.id === app.roleId);

  const titleEl = document.getElementById("resumeFitModalTitle");
  const bodyEl = document.getElementById("resumeFitModalBody");
  const modal = document.getElementById("adminResumeFitModalBackdrop");

  if (titleEl) {
    titleEl.textContent = `${app.fullName} — Objective AI Fit for ${role?.title || "Role"}`;
  }
  if (bodyEl) {
    bodyEl.innerHTML = `
      <div style="display:flex;align-items:center;justify-content:space-between;background:var(--bg-subtle);padding:14px;border-radius:10px;border:1px solid var(--border-subtle);margin-top:10px;flex-wrap:wrap;gap:10px;">
        <div>
          <div style="font-size:11.5px;color:var(--text-muted);font-weight:600;">OVERALL RESUME &amp; SKILLS MATCH</div>
          <div style="font-size:28px;font-weight:700;color:${fit.matchPercentage >= 75 ? "var(--emerald)" : fit.matchPercentage >= 50 ? "var(--amber)" : "var(--danger)"};">
            ${fit.matchPercentage}%
          </div>
          ${
            typeof fit.skillCoveragePct === "number" ||
            typeof fit.projectRelevancePct === "number"
              ? `<div style="font-size:11.5px;color:var(--text-muted);margin-top:4px;">
                   Skills Coverage: <strong>${fit.skillCoveragePct ?? "-"}%</strong> • Project Depth: <strong>${fit.projectRelevancePct ?? "-"}%</strong>
                 </div>`
              : ""
          }
        </div>
        <div style="text-align:right;">
          <span class="chip ${fit.matchPercentage >= 75 ? "emerald" : fit.matchPercentage >= 50 ? "amber" : "danger"}">
            ${fit.matchPercentage >= 75 ? "Strong Role Alignment" : fit.matchPercentage >= 50 ? "Moderate Alignment" : "Low Alignment"}
          </span>
        </div>
      </div>

      <div style="margin-top:14px;">
        <strong style="font-size:12.5px;color:var(--emerald);">Matched Technical Competencies:</strong>
        <div class="skills-tag-cloud">
          ${(fit.matchedSkills || []).map((s) => `<span class="skill-match-tag">${escapeHtml(s)}</span>`).join("") || '<span style="font-size:12px;color:var(--text-muted);">None detected</span>'}
        </div>
      </div>

      <div style="margin-top:12px;">
        <strong style="font-size:12.5px;color:var(--danger);">Missing / Recommended Role Topics:</strong>
        <div class="skills-tag-cloud">
          ${(fit.missingSkills || []).map((s) => `<span class="skill-missing-tag">${escapeHtml(s)}</span>`).join("") || '<span style="font-size:12px;color:var(--text-muted);">None</span>'}
        </div>
      </div>

      <div class="resume-fit-summary-box">
        <strong style="display:block;margin-bottom:6px;color:var(--text-main);">Objective Role Fit Analysis:</strong>
        ${escapeHtml(fit.matchSummary || "No detailed summary available.")}
      </div>
      ${
        Array.isArray(fit.competencyScores) && fit.competencyScores.length > 0
          ? `<div style="margin-top:12px;">
               <strong style="font-size:12.5px;display:block;margin-bottom:6px;">JD Competency Evidence Matrix:</strong>
               <div style="display:flex;flex-direction:column;gap:6px;max-height:190px;overflow-y:auto;">
                 ${fit.competencyScores
                   .map(
                     (cs) => `
                   <div style="padding:8px 10px;border-radius:8px;background:var(--bg-subtle);border:1px solid var(--border-subtle);font-size:12px;">
                     <div style="display:flex;justify-content:space-between;">
                       <strong>${escapeHtml(cs.competency)}</strong>
                       <span style="color:${cs.met ? "var(--emerald)" : "var(--danger)"};font-weight:700;">${cs.score ?? 0}/100</span>
                     </div>
                     <div style="color:var(--text-muted);margin-top:2px;">${escapeHtml(cs.evidence || "")}</div>
                   </div>
                 `
                   )
                   .join("")}
               </div>
             </div>`
          : ""
      }
    `;
  }
  if (modal) modal.style.display = "flex";
}

async function applyApplicationVerificationDecision(appId, decisionStatus) {
  const app = appState.portalState.applications.find((a) => a.id === appId);
  if (!app) return;
  if (decisionStatus === "APPROVED_FOR_INTERVIEW") {
    const wasReverify = app.status === "IDENTITY_REVIEW_REQUIRED";
    app.status = "APPROVED_FOR_INTERVIEW";
    app.flagged = false;
    app.violationReason = "";
    app.identityReviewReason = "";
    app.verifiedAtIso = new Date().toISOString();
    await savePortalDatabase();
    const role = appState.portalState.roles.find((r) => r.id === app.roleId);
    sendLifecycleEmail(
      "APPLICATION_APPROVED",
      {
        candidateEmail: app.candidateEmail,
        candidateName: app.fullName,
        roleTitle: role?.title || "Technical Role",
        difficultyLevel: role?.level || "Medium"
      },
      wasReverify ? `Re-verified & unlocked ${app.fullName}` : `Approved ${app.fullName}`
    );
  }
  renderEntireApp();
}

export function closeAdminApplicationDetailModal() {
  const modal = document.getElementById("adminApplicationDetailModalBackdrop");
  if (modal) modal.style.display = "none";
}

export function openAdminApplicationDetailModal(appId) {
  const app = (appState.portalState?.applications || []).find((a) => a.id === appId);
  if (!app) return;
  const role = (appState.portalState?.roles || []).find((r) => r.id === app.roleId);
  const outcome = formatCandidateOutcomeBadge(app);
  const resumeInfo = sanitizeResumeText(app.resumeProjects);

  const badgeEl = document.getElementById("appDetailModalRoleBadge");
  const titleEl = document.getElementById("appDetailModalTitle");
  const bodyEl = document.getElementById("appDetailModalBody");
  const actionsSlot = document.getElementById("appDetailModalActionsSlot");
  const modal = document.getElementById("adminApplicationDetailModalBackdrop");
  if (!modal || !bodyEl) return;

  if (badgeEl) badgeEl.textContent = role?.title || "Candidate Application";
  if (titleEl) titleEl.textContent = app.fullName || "Applicant Details";

  const canAct = app.status === "PENDING_ADMIN_VERIFICATION" || app.status === "IDENTITY_REVIEW_REQUIRED";
  const fit = app.resumeMatchAnalysis;

  bodyEl.innerHTML = `
    <div style="display:flex;align-items:center;gap:14px;padding:12px;border-radius:12px;background:var(--bg-card);border:1px solid var(--border-subtle);">
      <img src="${app.photoDataUrl}" alt="Candidate" class="app-verify-photo" />
      <div style="min-width:0;flex:1;">
        <div style="font-size:15.5px;font-weight:700;overflow-wrap:anywhere;">${escapeHtml(app.fullName)}</div>
        <div style="font-size:12px;color:var(--text-muted);overflow-wrap:anywhere;">${escapeHtml(app.candidateEmail)}</div>
        <div style="font-size:12px;color:var(--emerald);font-weight:600;margin-top:2px;">${escapeHtml(app.mobile)}</div>
        <div style="display:flex;gap:6px;flex-wrap:wrap;margin-top:6px;">
          <span class="chip ${outcome.chipClass}" style="font-size:11px;">${escapeHtml(outcome.label)}</span>
          ${
            fit && typeof fit.matchPercentage === "number"
              ? `<button type="button" class="badge-fit-match ${fit.matchPercentage >= 75 ? "high" : fit.matchPercentage >= 50 ? "medium" : "low"}" id="detailModalFitTriggerBtn">
                   AI Match: ${fit.matchPercentage}%
                 </button>`
              : ""
          }
        </div>
      </div>
    </div>

    ${
      app.status === "IDENTITY_REVIEW_REQUIRED"
        ? `<div style="margin-top:12px;padding:11px 12px;border-radius:10px;background:var(--danger-soft);border:1px solid rgba(239,68,68,0.28);font-size:12px;">
             <strong style="color:var(--danger);">Identity Gate Alert:</strong> ${escapeHtml(app.identityReviewReason || "Live webcam verification failed")}<br/>
             <div style="display:flex;gap:10px;align-items:center;margin-top:8px;flex-wrap:wrap;">
               ${app.identityFailedFrameDataUrl ? `<img src="${app.identityFailedFrameDataUrl}" alt="Failed Frame" style="width:76px;height:56px;object-fit:cover;border-radius:6px;border:1px solid var(--danger);" />` : ""}
               <a href="${escapeHtml(apiUrl(`/api/identity/log/${encodeURIComponent(app.id)}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;text-decoration:none;">
                 Inspect identity_log_${escapeHtml(app.id)}.json &nearr;
               </a>
             </div>
           </div>`
        : ""
    }

    ${
      app.scheduledSlot?.displayLabel
        ? `<div style="margin-top:10px;font-size:12px;color:var(--emerald);padding:8px 11px;border-radius:10px;background:var(--emerald-soft);border:1px solid rgba(16,185,129,0.25);">
             Confirmed Slot: <strong>${escapeHtml(app.scheduledSlot.displayLabel)}</strong> •
             <a href="${escapeHtml(apiUrl(`/api/scheduling/artifact/${encodeURIComponent(app.scheduledSlot.confirmationHtmlFile || "")}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;">Ticket &nearr;</a>
           </div>`
        : ""
    }

    <div style="margin-top:12px;padding:12px;border-radius:10px;background:var(--bg-card);border:1px solid var(--border-subtle);font-size:12.5px;display:flex;flex-direction:column;gap:6px;">
      <div><strong>College:</strong> ${escapeHtml(app.college)}</div>
      <div><strong>Branch &amp; Year:</strong> ${escapeHtml(app.branch)} (${escapeHtml(app.gradYear)}) • <strong>CGPA: ${escapeHtml(app.cgpa)}</strong></div>
      <div><strong>Location:</strong> ${escapeHtml(app.address)}, ${escapeHtml(app.cityState)}</div>
    </div>

    <div style="margin-top:12px;">
      <strong style="font-size:12px;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.04em;display:block;margin-bottom:5px;">Technical Skills</strong>
      <div class="modal-resume-fulltext">${escapeHtml(app.skills || "—")}</div>
    </div>

    <div style="margin-top:12px;">
      <strong style="font-size:12px;color:var(--text-dim);text-transform:uppercase;letter-spacing:0.04em;display:block;margin-bottom:5px;">Resume Content &amp; Projects</strong>
      <div class="modal-resume-fulltext" style="${resumeInfo.isCorruptedBinary ? "color:var(--amber);border-color:rgba(245,158,11,0.35);" : ""}">
        ${escapeHtml(resumeInfo.cleanText || "—")}
      </div>
    </div>
  `;

  if (actionsSlot) {
    if (canAct) {
      const approveLabel = app.status === "IDENTITY_REVIEW_REQUIRED" ? "Clear Identity & Unlock" : "Approve & Unlock";
      actionsSlot.innerHTML = `
        <button type="button" class="btn btn-emerald" id="modalApproveAppBtn">${approveLabel}</button>
      `;
      document.getElementById("modalApproveAppBtn")?.addEventListener("click", async () => {
        closeAdminApplicationDetailModal();
        await applyApplicationVerificationDecision(app.id, "APPROVED_FOR_INTERVIEW");
      });
    } else {
      actionsSlot.innerHTML = "";
    }
  }

  document.getElementById("detailModalFitTriggerBtn")?.addEventListener("click", () => {
    openAdminResumeFitModal(app.id);
  });

  modal.style.display = "flex";
}

export function renderAdminApplicationsView() {
  const filterSelect = document.getElementById("adminAppFilterRoleSelect");
  const currentVal = appState.adminAppFilterRole || filterSelect?.value || "ALL";
  if (filterSelect) {
    filterSelect.innerHTML =
      `<option value="ALL">All Roles</option>` +
      appState.portalState.roles
        .map((r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title)}</option>`)
        .join("");
    const validOption =
      currentVal === "ALL" || appState.portalState.roles.some((r) => r.id === currentVal);
    filterSelect.value = validOption ? currentVal : "ALL";
    appState.adminAppFilterRole = filterSelect.value;
  }

  const queueSelect = document.getElementById("adminVerifyQueueSelect");
  const queueFilter = queueSelect?.value || appState.adminVerifyAttemptFilter || "ALL";
  appState.adminVerifyAttemptFilter = queueFilter;
  if (queueSelect) queueSelect.value = queueFilter;

  const minSlider = document.getElementById("autoScheduleMinScoreInput");
  const minBadge = document.getElementById("autoScheduleMinScoreBadge");
  const minFitPct = minSlider ? parseInt(minSlider.value || "50", 10) || 0 : (appState.adminVerifyMinFitPct ?? 50);
  appState.adminVerifyMinFitPct = minFitPct;
  if (minBadge) minBadge.textContent = `${minFitPct}%`;

  const roleFiltered = appState.portalState.applications.filter(
    (a) => (filterSelect?.value || "ALL") === "ALL" || a.roleId === filterSelect.value
  );

  const attemptFiltered = roleFiltered.filter((a) => {
    if (queueFilter === "FIRST_TIME") return a.status === "PENDING_ADMIN_VERIFICATION";
    if (queueFilter === "REVERIFY") return a.status === "IDENTITY_REVIEW_REQUIRED";
    if (queueFilter === "APPROVED") {
      return (
        a.status === "APPROVED_FOR_INTERVIEW" ||
        a.status === "ATTEMPT_COMPLETED" ||
        a.status === "ATTEMPT_FLAGGED"
      );
    }
    return a.status !== "REJECTED";
  });

  const apps = attemptFiltered.filter((a) => {
    const pct = Number(a.resumeMatchAnalysis?.matchPercentage ?? 0);
    return pct >= minFitPct;
  });

  const actionableCount = apps.filter(
    (a) =>
      (a.status === "PENDING_ADMIN_VERIFICATION" && !a.scheduledSlot) ||
      a.status === "IDENTITY_REVIEW_REQUIRED"
  ).length;
  const reverifyTotal = roleFiltered.filter((a) => a.status === "IDENTITY_REVIEW_REQUIRED").length;
  const summaryEl = document.getElementById("verifyMatchingCountSummary");
  if (summaryEl) {
    summaryEl.textContent = `Showing ${apps.length} of ${attemptFiltered.length} application(s) with AI Fit >= ${minFitPct}% (${actionableCount} awaiting pass/slot${reverifyTotal > 0 ? `, ${reverifyTotal} identity re-verification` : ""}).`;
  }

  const listEl = document.getElementById("adminApplicationsQueueList");
  if (!listEl) return;

  if (apps.length === 0) {
    listEl.innerHTML = `
      <div class="stat-card" style="grid-column:1/-1;text-align:center;color:var(--text-muted);padding:24px;">
        No applications match AI Fit &ge; ${minFitPct}% under this queue filter. Drag the Min Fit bar lower or switch queue tabs.
      </div>
    `;
    return;
  }

  listEl.innerHTML = apps
    .map((app) => {
      const role = appState.portalState.roles.find((r) => r.id === app.roleId);
      let statusBadge = "";
      let actionButtons = "";

      if (app.status === "PENDING_ADMIN_VERIFICATION") {
        statusBadge = `<span class="chip amber">Pending First Attempt</span>`;
        actionButtons = `
          <button type="button" class="btn btn-emerald btn-sm approve-app-btn" data-appid="${escapeHtml(app.id)}">
            Approve Pass
          </button>
        `;
      } else if (app.status === "IDENTITY_REVIEW_REQUIRED") {
        statusBadge = `<span class="chip danger">Re-Verification Required</span>`;
        actionButtons = `
          <button type="button" class="btn btn-emerald btn-sm approve-app-btn" data-appid="${escapeHtml(app.id)}">
            Unlock Next Attempt
          </button>
        `;
      } else if (app.status === "APPROVED_FOR_INTERVIEW") {
        statusBadge = `<span class="chip emerald">Approved</span>`;
      } else if (app.status === "ATTEMPT_COMPLETED") {
        const outcome = formatCandidateOutcomeBadge(app);
        statusBadge = `<span class="chip ${outcome.chipClass}">${app.totalScore}/100 • ${escapeHtml(outcome.passed ? "Pass" : "Fail")}</span>`;
      } else if (app.status === "ATTEMPT_FLAGGED") {
        statusBadge = `<span class="chip danger">Flagged</span>`;
      }

      const fit = app.resumeMatchAnalysis;
      let fitBadgeHtml = "";
      if (fit && typeof fit.matchPercentage === "number") {
        const pct = fit.matchPercentage;
        const tierClass = pct >= 75 ? "high" : pct >= 50 ? "medium" : "low";
        fitBadgeHtml = `
          <button type="button" class="badge-fit-match ${tierClass} view-resume-fit-btn" data-appid="${escapeHtml(app.id)}" title="Inspect Objective AI Role Alignment">
            AI Match: ${pct}%
          </button>
        `;
      }

      const resumeInfo = sanitizeResumeText(app.resumeProjects);
      const alertLine =
        app.status === "IDENTITY_REVIEW_REQUIRED"
          ? `<div style="font-size:11.5px;color:var(--danger);font-weight:600;padding:6px 9px;border-radius:8px;background:var(--danger-soft);">
               Identity Alert: ${escapeHtml(app.identityReviewReason || "Webcam check flagged")}
             </div>`
          : app.scheduledSlot?.displayLabel
          ? `<div style="font-size:11.5px;color:var(--emerald);font-weight:600;padding:6px 9px;border-radius:8px;background:var(--emerald-soft);">
               Slot: ${escapeHtml(app.scheduledSlot.displayLabel)}
             </div>`
          : "";

      return `
        <div class="app-verify-card" data-open-verify-detail="${escapeHtml(app.id)}">
          <div style="display:flex;flex-direction:column;gap:10px;min-width:0;">
            <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
              <span class="chip violet">${escapeHtml(role?.title || "Role")}</span>
              <div style="display:flex;align-items:center;gap:6px;">
                ${fitBadgeHtml}
                ${statusBadge}
              </div>
            </div>

            <div class="app-verify-top">
              <img src="${app.photoDataUrl}" alt="Candidate" class="app-verify-photo" />
              <div style="min-width:0;">
                <div style="font-size:15.5px;font-weight:700;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(app.fullName)}</div>
                <div style="font-size:12px;color:var(--text-muted);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${escapeHtml(app.candidateEmail)}</div>
                <div style="font-size:12px;color:var(--emerald);font-weight:600;margin-top:2px;">
                  ${escapeHtml(app.mobile)}
                </div>
              </div>
            </div>

            ${alertLine}

            <div class="verify-summary-box">
              <div style="white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">
                <strong>College:</strong> ${escapeHtml(app.college)} • ${escapeHtml(app.branch)} (${escapeHtml(app.gradYear)}) • <strong>CGPA: ${escapeHtml(app.cgpa)}</strong>
              </div>
              <div class="verify-clamp-2">
                <strong>Skills:</strong> ${escapeHtml(app.skills || "—")}
              </div>
              <div class="verify-clamp-2" style="${resumeInfo.isCorruptedBinary ? "color:var(--amber);" : ""}">
                <strong>Resume:</strong> ${escapeHtml(resumeInfo.excerpt)}
              </div>
            </div>
          </div>

          <div class="verify-card-footer">
            <button type="button" class="btn btn-secondary btn-sm open-verify-detail-btn" data-appid="${escapeHtml(app.id)}">
              View Full Details
            </button>
            ${actionButtons ? `<div style="display:flex;gap:6px;flex-wrap:wrap;">${actionButtons}</div>` : ""}
          </div>
        </div>
      `;
    })
    .join("");

  listEl.querySelectorAll("[data-open-verify-detail]").forEach((card) => {
    card.addEventListener("click", (e) => {
      if (e.target.closest("button")) return;
      openAdminApplicationDetailModal(card.getAttribute("data-open-verify-detail"));
    });
  });

  listEl.querySelectorAll(".open-verify-detail-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openAdminApplicationDetailModal(btn.getAttribute("data-appid"));
    });
  });

  listEl.querySelectorAll(".view-resume-fit-btn").forEach((btn) => {
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      openAdminResumeFitModal(btn.getAttribute("data-appid"));
    });
  });

  listEl.querySelectorAll(".approve-app-btn").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      await applyApplicationVerificationDecision(btn.getAttribute("data-appid"), "APPROVED_FOR_INTERVIEW");
    });
  });
}

export function renderAdminReportsView() {
  clearActiveCodingReplayTimers();
  const statsRow = document.getElementById("adminReportSummaryStats");
  const pillsBar = document.getElementById("adminReportRoleSelectorBar");
  const container = document.getElementById("adminSelectedRoleReportContainer");

  const roles = appState.portalState?.roles || [];
  const allApps = appState.portalState?.applications || [];
  const attendedAll = allApps.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  );
  const passedAll = attendedAll.filter((a) => formatCandidateOutcomeBadge(a).passed);

  if (statsRow) {
    statsRow.innerHTML = `
      <div class="stat-card">
        <div class="stat-card-header"><span class="stat-label">ROLES CONDUCTED</span></div>
        <div class="stat-value">${roles.length}</div>
        <div class="stat-card-footer">${roles.filter((r) => r.status === "COMPLETED_RESULTS_RELEASED").length} finalized cycles</div>
      </div>
      <div class="stat-card">
        <div class="stat-card-header"><span class="stat-label">TOTAL APPLICANTS</span></div>
        <div class="stat-value" style="color: var(--accent)">${allApps.length}</div>
        <div class="stat-card-footer">Across all roles</div>
      </div>
      <div class="stat-card">
        <div class="stat-card-header"><span class="stat-label">INTERVIEWS ATTENDED</span></div>
        <div class="stat-value" style="color: var(--amber)">${attendedAll.length}</div>
        <div class="stat-card-footer">Evaluated &amp; recorded</div>
      </div>
      <div class="stat-card">
        <div class="stat-card-header"><span class="stat-label">PASSED / SELECTED</span></div>
        <div class="stat-value" style="color: var(--emerald)">${passedAll.length}</div>
        <div class="stat-card-footer">${attendedAll.length ? Math.round((passedAll.length / attendedAll.length) * 100) : 0}% pass rate</div>
      </div>
    `;
  }

  if (
    appState.selectedAdminReportRoleId !== "ALL" &&
    !roles.some((r) => r.id === appState.selectedAdminReportRoleId)
  ) {
    appState.selectedAdminReportRoleId = "ALL";
  }

  if (pillsBar) {
    pillsBar.innerHTML = `
      <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
        <label for="adminReportRoleSelectDropdown" style="font-size:12.5px;font-weight:700;color:var(--text-muted);">Select Conducted Role:</label>
        <select id="adminReportRoleSelectDropdown" class="voice-select" aria-label="Select conducted role" style="min-width:260px;">
          <option value="ALL">All Conducted Roles (${roles.length})</option>
          ${roles
            .map(
              (r) => `<option value="${escapeHtml(r.id)}">${escapeHtml(r.title)} (${r.status === "COMPLETED_RESULTS_RELEASED" ? "Dispatched" : r.status === "APPLICATIONS_CLOSED_COUNTDOWN" ? "Ended • Pending" : "Open"})</option>`
            )
            .join("")}
        </select>
      </div>
    `;
    const dd = document.getElementById("adminReportRoleSelectDropdown");
    if (dd) {
      dd.value = appState.selectedAdminReportRoleId || "ALL";
      dd.addEventListener("change", (e) => {
        appState.selectedAdminReportRoleId = e.target.value || "ALL";
        savePortalAuthSession();
        renderAdminReportsView();
      });
    }
  }

  if (roles.length === 0) {
    container.innerHTML = `<div class="stat-card" style="text-align:center;color:var(--text-muted);">No roles conducted yet.</div>`;
    return;
  }

  if (appState.selectedAdminReportRoleId === "ALL") {
    container.innerHTML = `
      <div class="course-card">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:10px;margin-bottom:14px;">
          <div>
            <h4 style="font-size:17px;font-weight:700;">Role Results &amp; Recruitment Selection Blocks</h4>
            <p style="font-size:12px;color:var(--text-muted);margin-top:2px;">Click any role block below to filter evaluated applicants by score cutoff, pick Selected candidates, and dispatch recruitment notifications.</p>
          </div>
        </div>

        <div class="active-roles-grid">
          ${roles
            .map((r) => {
              const rApps = allApps.filter((a) => a.roleId === r.id);
              const rAttended = rApps.filter(
                (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
              );
              const rSelected = rAttended.filter(
                (a) =>
                  String(a.selectionDecision || "").toLowerCase() === "selected" ||
                  (!a.selectionDecision && formatCandidateOutcomeBadge(a).passed)
              );
              const topScore = rAttended.reduce((mx, a) => Math.max(mx, Number(a.totalScore || 0)), 0);
              const stageBadge =
                r.status === "COMPLETED_RESULTS_RELEASED"
                  ? `<span class="chip emerald" style="font-size:10.5px;">Results Dispatched</span>`
                  : r.status === "APPLICATIONS_CLOSED_COUNTDOWN"
                  ? `<span class="chip amber" style="font-size:10.5px;">Ended • Results Pending</span>`
                  : `<span class="chip violet" style="font-size:10.5px;">Open Applications</span>`;

              return `
                <div class="role-card select-summary-role-row" data-roleid="${escapeHtml(r.id)}" style="cursor:pointer;">
                  <div style="display:flex;flex-direction:column;gap:8px;">
                    <div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">
                      <span class="chip violet">${escapeHtml(r.category || "General")} • ${escapeHtml(r.level || "Medium")}</span>
                      ${stageBadge}
                    </div>
                    <h4 style="font-size:16px;font-weight:700;">${escapeHtml(r.title)}</h4>
                    <div style="display:flex;gap:12px;flex-wrap:wrap;font-size:12.5px;color:var(--text-muted);">
                      <span>Applicants: <strong style="color:var(--text-main);">${rApps.length}</strong></span>
                      <span>Attended: <strong style="color:var(--text-main);">${rAttended.length}</strong></span>
                      <span>Top Score: <strong style="color:var(--emerald);">${rAttended.length ? `${topScore}/100` : "—"}</strong></span>
                      <span>Selected: <strong style="color:var(--accent);">${rSelected.length}</strong></span>
                    </div>
                  </div>
                  <div style="padding-top:10px;border-top:1px solid var(--border-subtle);display:flex;justify-content:flex-end;">
                    <button type="button" class="btn btn-primary btn-sm select-summary-role-btn" data-roleid="${escapeHtml(r.id)}">
                      Open Roster &amp; Selection &rarr;
                    </button>
                  </div>
                </div>
              `;
            })
            .join("")}
        </div>
      </div>
    `;

    container.querySelectorAll(".select-summary-role-row, .select-summary-role-btn").forEach((el) => {
      el.addEventListener("click", (e) => {
        e.stopPropagation();
        appState.selectedAdminReportRoleId = el.getAttribute("data-roleid") || "ALL";
        savePortalAuthSession();
        renderAdminReportsView();
      });
    });
    return;
  }

  const role = roles.find((r) => r.id === appState.selectedAdminReportRoleId);
  if (!role) return;

  const roleApps = allApps.filter((a) => a.roleId === role.id);
  const attendedCount = roleApps.filter(
    (a) => a.status === "ATTEMPT_COMPLETED" || a.status === "ATTEMPT_FLAGGED"
  ).length;
  const passedCount = roleApps.filter((a) => formatCandidateOutcomeBadge(a).passed).length;

  const scoreCutoff = Number(appState.adminReportScoreCutoff ?? appState.serverConfig?.passScoreCutoff ?? 65);
  const filterEnabled = appState.adminReportFilterEnabled !== false;
  if (!appState.adminReportSelectedByRole) appState.adminReportSelectedByRole = {};
  if (!Array.isArray(appState.adminReportSelectedByRole[role.id])) {
    appState.adminReportSelectedByRole[role.id] = roleApps
      .filter(
        (a) =>
          (a.status === "ATTEMPT_COMPLETED" && !a.flagged) &&
          (a.selectionDecision === "Selected" || Number(a.totalScore || 0) >= scoreCutoff)
      )
      .map((a) => a.id);
  }
  const selectedSet = new Set(appState.adminReportSelectedByRole[role.id]);

  const displayedApps = filterEnabled
    ? roleApps.filter((a) => Number(a.totalScore ?? -1) >= scoreCutoff)
    : roleApps;

  const isRoleOpen = role.status === "OPEN_FOR_APPLICATIONS";
  const cycleChip =
    role.status === "COMPLETED_RESULTS_RELEASED"
      ? `<span class="chip emerald">Results Dispatched</span>`
      : role.status === "APPLICATIONS_CLOSED_COUNTDOWN"
      ? `<span class="chip amber">Ended • Results Pending</span>`
      : `<span class="chip violet">Open Running</span>`;

  container.innerHTML = `
    <div class="course-card">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
        <div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            <span class="chip violet">${escapeHtml(role.category)} • ${escapeHtml(role.level)} Track</span>
            ${cycleChip}
          </div>
          <h3 style="font-size:18px;font-weight:700;margin-top:6px;">${escapeHtml(role.title)}</h3>
          <p style="font-size:12.5px;color:var(--text-muted);margin-top:2px;">
            Showing <strong>${displayedApps.length}</strong> of <strong>${roleApps.length}</strong> applicants (${attendedCount} evaluated, ${selectedSet.size} marked Selected) — Click any student to inspect violations, scores &amp; video popup.
          </p>
        </div>
        <div style="display:flex;gap:8px;flex-wrap:wrap;">
          <button type="button" id="adminRoleBackToAllBtn" class="btn btn-secondary btn-sm">
            &larr; All Role Blocks
          </button>
          <button type="button" id="adminRoleExportExcelBtn" class="btn btn-secondary btn-sm">
            Export Excel
          </button>
        </div>
      </div>

      <div class="pipeline-control-bar" style="margin-top:12px;">
        <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
          <div style="display:flex;align-items:center;gap:10px;flex-wrap:wrap;">
            <div class="slider-threshold-wrap" title="Minimum Interview Score % Filter">
              <span class="slider-label-cap">Min Score</span>
              <input type="range" id="adminReportScoreCutoffInput" class="sleek-range-slider" min="0" max="100" step="5" value="${scoreCutoff}" />
              <span id="adminReportScoreCutoffBadge" class="chip violet" style="min-width:44px;text-align:center;">&ge; ${scoreCutoff}%</span>
            </div>
            <button type="button" id="adminReportFilterToggleBtn" class="btn ${filterEnabled ? "btn-primary" : "btn-secondary"} btn-sm">
              ${filterEnabled ? "Filter Active (&ge; Score)" : "Showing All"}
            </button>
            <button type="button" id="adminReportAutoSelectBtn" class="btn btn-secondary btn-sm">
              Select &ge; ${scoreCutoff}%
            </button>
          </div>
          <div style="display:flex;align-items:center;gap:8px;flex-wrap:wrap;">
            ${
              isRoleOpen
                ? `<button type="button" id="adminReportEndAppsNowBtn" class="btn btn-amber btn-sm">
                     End Applications First
                   </button>`
                : ""
            }
            <button type="button" id="adminSendSelectionResultsBtn" class="btn btn-emerald btn-sm" ${isRoleOpen ? "disabled title=\"End applications first before dispatching final results\"" : ""}>
              Send Selected &amp; Consoling Results (${selectedSet.size} Selected)
            </button>
          </div>
        </div>
      </div>

      ${buildRoleStudentsTableHtml(role, displayedApps, true, { selectable: true, selectedSet })}
    </div>
  `;

  document.getElementById("adminRoleBackToAllBtn")?.addEventListener("click", () => {
    appState.selectedAdminReportRoleId = "ALL";
    savePortalAuthSession();
    renderAdminReportsView();
  });

  document.getElementById("adminRoleExportExcelBtn")?.addEventListener("click", () => {
    downloadRoleExcelSpreadsheet(role.id);
  });

  const scoreSlider = document.getElementById("adminReportScoreCutoffInput");
  scoreSlider?.addEventListener("input", () => {
    const val = parseInt(scoreSlider.value || "80", 10) || 0;
    appState.adminReportScoreCutoff = val;
    appState.adminReportSelectedByRole[role.id] = roleApps
      .filter((a) => a.status === "ATTEMPT_COMPLETED" && !a.flagged && Number(a.totalScore || 0) >= val)
      .map((a) => a.id);
    renderAdminReportsView();
  });

  document.getElementById("adminReportFilterToggleBtn")?.addEventListener("click", () => {
    appState.adminReportFilterEnabled = !filterEnabled;
    renderAdminReportsView();
  });

  document.getElementById("adminReportAutoSelectBtn")?.addEventListener("click", () => {
    appState.adminReportSelectedByRole[role.id] = roleApps
      .filter(
        (a) =>
          a.status === "ATTEMPT_COMPLETED" &&
          !a.flagged &&
          Number(a.totalScore || 0) >= scoreCutoff
      )
      .map((a) => a.id);
    renderAdminReportsView();
  });

  container.querySelectorAll(".report-cand-select-cb").forEach((cb) => {
    cb.addEventListener("click", (e) => e.stopPropagation());
    cb.addEventListener("change", () => {
      const aid = cb.getAttribute("data-appid");
      const next = new Set(appState.adminReportSelectedByRole[role.id] || []);
      if (cb.checked) next.add(aid);
      else next.delete(aid);
      appState.adminReportSelectedByRole[role.id] = Array.from(next);
      const sendBtn = document.getElementById("adminSendSelectionResultsBtn");
      if (sendBtn) {
        sendBtn.textContent = `Send Selected & Consoling Results (${next.size} Selected)`;
      }
    });
  });

  document.getElementById("adminReportEndAppsNowBtn")?.addEventListener("click", () => {
    openAdminDeadlineModal(role.id);
  });

  document.getElementById("adminSendSelectionResultsBtn")?.addEventListener("click", async () => {
    if (role.status === "OPEN_FOR_APPLICATIONS") {
      showToast("End applications for this role first before dispatching results.");
      return;
    }
    const chosenIds = new Set(appState.adminReportSelectedByRole[role.id] || []);
    let selCount = 0;
    let rejCount = 0;
    roleApps.forEach((a) => {
      if (a.status === "ATTEMPT_COMPLETED" && !a.flagged) {
        if (chosenIds.has(a.id)) {
          a.selectionDecision = "Selected";
          selCount += 1;
        } else {
          a.selectionDecision = "Not Selected";
          rejCount += 1;
        }
      } else if (a.status === "ATTEMPT_FLAGGED" || a.flagged) {
        a.selectionDecision = "Flagged (Disqualified)";
        rejCount += 1;
      }
    });
    await savePortalDatabase();
    releaseRoleResultsImmediately(role.id, true, "reports");
    showToast(
      `Dispatched results for "${role.title}": ${selCount} Selected congratulatory + ${rejCount} empathetic non-selection notices.`
    );
  });

  container.querySelectorAll(".open-cand-report-row, .open-cand-report-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openAdminCandidateReportModal(el.getAttribute("data-appid"));
    });
  });

  container.querySelectorAll(".open-cand-verify-row, .open-cand-verify-btn").forEach((el) => {
    el.addEventListener("click", (e) => {
      e.stopPropagation();
      openAdminApplicationDetailModal(el.getAttribute("data-appid"));
    });
  });
}

export function downloadRoleExcelSpreadsheet(roleId) {
  const role = appState.portalState.roles.find((r) => r.id === roleId);
  if (!role) return;

  const roleApps = appState.portalState.applications.filter((a) => a.roleId === role.id);
  const headers = [
    "Role Title",
    "Difficulty Ratio",
    "Candidate Name",
    "Email",
    "Mobile Number",
    "Address",
    "City & State",
    "College",
    "Branch",
    "CGPA",
    "Status",
    "Proctoring",
    "Total Violations",
    "Multiple Faces / Half-Face",
    "Not In Camera",
    "Camera Covered",
    "Phone / Device",
    "Out of Tab",
    "Window Focus Lost",
    "Fullscreen Exits",
    "Copy / Paste Attempts",
    "Identity Mismatch",
    "Max Absence (sec)",
    "Resume Score",
    "Interview Score",
    "Final Score",
    "Identity Gate Cleared",
    "Decision",
    "Question Breakdown"
  ];

  const csvRows = [headers.join(",")];
  roleApps.forEach((a) => {
    const p = a.proctorSummary || {};
    const qSummary = (a.answers || [])
      .map((ans, idx) =>
        ans.unscored || ans.sourceType === "INTRO"
          ? `Intro: Unscored`
          : `Q${idx}: ${ans.score ?? 0}/100`
      )
      .join(" | ");
    const row = [
      role.title,
      role.level,
      a.fullName,
      a.candidateEmail,
      a.mobile,
      a.address,
      a.cityState,
      a.college,
      a.branch,
      a.cgpa,
      a.status,
      a.flagged ? `FLAGGED (${a.violationReason})` : "VERIFIED",
      p.totalViolationsCount ?? 0,
      p.multipleFacesCount ?? 0,
      p.notInCameraCount ?? 0,
      p.cameraCoveredCount ?? 0,
      p.phoneDetectedCount ?? 0,
      p.tabSwitchCount ?? 0,
      p.windowBlurCount ?? 0,
      p.fullscreenExitCount ?? 0,
      p.copyPasteAttemptCount ?? 0,
      p.identityMismatchCount ?? 0,
      p.maxContinuousAbsenceSec ?? 0,
      a.resumeScore ?? a.resumeMatchAnalysis?.matchPercentage ?? "N/A",
      a.interviewResponseScore ?? a.totalScore ?? "N/A",
      a.totalScore !== undefined ? String(a.totalScore) : "N/A",
      a.identityVerifiedAtGate ? "YES" : "NO",
      a.selectionDecision || "Pending",
      qSummary || "N/A"
    ].map((cell) => `"${String(cell ?? "").replace(/"/g, '""')}"`);
    csvRows.push(row.join(","));
  });

  const csvContent = "\uFEFF" + csvRows.join("\r\n");
  const blob = new Blob([csvContent], { type: "text/csv;charset=utf-8;" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  const safeName = role.title.toLowerCase().replace(/[^a-z0-9]+/g, "_");
  a.href = url;
  a.download = `${safeName}_scores.csv`;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);

  showToast(`Exported Excel sheet for "${role.title}".`);
}

export async function renderAdminSecurityView() {
  const container = document.getElementById("securityHashAuditTable");
  if (!container) return;

  await refreshDynamicStorageStatsFromServer();
  const storageStats = getLiveDatabaseStorageSummary();

  const emailConfigured = Boolean(
    appState.serverConfig.emailConfigured || appState.serverConfig.gmailConfigured
  );
  const senderDisplay = appState.serverConfig.emailBrandName
    ? `${appState.serverConfig.emailBrandName} <${appState.serverConfig.gmailSenderEmail || ""}>`
    : appState.serverConfig.gmailSenderEmail || "Configured in server environment";
  const emailStatusTxt = emailConfigured
    ? `<span class="chip emerald" style="font-size:11px;">Live Delivery Active (${escapeHtml(senderDisplay)})</span>`
    : `<span class="chip amber" style="font-size:11px;">In-App Preview Active (No external sender configured)</span>`;

  let outboxHtml = "";
  let elogItems = [];
  try {
    const elog = await callBackendApi("/api/email/logs");
    elogItems = Array.isArray(elog?.recentEmails) ? elog.recentEmails : [];
    if (elogItems.length > 0) {
      outboxHtml = `
        <div class="hash-audit-item" style="margin-top:12px;">
          <strong style="display:block;margin-bottom:8px;">Recent Candidate Notifications (${elogItems.length}):</strong>
          ${elogItems
            .slice(0, 10)
            .map((m, idx) => {
              const isSent = [
                "SENT_VIA_BREVO_API",
                "SENT_VIA_SMTP_RELAY",
                "SENT_VIA_GMAIL_SMTP"
              ].includes(m.status);
              const badgeCls = isSent ? "emerald" : "amber";
              const badgeTxt = isSent ? "Delivered" : "Preview Only";
              return `
                <div style="font-size:12px;display:flex;justify-content:space-between;align-items:center;padding:6px 0;border-bottom:1px solid var(--border-subtle);gap:8px;flex-wrap:wrap;">
                  <span><strong>${escapeHtml(m.eventType)}</strong> &rarr; ${escapeHtml(m.recipient)}</span>
                  <span style="display:inline-flex;align-items:center;gap:8px;">
                    <span class="chip ${badgeCls}" style="font-size:10px;">${badgeTxt}</span>
                    <button type="button" class="btn btn-secondary btn-sm admin-preview-email-btn" data-idx="${idx}">Preview</button>
                  </span>
                </div>
              `;
            })
            .join("")}
        </div>
      `;
    } else {
      outboxHtml = `
        <div class="hash-audit-item" style="margin-top:12px;color:var(--text-muted);font-size:12.5px;">
          No candidate email notifications have been sent yet.
        </div>
      `;
    }
  } catch {}

  container.innerHTML = `
    <div class="hash-audit-item" style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
      <div>
        <div style="font-size:13.5px;font-weight:700;">Interview Media &amp; Storage Usage</div>
        <div style="font-size:12.5px;color:var(--text-muted);margin-top:3px;">
          ${storageStats.usedMb.toFixed(2)} MB Used / ${storageStats.maxMb} MB Cap • ${storageStats.remainingMb.toFixed(2)} MB Available (${storageStats.videoCount} video${storageStats.videoCount === 1 ? "" : "s"})
        </div>
      </div>
      <button type="button" id="settingsOpenStorageBtn" class="btn btn-secondary btn-sm">
        Manage Videos &amp; Storage
      </button>
    </div>

    <div class="hash-audit-item" style="margin-top:10px;">
      <div style="display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:8px;">
        <strong>Automated Candidate Email Status</strong>
        ${emailStatusTxt}
      </div>
      <div style="font-size:12px;color:var(--text-muted);margin-top:6px;">
        Application confirmations, approvals, cutoff deadlines, and result announcements are sent automatically to each applicant's application email.
      </div>
    </div>

    ${outboxHtml}

    <div class="hash-audit-item" style="margin-top:12px;border:1px solid rgba(239,68,68,0.35);background:rgba(239,68,68,0.04);display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:12px;">
      <div>
        <div style="font-size:13.5px;font-weight:700;color:var(--danger);">Factory Hard Reset (Wipe All DB &amp; Restore Default Admin)</div>
        <div style="font-size:12px;color:var(--text-muted);margin-top:2px;">
          Permanently wipes all roles, applications, candidate accounts, interview videos, and notification logs. Restores default administrator password (<code>Admin@2026</code>).
        </div>
      </div>
      <button type="button" id="openResetPortalConfirmBtn" class="btn btn-danger btn-sm">
        Factory Hard Reset
      </button>
    </div>
  `;

  container.querySelectorAll(".admin-preview-email-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = elogItems[Number(btn.getAttribute("data-idx"))];
      if (!m) return;
      openEmailPreviewModal(
        apiUrl(`/api/email/preview/${encodeURIComponent(m.previewHtmlFile || "")}`),
        m.subject || m.eventType || "Candidate Email",
        `Recipient: ${m.recipient || ""}`
      );
    });
  });

  document.getElementById("settingsOpenStorageBtn")?.addEventListener("click", openAdminStorageManagerModal);
  document.getElementById("openResetPortalConfirmBtn")?.addEventListener("click", openResetPortalConfirmModal);
}

function openResetPortalConfirmModal() {
  const modal = document.getElementById("adminResetPortalConfirmModalBackdrop");
  if (modal) modal.style.display = "flex";
}

function closeResetPortalConfirmModal() {
  const modal = document.getElementById("adminResetPortalConfirmModalBackdrop");
  if (modal) modal.style.display = "none";
}

async function executeFullPortalReset() {
  const btn = document.getElementById("confirmResetPortalActionBtn");
  if (btn) {
    btn.disabled = true;
    btn.textContent = "Factory Resetting Database...";
  }
  try {
    await callBackendApi("/api/admin/reset-portal", { method: "POST" });
    try {
      localStorage.removeItem(STORAGE_KEY_V7);
    } catch {}
    try {
      localStorage.removeItem(DEVICE_ACCOUNTS_KEY);
    } catch {}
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
    await savePortalDatabase();
    closeResetPortalConfirmModal();
    if (portalSyncBus) {
      try {
        portalSyncBus.postMessage({ type: "PORTAL_HARD_RESET", timestamp: Date.now() });
      } catch {}
    }
    showToast("Portal factory hard reset complete. Default admin login restored (Admin@2026).");
    signOutPortal();
  } catch (e) {
    console.error("[Reset Portal] Error:", e);
    showToast("Failed to reset portal data.");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.textContent = "Yes, Factory Hard Reset";
    }
  }
}

function updateStorageModalMetricsDom(metrics, videos = []) {
  const maxMb = Number(metrics?.maxStorageMb || appState.serverConfig.maxStorageMb || 1024);
  const usedMb = Number(metrics?.storageUsedMb ?? getLiveDatabaseStorageSummary().usedMb);
  const remMb = Number(metrics?.storageRemainingMb ?? Math.max(0, maxMb - usedMb));
  const mediaMb = Number(metrics?.mediaUsedMb ?? 0);
  const vidCount = Number(metrics?.videoCount ?? videos.length);

  const usedEl = document.getElementById("modalStorageUsedText");
  const limitEl = document.getElementById("modalStorageLimitText");
  const countEl = document.getElementById("modalRecordingsCount");
  const mediaSizeEl = document.getElementById("modalAudioSizeBytes");

  if (usedEl) usedEl.textContent = `${usedMb.toFixed(2)} MB`;
  if (limitEl) limitEl.textContent = `Cap: ${maxMb} MB • Left: ${remMb.toFixed(2)} MB`;
  if (countEl) countEl.textContent = String(vidCount);
  if (mediaSizeEl) {
    mediaSizeEl.textContent =
      mediaMb >= 1 ? `${mediaMb.toFixed(2)} MB` : `${Math.round(mediaMb * 1024)} KB`;
  }
}

async function refreshStorageModalFromServer() {
  const data = await callBackendApi("/api/media/videos");
  if (data && data.ok) {
    appState.latestModalVideosCache = Array.isArray(data.videos) ? data.videos : [];
    appState.serverConfig = {
      ...appState.serverConfig,
      storageUsedMb: data.storageUsedMb,
      storageRemainingMb: data.storageRemainingMb,
      maxStorageMb: data.maxStorageMb,
      mediaUsedMb: data.mediaUsedMb,
      stateUsedMb: data.stateUsedMb,
      videoCount: data.videoCount
    };
    updateStorageModalMetricsDom(data, appState.latestModalVideosCache);
    renderStorageRecordingsList(appState.latestModalVideosCache);
    applyStorageStatsToDashboardDom();
  } else {
    updateStorageModalMetricsDom(getLiveDatabaseStorageSummary(), appState.latestModalVideosCache);
    renderStorageRecordingsList(appState.latestModalVideosCache);
  }
}

export async function openAdminStorageManagerModal() {
  const modal = document.getElementById("adminStorageModalBackdrop");
  if (!modal) return;
  modal.style.display = "flex";
  const container = document.getElementById("modalRecordingsListContainer");
  if (container && appState.latestModalVideosCache.length === 0) {
    container.innerHTML = `<div style="text-align:center;padding:24px;color:var(--text-muted);font-size:13px;">Loading stored interview videos from storage...</div>`;
  }
  await refreshStorageModalFromServer();
}

export function closeAdminStorageManagerModal() {
  const modal = document.getElementById("adminStorageModalBackdrop");
  if (modal) {
    modal.querySelectorAll("video, audio").forEach((m) => {
      try {
        m.pause();
        m.currentTime = 0;
        m.removeAttribute("src");
        m.load();
      } catch {}
    });
    modal.style.display = "none";
  }
  renderAdminDashboardView();
}

function renderStorageRecordingsList(recordings) {
  const container = document.getElementById("modalRecordingsListContainer");
  const deleteBtn = document.getElementById("modalDeleteSelectedBtn");
  const selectAllCb = document.getElementById("modalSelectAllRecordingsCheckbox");

  if (selectAllCb) selectAllCb.checked = false;
  if (deleteBtn) {
    deleteBtn.disabled = true;
    deleteBtn.textContent = "Delete Selected";
  }
  if (!container) return;

  if (!recordings || recordings.length === 0) {
    container.innerHTML = `
      <div style="text-align:center;padding:36px 16px;color:var(--text-muted);background:var(--bg-subtle);border-radius:10px;border:1px dashed var(--border-subtle);">
        <strong style="font-size:14px;color:var(--text-main);">All Interview Videos Cleaned Up</strong>
        <p style="font-size:12px;margin-top:4px;">No interview video files are currently occupying database storage. Transcripts, scores, code replays, and proctoring logs remain preserved.</p>
      </div>
    `;
    return;
  }

  container.innerHTML = recordings
    .map((rec) => {
      const vidId = rec.videoId || rec.key;
      const sizeStr =
        rec.sizeMb >= 1 ? `${Number(rec.sizeMb).toFixed(2)} MB` : `${rec.sizeKb || 1} KB`;
      return `
    <div class="recording-row-item" id="recRow_${escapeHtml(vidId)}">
      <div style="display:flex;align-items:center;gap:10px;min-width:0;flex:1;">
        <input type="checkbox" class="rec-item-checkbox" data-rec-key="${escapeHtml(vidId)}" style="width:16px;height:16px;cursor:pointer;" />
        <div class="recording-info-col">
          <div class="recording-cand-name">${escapeHtml(rec.candidateName || "Candidate")} <span style="font-size:11px;font-weight:500;color:var(--text-muted);">(${escapeHtml(rec.candidateEmail || "")})</span></div>
          <div class="recording-cand-sub">
            <span class="chip violet" style="font-size:10px;padding:2px 7px;">${escapeHtml(rec.roleTitle || "Assessment")}</span>
            <span>• ${rec.durationSec ? `${rec.durationSec}s Full Video` : "Full Session Video"}</span>
            <span class="chip emerald" style="font-size:10px;padding:2px 7px;">Score: ${rec.score != null ? rec.score : "-"}</span>
          </div>
        </div>
      </div>
      <div class="recording-audio-col">
        <video controls preload="metadata" src="${escapeHtml(apiUrl(rec.url))}" style="height:48px;width:132px;border-radius:6px;background:#000;object-fit:cover;"></video>
        <span class="chip" style="font-size:11px;background:var(--bg-elevated);border-color:var(--border-subtle);">${escapeHtml(sizeStr)}</span>
        <button type="button" class="btn btn-danger btn-sm" data-rec-delete-key="${escapeHtml(vidId)}" title="Delete this video" style="padding:5px 9px;">
          Delete
        </button>
      </div>
    </div>
  `;
    })
    .join("");

  container.querySelectorAll(".rec-item-checkbox").forEach((cb) => {
    cb.addEventListener("change", () => {
      const row = document.getElementById(`recRow_${cb.getAttribute("data-rec-key")}`);
      if (row) row.classList.toggle("selected", cb.checked);
      updateDeleteSelectedButtonState();
    });
  });

  container.querySelectorAll("[data-rec-delete-key]").forEach((btn) => {
    btn.addEventListener("click", async (e) => {
      e.stopPropagation();
      const key = btn.getAttribute("data-rec-delete-key");
      await executeDeleteAudioRecordings([key]);
    });
  });
}

function updateDeleteSelectedButtonState() {
  const checked = document.querySelectorAll(".rec-item-checkbox:checked");
  const deleteBtn = document.getElementById("modalDeleteSelectedBtn");
  if (deleteBtn) {
    deleteBtn.disabled = checked.length === 0;
    deleteBtn.textContent =
      checked.length > 0 ? `Delete Selected (${checked.length})` : "Delete Selected";
  }
}

async function executeDeleteAudioRecordings(keysToDelete) {
  if (!keysToDelete || keysToDelete.length === 0) return;
  try {
    const res = await deleteVideosFromServer(keysToDelete, false);
    showToast(
      `Deleted ${res.deletedCount || keysToDelete.length} interview video(s). ${Number(appState.serverConfig.storageRemainingMb || 0).toFixed(2)} MB remaining.`
    );
    await refreshStorageModalFromServer();
    renderAdminDashboardView();
    if (document.getElementById("adminReportsView")?.style.display === "block") {
      renderAdminReportsView();
    }
  } catch (e) {
    showToast(e?.message || "Failed to delete selected interview videos.");
  }
}

async function executePurgeAllAudioRecordings() {
  if (!appState.latestModalVideosCache || appState.latestModalVideosCache.length === 0) {
    showToast("All video storage is already clean. No interview videos to purge.");
    return;
  }
  try {
    const res = await deleteVideosFromServer([], true);
    showToast(
      `Purged ${res.deletedCount || 0} interview video(s). ${Number(appState.serverConfig.storageRemainingMb || 0).toFixed(2)} MB free.`
    );
    await refreshStorageModalFromServer();
    renderAdminDashboardView();
    if (document.getElementById("adminReportsView")?.style.display === "block") {
      renderAdminReportsView();
    }
  } catch (e) {
    showToast(e?.message || "Failed to purge interview videos.");
  }
}

export function wireAdminEvents() {
  document.querySelectorAll("[data-admin-route]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToAdminRoute(btn.getAttribute("data-admin-route"));
    });
  });

  document.querySelectorAll("[data-admin-route-jump]").forEach((btn) => {
    btn.addEventListener("click", () => {
      navigateToAdminRoute(btn.getAttribute("data-admin-route-jump"));
    });
  });

  document.getElementById("openStorageManagerBtn")?.addEventListener("click", (e) => {
    e.stopPropagation();
    openAdminStorageManagerModal();
  });

  document.getElementById("adminStorageBlockTrigger")?.addEventListener("click", (e) => {
    if (!e.target.closest("#openStorageManagerBtn")) {
      openAdminStorageManagerModal();
    }
  });

  document.getElementById("storageAlertActionBtn")?.addEventListener("click", openAdminStorageManagerModal);
  document.getElementById("closeStorageModalBtn")?.addEventListener("click", closeAdminStorageManagerModal);
  document.getElementById("closeStorageModalFooterBtn")?.addEventListener("click", closeAdminStorageManagerModal);

  const selectAllCb = document.getElementById("modalSelectAllRecordingsCheckbox");
  selectAllCb?.addEventListener("change", () => {
    document.querySelectorAll(".rec-item-checkbox").forEach((cb) => {
      cb.checked = selectAllCb.checked;
      const row = document.getElementById(`recRow_${cb.getAttribute("data-rec-key")}`);
      if (row) row.classList.toggle("selected", cb.checked);
    });
    updateDeleteSelectedButtonState();
  });

  document.getElementById("modalDeleteSelectedBtn")?.addEventListener("click", async () => {
    const checkedBoxes = Array.from(document.querySelectorAll(".rec-item-checkbox:checked"));
    const keys = checkedBoxes.map((cb) => cb.getAttribute("data-rec-key"));
    if (keys.length === 0) return;
    await executeDeleteAudioRecordings(keys);
  });

  document.getElementById("modalPurgeAllRecordingsBtn")?.addEventListener("click", async () => {
    await executePurgeAllAudioRecordings();
  });

  document.getElementById("closeDeleteRoleConfirmBtn")?.addEventListener("click", closeDeleteCompletedRoleModal);
  document.getElementById("cancelDeleteRoleConfirmBtn")?.addEventListener("click", closeDeleteCompletedRoleModal);
  document.getElementById("confirmDeleteRoleActionBtn")?.addEventListener("click", executeDeleteCompletedRole);

  document.getElementById("closeResetPortalConfirmBtn")?.addEventListener("click", closeResetPortalConfirmModal);
  document.getElementById("cancelResetPortalConfirmBtn")?.addEventListener("click", closeResetPortalConfirmModal);
  document.getElementById("confirmResetPortalActionBtn")?.addEventListener("click", executeFullPortalReset);

  const closeFitModal = () => {
    const modal = document.getElementById("adminResumeFitModalBackdrop");
    if (modal) modal.style.display = "none";
  };
  document.getElementById("closeResumeFitModalBtn")?.addEventListener("click", closeFitModal);
  document.getElementById("closeResumeFitFooterBtn")?.addEventListener("click", closeFitModal);
  document.getElementById("adminResumeFitModalBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "adminResumeFitModalBackdrop") closeFitModal();
  });

  document.getElementById("closeAppDetailModalBtn")?.addEventListener("click", closeAdminApplicationDetailModal);
  document.getElementById("closeAppDetailFooterBtn")?.addEventListener("click", closeAdminApplicationDetailModal);
  document.getElementById("adminApplicationDetailModalBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "adminApplicationDetailModalBackdrop") closeAdminApplicationDetailModal();
  });

  document.getElementById("closeCandReportModalBtn")?.addEventListener("click", closeAdminCandidateReportModal);
  document.getElementById("closeCandReportFooterBtn")?.addEventListener("click", closeAdminCandidateReportModal);
  document.getElementById("adminCandidateReportModalBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "adminCandidateReportModalBackdrop") closeAdminCandidateReportModal();
  });

  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      const fitModal = document.getElementById("adminResumeFitModalBackdrop");
      if (fitModal && fitModal.style.display === "flex") {
        closeFitModal();
        return;
      }
      const detailModal = document.getElementById("adminApplicationDetailModalBackdrop");
      if (detailModal && detailModal.style.display === "flex") {
        closeAdminApplicationDetailModal();
        return;
      }
      const candModal = document.getElementById("adminCandidateReportModalBackdrop");
      if (candModal && candModal.style.display === "flex") {
        closeAdminCandidateReportModal();
      }
    }
  });

  // Create Role Access Mode State + Shared Timed Schedule Modal State (custom scroll wheel & pills!)
  const createRoleTimedConfig = {
    enabled: false,
    startDateStr: "",
    startTimeStr: "",
    endDateStr: "",
    endTimeStr: ""
  };
  let verifyScheduleMode = "FLEXIBLE"; // "FLEXIBLE" | "TIMED"
  let timedModalPurpose = "AUTO_SCHEDULE"; // "AUTO_SCHEDULE" | "CREATE_ROLE"
  const timedModalState = {
    startDateStr: "",
    startTimeStr: "",
    endDateStr: "",
    endTimeStr: "",
    slotMinutes: 30
  };

  const toLocalDateStr = (d) => {
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, "0");
    const dd = String(d.getDate()).padStart(2, "0");
    return `${yyyy}-${mm}-${dd}`;
  };

  const getRoundedNowHHMM = () => {
    const d = new Date();
    const mins = Math.ceil(d.getMinutes() / 5) * 5;
    d.setMinutes(mins, 0, 0);
    return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  };

  const formatTimePillLabel = (hhmm) => {
    const [hStr, mStr] = String(hhmm || "09:00").split(":");
    let h = parseInt(hStr, 10) || 0;
    const suffix = h >= 12 ? "PM" : "AM";
    h = h % 12 || 12;
    return `${h}:${mStr || "00"} ${suffix}`;
  };

  const renderDateQuickPills = (containerId, customInputId, currentDateStr, previewElId, onPick) => {
    const container = document.getElementById(containerId);
    const customInput = document.getElementById(customInputId);
    const previewEl = document.getElementById(previewElId);
    if (!container) return;

    const todayStr = toLocalDateStr(new Date());
    const tomStr = toLocalDateStr(new Date(Date.now() + 86400000));
    const plus2Str = toLocalDateStr(new Date(Date.now() + 2 * 86400000));
    const plus5Str = toLocalDateStr(new Date(Date.now() + 5 * 86400000));
    const presets = [
      { label: "Today", val: todayStr },
      { label: "Tomorrow", val: tomStr },
      { label: "+2 Days", val: plus2Str },
      { label: "+5 Days", val: plus5Str }
    ];
    const isPreset = presets.some((p) => p.val === currentDateStr);
    if (previewEl) {
      const matched = presets.find((p) => p.val === currentDateStr);
      previewEl.textContent = matched ? matched.label : currentDateStr;
    }

    container.innerHTML =
      presets
        .map(
          (p) =>
            `<button type="button" class="date-pill-btn ${p.val === currentDateStr ? "active" : ""}" data-pick-date="${p.val}">${p.label}</button>`
        )
        .join("") +
      `<button type="button" class="date-pill-btn ${!isPreset ? "active" : ""}" data-pick-date="__CUSTOM__">Custom Date</button>`;

    container.querySelectorAll("[data-pick-date]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.getAttribute("data-pick-date");
        if (val === "__CUSTOM__") {
          if (customInput) {
            customInput.style.display = "block";
            customInput.min = todayStr;
            customInput.value = currentDateStr || todayStr;
            customInput.focus();
          }
          container.querySelectorAll(".date-pill-btn").forEach((b) => b.classList.remove("active"));
          btn.classList.add("active");
        } else {
          if (customInput) customInput.style.display = "none";
          onPick(val);
        }
      });
    });

    if (customInput) {
      customInput.onchange = () => {
        if (customInput.value) onPick(customInput.value);
      };
    }
  };

  const renderTimeWheelStrip = (stripId, currentHHMM, includeNowChip, onPick) => {
    const strip = document.getElementById(stripId);
    if (!strip) return;

    const slots = [];
    if (includeNowChip) {
      const nowVal = getRoundedNowHHMM();
      slots.push({ val: nowVal, label: `Now (${formatTimePillLabel(nowVal)})` });
    }
    for (let h = 8; h <= 22; h++) {
      for (const m of ["00", "30"]) {
        const val = `${String(h).padStart(2, "0")}:${m}`;
        if (!slots.some((s) => s.val === val)) {
          slots.push({ val, label: formatTimePillLabel(val) });
        }
      }
    }
    if (currentHHMM && !slots.some((s) => s.val === currentHHMM)) {
      slots.unshift({ val: currentHHMM, label: formatTimePillLabel(currentHHMM) });
    }

    strip.innerHTML = slots
      .map(
        (s) =>
          `<button type="button" class="time-wheel-chip ${s.val === currentHHMM ? "active" : ""}" data-pick-time="${s.val}">${escapeHtml(s.label)}</button>`
      )
      .join("");

    // Enable smooth vertical mouse-wheel -> horizontal chip scrolling without scrollbar arrows
    if (!strip.dataset.wheelBound) {
      strip.addEventListener(
        "wheel",
        (e) => {
          if (Math.abs(e.deltaY) > Math.abs(e.deltaX)) {
            e.preventDefault();
            strip.scrollLeft += e.deltaY;
          }
        },
        { passive: false }
      );
      strip.dataset.wheelBound = "1";
    }

    strip.querySelectorAll("[data-pick-time]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const chosen = btn.getAttribute("data-pick-time");
        strip.querySelectorAll(".time-wheel-chip").forEach((c) => c.classList.remove("active"));
        btn.classList.add("active");
        try {
          btn.scrollIntoView({ behavior: "smooth", inline: "center", block: "nearest" });
        } catch {}
        onPick(chosen);
      });
    });

    const activeEl = strip.querySelector(".time-wheel-chip.active");
    if (activeEl) {
      try {
        activeEl.scrollIntoView({ behavior: "auto", inline: "center", block: "nearest" });
      } catch {}
    }
  };

  const refreshTimedModalUi = () => {
    renderDateQuickPills(
      "timedStartDatePills",
      "timedStartCustomDateInput",
      timedModalState.startDateStr,
      "timedStartPreviewPill",
      (newDate) => {
        timedModalState.startDateStr = newDate;
        refreshTimedModalUi();
      }
    );
    renderTimeWheelStrip(
      "timedStartTimeWheel",
      timedModalState.startTimeStr,
      true,
      (newTime) => {
        timedModalState.startTimeStr = newTime;
      }
    );
    renderDateQuickPills(
      "timedEndDatePills",
      "timedEndCustomDateInput",
      timedModalState.endDateStr,
      "timedEndPreviewPill",
      (newDate) => {
        timedModalState.endDateStr = newDate;
        refreshTimedModalUi();
      }
    );
    renderTimeWheelStrip(
      "timedEndTimeWheel",
      timedModalState.endTimeStr,
      false,
      (newTime) => {
        timedModalState.endTimeStr = newTime;
      }
    );
    document.querySelectorAll("#timedSlotDurPills [data-slot-mins]").forEach((btn) => {
      btn.classList.toggle("active", Number(btn.getAttribute("data-slot-mins")) === timedModalState.slotMinutes);
    });
  };

  const openTimedSchedulePopup = (purpose = "AUTO_SCHEDULE") => {
    timedModalPurpose = purpose;
    const todayStr = toLocalDateStr(new Date());
    const plus2Str = toLocalDateStr(new Date(Date.now() + 2 * 86400000));
    const defaultStartTime = getRoundedNowHHMM();

    if (purpose === "CREATE_ROLE" && createRoleTimedConfig.enabled) {
      timedModalState.startDateStr = createRoleTimedConfig.startDateStr || todayStr;
      timedModalState.startTimeStr = createRoleTimedConfig.startTimeStr || defaultStartTime;
      timedModalState.endDateStr = createRoleTimedConfig.endDateStr || plus2Str;
      timedModalState.endTimeStr = createRoleTimedConfig.endTimeStr || "21:00";
    } else {
      timedModalState.startDateStr = timedModalState.startDateStr || todayStr;
      timedModalState.startTimeStr = timedModalState.startTimeStr || defaultStartTime;
      timedModalState.endDateStr = timedModalState.endDateStr || plus2Str;
      timedModalState.endTimeStr = timedModalState.endTimeStr || "21:00";
    }

    const durGroup = document.getElementById("timedSlotDurationGroup");
    const titleEl = document.getElementById("timedSchedModalTitle");
    const subEl = document.getElementById("timedSchedModalSub");
    const confirmBtn = document.getElementById("confirmTimedSchedModalBtn");
    const errEl = document.getElementById("timedSchedErrorBanner");
    if (errEl) errEl.style.display = "none";

    if (purpose === "CREATE_ROLE") {
      if (durGroup) durGroup.style.display = "none";
      if (titleEl) titleEl.textContent = "Set Timed Interview Window";
      if (subEl) subEl.textContent = "Candidates enter only between Opening and Closing times (single attempt).";
      if (confirmBtn) confirmBtn.textContent = "Save Timed Window";
    } else {
      if (durGroup) durGroup.style.display = "block";
      if (titleEl) titleEl.textContent = "Schedule Timed Assessment Slots";
      if (subEl) subEl.textContent = "Auto-assigns staggered tickets starting from Open Time (max 15 interviews/day).";
      if (confirmBtn) confirmBtn.textContent = "Schedule Timed Slots";
    }

    refreshTimedModalUi();
    const modal = document.getElementById("adminTimedScheduleModalBackdrop");
    if (modal) modal.style.display = "flex";
  };

  const closeTimedSchedulePopup = () => {
    const modal = document.getElementById("adminTimedScheduleModalBackdrop");
    if (modal) modal.style.display = "none";
  };

  document.getElementById("closeTimedSchedModalBtn")?.addEventListener("click", closeTimedSchedulePopup);
  document.getElementById("cancelTimedSchedModalBtn")?.addEventListener("click", closeTimedSchedulePopup);
  document.getElementById("adminTimedScheduleModalBackdrop")?.addEventListener("click", (e) => {
    if (e.target.id === "adminTimedScheduleModalBackdrop") closeTimedSchedulePopup();
  });

  document.querySelectorAll("#timedSlotDurPills [data-slot-mins]").forEach((btn) => {
    btn.addEventListener("click", () => {
      timedModalState.slotMinutes = Number(btn.getAttribute("data-slot-mins")) || 30;
      refreshTimedModalUi();
    });
  });

  const syncCreateRoleTimedBadge = () => {
    document.querySelectorAll("#createRoleAccessModeSegmented [data-create-access-mode]").forEach((btn) => {
      const m = btn.getAttribute("data-create-access-mode");
      btn.classList.toggle("active", (m === "TIMED") === createRoleTimedConfig.enabled);
    });
    const badgeWrap = document.getElementById("createRoleTimedWindowBadge");
    const badgeTxt = document.getElementById("createRoleTimedWindowText");
    if (badgeWrap && badgeTxt) {
      if (createRoleTimedConfig.enabled && createRoleTimedConfig.startDateStr) {
        badgeWrap.style.display = "inline-flex";
        badgeTxt.textContent = `${createRoleTimedConfig.startDateStr} ${formatTimePillLabel(createRoleTimedConfig.startTimeStr)} → ${createRoleTimedConfig.endDateStr} ${formatTimePillLabel(createRoleTimedConfig.endTimeStr)}`;
      } else {
        badgeWrap.style.display = "none";
      }
    }
  };

  document.querySelectorAll("#createRoleAccessModeSegmented [data-create-access-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-create-access-mode");
      if (mode === "TIMED") {
        openTimedSchedulePopup("CREATE_ROLE");
      } else {
        createRoleTimedConfig.enabled = false;
        syncCreateRoleTimedBadge();
      }
    });
  });

  document.getElementById("editCreateRoleTimedBtn")?.addEventListener("click", () => {
    openTimedSchedulePopup("CREATE_ROLE");
  });

  document.getElementById("adminCreateRoleForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const title = document.getElementById("newRoleTitle").value.trim();
    const category = document.getElementById("newRoleCategory").value.trim();
    const level = document.getElementById("newRoleLevel").value;
    const questionCount = parseInt(document.getElementById("newRoleQuestionCount").value, 10) || 5;
    const attemptPolicy = document.getElementById("newRoleAttemptPolicy")?.value === "UNLIMITED" ? "UNLIMITED" : "ONE_TIME";
    const includeCoding = document.getElementById("newRoleIncludeCoding").checked;
    const skillsRaw = document.getElementById("newRoleSkills").value.trim();
    const description = document.getElementById("newRoleDesc").value.trim();
    const questionsRaw = document.getElementById("newRoleQuestions").value.trim();

    if (!title || !questionsRaw) return;

    const skills = skillsRaw.split(",").map((s) => s.trim()).filter(Boolean);
    const qLines = questionsRaw.split("\n").map((l) => l.trim()).filter(Boolean);
    const ratio = computeDifficultyRatioBreakdown(level, questionCount);

    const questions = qLines.map((qText, idx) => ({
      id: `custom_q_${Date.now()}_${idx}`,
      sourceType: "ROLE_TOPIC",
      topic: `${category} Q${idx + 1}`,
      question: qText,
      clarification: "Provide a concrete example and explain the core trade-offs.",
      followUp: "How would that approach behave under high load?",
      keywords: skills.map((s) => s.toLowerCase()).concat(["system", "performance", "design", "data"])
    }));

    const timedStartIso =
      createRoleTimedConfig.enabled && createRoleTimedConfig.startDateStr
        ? `${createRoleTimedConfig.startDateStr}T${createRoleTimedConfig.startTimeStr || "09:00"}:00`
        : "";
    const timedEndIso =
      createRoleTimedConfig.enabled && createRoleTimedConfig.endDateStr
        ? `${createRoleTimedConfig.endDateStr}T${createRoleTimedConfig.endTimeStr || "21:00"}:00`
        : "";

    const newRole = {
      id: `role_${Date.now()}`,
      title,
      category,
      level,
      attemptPolicy,
      resumeRatioPct: ratio.resumePct,
      unknownRatioPct: ratio.unknownPct,
      questionCount,
      includeCoding,
      isTimedInterview: Boolean(createRoleTimedConfig.enabled && timedStartIso && timedEndIso),
      timedStartIso,
      timedEndIso,
      description,
      skills,
      status: "OPEN_FOR_APPLICATIONS",
      deadlineIso: null,
      createdAt: new Date().toISOString(),
      questions
    };

    appState.portalState.roles.unshift(newRole);
    await savePortalDatabase();
    document.getElementById("adminCreateRoleForm").reset();
    createRoleTimedConfig.enabled = false;
    syncCreateRoleTimedBadge();
    showToast(`Published role "${title}" (${newRole.isTimedInterview ? "Timed Window" : "Untimed Anytime"}).`);
    navigateToAdminRoute("active-roles");
  });

  const closeDeadlineModal = () => {
    document.getElementById("adminDeadlineModalBackdrop").style.display = "none";
  };
  document.getElementById("closeDeadlineModalBtn")?.addEventListener("click", closeDeadlineModal);
  document.getElementById("cancelDeadlineModalBtn")?.addEventListener("click", closeDeadlineModal);

  document.querySelectorAll("#deadlineModeSegmented [data-deadline-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const m = btn.getAttribute("data-deadline-mode");
      document.querySelectorAll("#deadlineModeSegmented [data-deadline-mode]").forEach((b) => {
        b.classList.toggle("active", b === btn);
      });
      const immediateWrap = document.getElementById("deadlineImmediateNoteWrap");
      const timedWrap = document.getElementById("deadlineTimedRangeWrap");
      const untimedWrap = document.getElementById("deadlineUntimedDateWrap");
      const picker = document.getElementById("deadlineDatePicker");
      if (immediateWrap) immediateWrap.style.display = m === "IMMEDIATE" ? "block" : "none";
      if (timedWrap) timedWrap.style.display = m === "TIMED" ? "block" : "none";
      if (untimedWrap) untimedWrap.style.display = m === "FLEXIBLE" ? "block" : "none";
      if (picker) picker.required = m === "FLEXIBLE";
      const errEl = document.getElementById("deadlineValidationError");
      if (errEl) errEl.style.display = "none";
    });
  });

  document.getElementById("adminSetDeadlineForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const roleId = document.getElementById("deadlineModalRoleId").value;
    const activeDeadlineModeBtn = document.querySelector("#deadlineModeSegmented .seg-pill-btn.active");
    const deadlineMode = activeDeadlineModeBtn?.getAttribute("data-deadline-mode") || "IMMEDIATE";
    const errEl = document.getElementById("deadlineValidationError");
    const role = appState.portalState.roles.find((r) => r.id === roleId);
    if (!role) return;

    let deadlineIso = "";
    let notifyDateLabel = "";

    if (deadlineMode === "IMMEDIATE") {
      role.resultsManualReleaseOnly = true;
      deadlineIso = new Date().toISOString();
      notifyDateLabel = "Applications Closed — Awaiting Final Results Selection";
    } else if (deadlineMode === "TIMED") {
      const startVal = document.getElementById("deadlineStartDateTimeInput")?.value;
      const endVal = document.getElementById("deadlineEndDateTimeInput")?.value;
      if (!startVal || !endVal) {
        if (errEl) {
          errEl.textContent = "Please choose both Opening and Closing Date & Time.";
          errEl.style.display = "block";
        }
        return;
      }
      const startDt = new Date(startVal);
      const endDt = new Date(endVal);
      if (Number.isNaN(startDt.getTime()) || Number.isNaN(endDt.getTime()) || endDt <= startDt) {
        if (errEl) {
          errEl.textContent = "Closing Date & Time must be strictly after Opening Date & Time.";
          errEl.style.display = "block";
        }
        return;
      }
      role.isTimedInterview = true;
      role.resultsManualReleaseOnly = false;
      role.timedStartIso = `${startVal}:00`.slice(0, 19);
      role.timedEndIso = `${endVal}:00`.slice(0, 19);
      deadlineIso = endDt.toISOString();
      notifyDateLabel = endDt.toLocaleString();
    } else {
      const pickedDateStr = document.getElementById("deadlineDatePicker").value;
      const minDateStr = getMinimumSelectableCalendarDate();
      if (!pickedDateStr || pickedDateStr < minDateStr) {
        if (errEl) {
          errEl.textContent = `Please select a date on or after ${minDateStr}.`;
          errEl.style.display = "block";
        }
        return;
      }
      role.isTimedInterview = false;
      role.resultsManualReleaseOnly = false;
      role.timedStartIso = "";
      role.timedEndIso = "";
      deadlineIso = new Date(`${pickedDateStr}T23:59:59`).toISOString();
      notifyDateLabel = pickedDateStr;
    }

    role.status = "APPLICATIONS_CLOSED_COUNTDOWN";
    role.deadlineIso = deadlineIso;
    await savePortalDatabase();

    const enrolledApps = appState.portalState.applications.filter(
      (a) =>
        a.roleId === role.id &&
        (a.status === "APPROVED_FOR_INTERVIEW" || a.status === "ATTEMPT_COMPLETED")
    );
    closeDeadlineModal();
    renderEntireApp();
    if (deadlineMode !== "IMMEDIATE" && enrolledApps.length > 0) {
      const res = await callBackendApi("/api/email/notify-deadline", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          roleTitle: role.title,
          deadlineDate: notifyDateLabel,
          recipients: enrolledApps.map((a) => ({
            email: a.candidateEmail,
            name: a.fullName,
            status: a.status
          }))
        })
      });
      if (res?.sentCount > 0) {
        showToast(`Window set (${notifyDateLabel}) & deadline email sent to ${res.sentCount} candidate(s).`);
      } else {
        showToast(
          `Window set (${notifyDateLabel}). Notification previews ready for ${res?.outboxCount || 0} candidate(s).`
        );
      }
      appState.lastCandidateNotifSig = "";
      if (portalSyncBus) {
        try {
          portalSyncBus.postMessage({ type: "NOTIFICATIONS_UPDATED", timestamp: Date.now() });
        } catch {}
      }
    } else {
      showToast(`Cutoff configured (${notifyDateLabel}).`);
    }
  });

  document.getElementById("adminVerifyQueueSelect")?.addEventListener("change", (e) => {
    appState.adminVerifyAttemptFilter = e.target.value || "ALL";
    renderAdminApplicationsView();
  });

  document.getElementById("adminAppFilterRoleSelect")?.addEventListener("change", (e) => {
    appState.adminAppFilterRole = e.target.value || "ALL";
    savePortalAuthSession();
    renderAdminApplicationsView();
  });

  const minScoreSlider = document.getElementById("autoScheduleMinScoreInput");
  const minScoreBadge = document.getElementById("autoScheduleMinScoreBadge");
  minScoreSlider?.addEventListener("input", () => {
    appState.adminVerifyMinFitPct = parseInt(minScoreSlider.value || "50", 10) || 0;
    if (minScoreBadge) minScoreBadge.textContent = `${minScoreSlider.value}%`;
    renderAdminApplicationsView();
  });

  const syncVerifySchedModeUi = () => {
    document.querySelectorAll("#verifyScheduleModeSegmented [data-verify-sched-mode]").forEach((btn) => {
      btn.classList.toggle("active", btn.getAttribute("data-verify-sched-mode") === verifyScheduleMode);
    });
    const actionBtn = document.getElementById("adminAutoScheduleBtn");
    if (actionBtn) {
      actionBtn.textContent =
        verifyScheduleMode === "TIMED" ? "Set Timed Slots..." : "Approve Qualifying";
    }
  };

  document.querySelectorAll("#verifyScheduleModeSegmented [data-verify-sched-mode]").forEach((btn) => {
    btn.addEventListener("click", () => {
      verifyScheduleMode = btn.getAttribute("data-verify-sched-mode") === "TIMED" ? "TIMED" : "FLEXIBLE";
      syncVerifySchedModeUi();
      if (verifyScheduleMode === "TIMED") {
        openTimedSchedulePopup("AUTO_SCHEDULE");
      }
    });
  });

  const genShortlistBtn = document.getElementById("adminGenerateShortlistBtn");
  genShortlistBtn?.addEventListener("click", async () => {
    let roleId = document.getElementById("adminAppFilterRoleSelect")?.value;
    if (!roleId || roleId === "ALL") roleId = appState.portalState.roles[0]?.id;
    if (!roleId) {
      showToast("Create or select a specific role first.");
      return;
    }
    genShortlistBtn.disabled = true;
    genShortlistBtn.textContent = "Ranking...";
    const res = await callBackendApi(`/api/roles/${encodeURIComponent(roleId)}/shortlist`);
    genShortlistBtn.disabled = false;
    genShortlistBtn.textContent = "Ranked Shortlist";
    const outBox = document.getElementById("adminShortlistOutputBox");
    if (res && res.ok && outBox) {
      outBox.style.display = "block";
      outBox.innerHTML = `
        <div style="display:flex;justify-content:space-between;align-items:center;margin-bottom:8px;flex-wrap:wrap;gap:8px;">
          <strong style="font-size:12.5px;">Ranked Shortlist — ${escapeHtml(res.roleTitle)} (${res.totalApplicantsEvaluated} applicant(s))</strong>
          <a href="${escapeHtml(apiUrl(`/api/scheduling/artifact/${encodeURIComponent(res.artifactFile || "")}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-size:12px;font-weight:600;text-decoration:none;">Download JSON &nearr;</a>
        </div>
        ${
          res.rankedShortlist.length === 0
            ? `<div style="font-size:12px;color:var(--text-muted);">No applicants yet for this role.</div>`
            : res.rankedShortlist
                .map(
                  (s) => `
              <div style="font-size:12px;padding:6px 8px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border-subtle);margin-bottom:4px;display:flex;justify-content:space-between;align-items:center;flex-wrap:wrap;gap:6px;">
                <span><strong>#${s.rank} ${escapeHtml(s.candidateName)}</strong> (${escapeHtml(s.candidateEmail)}) — <span style="color:var(--text-muted);">${escapeHtml(s.evidenceJustification || "")}</span></span>
                <span>
                  <span class="chip ${s.tier === "SHORTLISTED" ? "emerald" : s.tier === "WAITLIST_REVIEW" ? "amber" : "danger"}" style="font-size:10.5px;">${s.matchPercentage}% • ${escapeHtml(s.tier)}</span>
                  ${s.scheduledSlot?.confirmationHtmlFile ? `<a href="${escapeHtml(apiUrl(`/api/scheduling/artifact/${encodeURIComponent(s.scheduledSlot.confirmationHtmlFile)}`))}" target="_blank" rel="noopener noreferrer" style="margin-left:6px;color:var(--accent);font-weight:600;">Ticket &nearr;</a>` : ""}
                </span>
              </div>
            `
                )
                .join("")
        }
      `;
    } else {
      showToast(res?.detail || "Could not generate shortlist.");
    }
  });

  const executeScheduleRequest = async (payload) => {
    const autoSchedBtn = document.getElementById("adminAutoScheduleBtn");
    if (autoSchedBtn) {
      autoSchedBtn.disabled = true;
      autoSchedBtn.textContent = "Processing...";
    }
    const res = await callBackendApi("/api/scheduling/auto-assign", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload)
    });
    if (autoSchedBtn) {
      autoSchedBtn.disabled = false;
      syncVerifySchedModeUi();
    }
    if (res && res.ok) {
      const refreshed = await callBackendApi(`/api/state?_t=${Date.now()}`, { cache: "no-store" });
      if (refreshed?.state?.roles) {
        appState.portalState = refreshed.state;
        try {
          localStorage.setItem(STORAGE_KEY_V7, JSON.stringify(appState.portalState));
        } catch {}
      }
      if (portalSyncBus) {
        try {
          portalSyncBus.postMessage({ type: "STATE_UPDATED", timestamp: Date.now() });
          portalSyncBus.postMessage({ type: "NOTIFICATIONS_UPDATED", timestamp: Date.now() });
        } catch {}
      }
      const outBox = document.getElementById("adminShortlistOutputBox");
      if (outBox) {
        outBox.style.display = "block";
        outBox.innerHTML = `
          <strong style="font-size:12.5px;color:var(--emerald);display:block;margin-bottom:6px;">
            ${payload.accessMode === "FLEXIBLE" ? "Approved Untimed Passes" : "Scheduled Timed Tickets"} (${res.scheduledCount} candidate(s)${payload.accessMode === "TIMED" ? `, max ${res.maxPerDay || 15}/day` : ""})
          </strong>
          ${
            res.scheduled
              .map(
                (item) => `
            <div style="font-size:12px;padding:6px 8px;border-radius:8px;background:var(--bg-card);border:1px solid var(--border-subtle);margin-bottom:4px;display:flex;justify-content:space-between;flex-wrap:wrap;gap:6px;">
              <span><strong>${escapeHtml(item.candidateName)}</strong> (${item.matchScore}%) &rarr; ${escapeHtml(item.slot.displayLabel)}</span>
              <a href="${escapeHtml(apiUrl(`/api/scheduling/artifact/${encodeURIComponent(item.slot.confirmationHtmlFile || "")}`))}" target="_blank" rel="noopener noreferrer" style="color:var(--accent);font-weight:600;">Ticket (${escapeHtml(item.slot.confirmationId)}) &nearr;</a>
            </div>
          `
              )
              .join("") ||
            `<div style="font-size:12px;color:var(--text-muted);">No eligible pending candidates above ${payload.minMatchScore}%.</div>`
          }
        `;
      }
      showToast(
        payload.accessMode === "FLEXIBLE"
          ? `Approved ${res.scheduledCount} candidate(s) for flexible any-time interview.`
          : `Scheduled ${res.scheduledCount} timed ticket(s) cleanly (max ${res.maxPerDay || 15}/day).`
      );
      renderEntireApp();
    } else {
      showToast(res?.detail || "Scheduling request failed.");
    }
  };

  document.getElementById("confirmTimedSchedModalBtn")?.addEventListener("click", async () => {
    const startStr = `${timedModalState.startDateStr}T${timedModalState.startTimeStr}:00`;
    const endStr = `${timedModalState.endDateStr}T${timedModalState.endTimeStr}:00`;
    const startMs = Date.parse(startStr);
    const endMs = Date.parse(endStr);
    const errEl = document.getElementById("timedSchedErrorBanner");

    if (Number.isNaN(startMs) || Number.isNaN(endMs) || endMs <= startMs) {
      if (errEl) {
        errEl.textContent = "Closing date and time must be strictly after opening date and time.";
        errEl.style.display = "block";
      }
      return;
    }

    if (timedModalPurpose === "CREATE_ROLE") {
      createRoleTimedConfig.enabled = true;
      createRoleTimedConfig.startDateStr = timedModalState.startDateStr;
      createRoleTimedConfig.startTimeStr = timedModalState.startTimeStr;
      createRoleTimedConfig.endDateStr = timedModalState.endDateStr;
      createRoleTimedConfig.endTimeStr = timedModalState.endTimeStr;
      syncCreateRoleTimedBadge();
      closeTimedSchedulePopup();
      return;
    }

    let roleId = document.getElementById("adminAppFilterRoleSelect")?.value || "ALL";
    if (appState.portalState.roles.length === 0) {
      showToast("Create a role first.");
      closeTimedSchedulePopup();
      return;
    }
    const minScore = parseInt(document.getElementById("autoScheduleMinScoreInput")?.value || "50", 10);
    closeTimedSchedulePopup();
    await executeScheduleRequest({
      roleId,
      dateStr: timedModalState.startDateStr,
      startTimeStr: timedModalState.startTimeStr,
      endDateStr: timedModalState.endDateStr,
      endTimeStr: timedModalState.endTimeStr,
      accessMode: "TIMED",
      slotMinutes: timedModalState.slotMinutes || 30,
      minMatchScore: isNaN(minScore) ? 50 : minScore,
      maxSlots: 45,
      maxPerDay: 15
    });
  });

  document.getElementById("adminAutoScheduleBtn")?.addEventListener("click", async () => {
    let roleId = document.getElementById("adminAppFilterRoleSelect")?.value || "ALL";
    if (appState.portalState.roles.length === 0) {
      showToast("Create a role first.");
      return;
    }
    if (verifyScheduleMode === "TIMED") {
      openTimedSchedulePopup("AUTO_SCHEDULE");
      return;
    }
    const minScore = parseInt(document.getElementById("autoScheduleMinScoreInput")?.value || "50", 10);
    await executeScheduleRequest({
      roleId,
      accessMode: "FLEXIBLE",
      slotMinutes: 30,
      minMatchScore: isNaN(minScore) ? 50 : minScore,
      maxSlots: 60,
      maxPerDay: 15
    });
  });

  document.getElementById("adminChangePasswordForm")?.addEventListener("submit", async (e) => {
    e.preventDefault();
    const curr = document.getElementById("adminCurrentPassInput").value;
    const next = document.getElementById("adminNewPassInput").value;

    if (!curr || next.length < 6) {
      showToast("Enter your current password and a new password (min 6 characters).");
      return;
    }

    const resp = await fetch(apiUrl("/api/auth/admin-change-password"), {
      method: "POST",
      credentials: "include",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ currentPassword: curr, newPassword: next })
    });
    const data = await resp.json().catch(() => ({}));
    if (!resp.ok || !data?.ok) {
      showToast(data?.detail || "Unable to update administrator password.");
      return;
    }

    document.getElementById("adminChangePasswordForm").reset();
    showToast("Administrator password updated and saved to database.");
    renderAdminSecurityView();
  });
}
