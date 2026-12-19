(function () {
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  /** Renders analytics.slotProgress into #slotProgress; chips carry data-open-group for page-level delegation. */
  function renderSlotProgress(analytics) {
    const wrap = document.getElementById("slotProgress");
    if (!wrap) return;
    const slots = Array.isArray(analytics.slotProgress) ? analytics.slotProgress : [];
    const clock = document.getElementById("slotProgressClock");
    if (clock) {
      const next = slots.find((s) => Number.isInteger(s.hour) && s.hour > analytics.nowHour);
      clock.textContent = next ? `Next slot: ${next.slot}` : slots.length ? "All slots have opened today" : "";
    }
    if (!slots.length) {
      wrap.innerHTML = `<p class="empty">No time slots are configured for your groups yet.</p>`;
      return;
    }
    const pct = (n, total) => (total ? Math.round((n / total) * 100) : 0);
    const chips = (codes, cls) =>
      codes
        .map((c) => {
          const gc = esc(c);
          return `<button type="button" class="chip chip-link ${cls}" data-open-group="${gc}" aria-label="Open ${gc}">${gc}</button>`;
        })
        .join("");
    const status = document.getElementById("slotProgressStatus");
    const overdueCount = slots.reduce((n, s) => n + (s.overdue ? s.pending : 0), 0);
    const summary = overdueCount
      ? `${overdueCount} scheduled group slot${overdueCount === 1 ? "" : "s"} not started yet`
      : "";
    if (status && status.textContent !== summary) status.textContent = summary;
    wrap.innerHTML = slots
      .map((s) => {
        const upcoming = !s.overdue && s.pending > 0 && Number.isInteger(s.hour) && s.hour > analytics.nowHour;
        const pendingLabel = s.overdue ? "not started" : upcoming ? "upcoming" : "pending";
        const state = s.overdue ? "is-overdue" : s.live ? "is-live" : s.pending === 0 ? "is-done" : "";
        return `<div class="slot-row ${state}">
        <div class="slot-row-head">
          <strong class="slot-row-name">${esc(s.slot)}</strong>
          <span class="slot-row-counts">
            <span class="slot-count slot-count--done">${s.done} done</span>
            <span class="slot-count slot-count--live">${s.live} live</span>
            <span class="slot-count slot-count--pending">${s.pending} ${pendingLabel}</span>
            <span class="muted">of ${s.scheduled} · ${s.messages} msgs</span>
          </span>
        </div>
        <div class="slot-bar" role="img" aria-label="${esc(s.slot)}: ${s.done} done, ${s.live} live, ${s.pending} ${pendingLabel} of ${s.scheduled} groups">
          <span class="slot-bar-seg slot-bar-seg--done" style="width:${pct(s.done, s.scheduled)}%"></span>
          <span class="slot-bar-seg slot-bar-seg--live" style="width:${pct(s.live, s.scheduled)}%"></span>
        </div>
        ${
          s.overdue && s.pendingCodes.length
            ? `<div class="slot-row-chips"><span class="slot-row-alert"><i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> Not started:</span>${chips(s.pendingCodes, "chip-warn")}</div>`
            : ""
        }
        ${
          s.liveCodes.length
            ? `<div class="slot-row-chips"><span class="muted">Live:</span>${chips(s.liveCodes, "chip-live")}</div>`
            : ""
        }
      </div>`;
      })
      .join("");
  }

  window.renderSlotProgress = renderSlotProgress;
})();
