(function () {
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  const STATE_LABEL = { done: "Done", live: "Live", overdue: "Not started", upcoming: "Upcoming" };

  function cellHtml(cell, slot, code) {
    if (!cell || cell.state === "na") {
      return `<td class="sg-cell sg-na"><span aria-label="${esc(code)} is not scheduled for ${esc(slot)}">–</span></td>`;
    }
    const label = STATE_LABEL[cell.state] || cell.state;
    const icon =
      cell.state === "overdue"
        ? `<i class="fa-solid fa-triangle-exclamation" aria-hidden="true"></i> `
        : cell.state === "live"
          ? `<span class="live-dot" aria-hidden="true"></span> `
          : cell.state === "done"
            ? `<i class="fa-solid fa-check" aria-hidden="true"></i> `
            : "";
    const msgs =
      cell.state === "done" || cell.state === "live"
        ? `<strong class="sg-count">${cell.messages}</strong><span class="sg-unit">msgs</span>`
        : "";
    return `<td class="sg-cell sg-${cell.state}">
      <span class="sg-state">${icon}${label}</span>${msgs}
    </td>`;
  }

  /**
   * Renders analytics.slotGrid as a table (groups down the side, time slots across the top)
   * into #slotProgress. Group names carry data-open-group for page-level click delegation.
   */
  function renderSlotProgress(analytics) {
    const wrap = document.getElementById("slotProgress");
    if (!wrap) return;
    const grid = analytics.slotGrid || { slots: [], rows: [], totalMessages: 0 };
    const slots = grid.slots || [];
    const rows = grid.rows || [];

    const clock = document.getElementById("slotProgressClock");
    if (clock) {
      const next = slots.find((s) => Number.isInteger(s.hour) && s.hour > analytics.nowHour);
      clock.textContent = next ? `Next slot: ${next.slot}` : slots.length ? "All slots have opened today" : "";
    }

    let overdue = 0;
    for (const r of rows) for (const s of slots) if (r.cells[s.slot]?.state === "overdue") overdue += 1;
    const status = document.getElementById("slotProgressStatus");
    const summary = overdue ? `${overdue} scheduled group slot${overdue === 1 ? "" : "s"} not started yet` : "";
    if (status && status.textContent !== summary) status.textContent = summary;

    if (!slots.length || !rows.length) {
      wrap.innerHTML = `<p class="empty">No time slots are configured for your groups yet.</p>`;
      return;
    }

    const head = slots
      .map(
        (s) => `<th scope="col" class="sg-slot-head">
          <span class="sg-slot">${esc(s.slot)}</span>
          <span class="sg-sub">${s.done}/${s.scheduled} done${s.live ? ` · ${s.live} live` : ""}</span>
        </th>`
      )
      .join("");

    const body = rows
      .map((r) => {
        const code = esc(r.code);
        return `<tr>
          <th scope="row" class="sg-group"><button type="button" class="btn btn-link sg-group-btn" data-open-group="${code}">${code}</button></th>
          ${slots.map((s) => cellHtml(r.cells[s.slot], s.slot, r.code)).join("")}
          <td class="sg-total"><strong>${r.total}</strong></td>
        </tr>`;
      })
      .join("");

    const foot = `<tr>
      <th scope="row" class="sg-group">Total messages</th>
      ${slots.map((s) => `<td class="sg-total"><strong>${s.messages}</strong></td>`).join("")}
      <td class="sg-total sg-grand"><strong>${grid.totalMessages}</strong></td>
    </tr>`;

    wrap.innerHTML = `<div class="slot-grid-wrap" role="region" aria-label="Messages by group and time slot" tabindex="0">
      <table class="slot-grid">
        <caption class="sr-only">Each group's status and message count for every time slot today, with totals.</caption>
        <thead><tr>
          <th scope="col" class="sg-group">Group</th>
          ${head}
          <th scope="col" class="sg-slot-head sg-total"><span class="sg-slot">Total</span><span class="sg-sub">msgs</span></th>
        </tr></thead>
        <tbody>${body}</tbody>
        <tfoot>${foot}</tfoot>
      </table>
    </div>`;
  }

  window.renderSlotProgress = renderSlotProgress;
})();
