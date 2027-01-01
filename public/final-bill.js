(function () {
  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function formatBillNumber(val) {
    const n = Math.round((Number(val) || 0) * 1e6) / 1e6;
    if (n === 0) return "0";
    return n.toLocaleString("en-US", { maximumFractionDigits: 2 });
  }

  const BILL_TITLE = "Daily Report";
  const BILL_COLS = ["Ticket", "Rate", "Qty", "T.Rate", "Prize", "Balance"];
  const ZERO = { qty: 0, tRate: 0, prize: 0, balance: 0 };

  /** "2026-12-05" -> "05-12-26" */
  function formatBillDate(v) {
    const s = String(v ?? "");
    const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(s);
    return m ? `${m[3]}-${m[2]}-${m[1].slice(2)}` : s;
  }

  const isDailyBill = (d) => Array.isArray(d?.draws);
  const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;
  const totalCells = (t) => [t.qty, t.tRate, t.prize, t.balance].map(formatBillNumber);

  /** What both the on-screen bill and the image show. Rows without entries stay in the data only. */
  function billView(billData) {
    const d = billData || {};
    const daily = isDailyBill(d);
    const list = daily ? d.draws : [d];
    const draws = list.map((x, i) => {
      const same = list.filter((o) => o.slot === x.slot);
      const nth = same.length > 1 ? ` (${same.indexOf(list[i]) + 1} of ${same.length})` : "";
      const rows = (x.report?.rows || []).filter((r) => Number(r.qty) || Number(r.prize));
      return {
        name: `${x.slot || "-"} Draw${nth}`,
        result: x.hasResult ? String(x.result4d ?? "") : "",
        rows,
        sub: x.report?.subTotal || ZERO,
        subLabel: daily ? `${x.slot || ""} Sub Total`.trim() : "Sub Total",
        showSub: !daily || Boolean(x.hasResult),
        empty: rows.length ? "" : x.hasResult ? "No entries in this bill" : "Amounts will appear once the draw result is entered",
      };
    });
    const skipped = Number(d.skippedRows) || 0;
    const pending = daily ? d.pending || [] : [];
    const notes = [];
    if (d.isPreview) notes.push(`Preview (${d.approvedSi}/${d.totalSi} SIs approved so far)`);
    if (pending.length) notes.push(`Not included yet: ${pending.join(", ")} (validation pending)`);
    if (skipped > 0) notes.push(`${plural(skipped, "row")} not counted: price is outside the allowed ranges`);
    return {
      daily,
      group: String(d.groupCode || "-"),
      date: formatBillDate(d.date),
      tag: daily ? "Full Day" : draws[0].name,
      draws,
      total: daily ? d.grandTotal || ZERO : draws[0].sub,
      notes,
      screenNote: !d.ratesOutdated ? "" : daily
        ? "Some draws use the older rates they were generated with. Re-approve any SI in a draw to apply the current rates."
        : "This bill uses the older rates it was generated with. Re-approve any SI to apply the current rates.",
    };
  }

  const balCls = (v) => (v > 0 ? "kl-pos" : v < 0 ? "kl-neg" : "");
  const numTd = (v, cls = "") => `<td class="kl-col-num${cls ? " " + cls : ""}">${v}</td>`;
  const totalRow = (cls, label, t) =>
    `<tr class="${cls}"><td colspan="2">${esc(label)}</td>${totalCells(t).map((v, i) => numTd(v, i === 3 ? balCls(t.balance) : "")).join("")}</tr>`;
  const resultHtml = (r) => (r
    ? `<span class="kl-bill-result-pill">${esc(r)}</span>`
    : `<span class="kl-bill-result-pending"><i class="fa-regular fa-clock" aria-hidden="true"></i> Awaiting Draw Result</span>`);
  const metaHtml = (label, value, cls = "") =>
    `<div class="kl-bill-meta-box ${cls}"><span class="kl-meta-lbl">${label}</span><div class="kl-meta-val">${value}</div></div>`;

  function renderKlBillCardHtml(billData) {
    const v = billView(billData);
    const banner = (t, cls = "") => `<div class="kl-bill-preview-banner${cls}"><i class="fa-solid fa-circle-info" aria-hidden="true"></i> ${esc(t)}</div>`;
    const bodies = v.draws.map((x) => {
      const head = v.daily
        ? `<tr class="kl-draw-head"><th colspan="6" scope="rowgroup"><div><span class="kl-draw-name">${esc(x.name)}</span><span class="kl-draw-result">${x.result ? "<span>Result</span>" : ""}${resultHtml(x.result)}</span></div></th></tr>`
        : "";
      const rows = x.rows.map((r) => `<tr class="kl-bill-row"><td class="kl-col-ticket">${esc(r.ticket)}</td>${numTd(formatBillNumber(r.rate), "kl-col-rate")}${totalCells(r).map((c, i) => numTd(c, i === 3 ? balCls(r.balance) : "")).join("")}</tr>`).join("");
      const empty = x.empty ? `<tr class="kl-bill-empty"><td colspan="6">${esc(x.empty)}</td></tr>` : "";
      return `<tbody>${head}${rows}${empty}${x.showSub ? totalRow("kl-bill-subtotal", x.subLabel, x.sub) : ""}</tbody>`;
    }).join("");
    return `
      <div class="kl-bill-card" id="klBillPrintableArea">
        <div class="kl-bill-header">
          <div class="kl-bill-title-row">
            <span class="kl-bill-title"><span class="kl-bill-logo"><i class="fa-solid fa-receipt" aria-hidden="true"></i></span>${BILL_TITLE}</span>
            <span class="kl-bill-slot-tag">${esc(v.tag)}</span>
          </div>
          <div class="kl-bill-meta-grid">
            ${metaHtml("Group", esc(v.group), "is-group")}
            ${metaHtml("Date", esc(v.date || "-"))}
            ${v.daily ? metaHtml("Draws", v.draws.length) : metaHtml("Result", resultHtml(v.draws[0].result))}
            ${metaHtml(v.daily ? "Net Balance" : "Balance", formatBillNumber(v.total.balance), "is-balance")}
          </div>
        </div>
        ${v.notes.map((n) => banner(n)).join("")}${v.screenNote ? banner(v.screenNote, " kl-no-print") : ""}
        <div class="kl-bill-table-wrap">
          <table class="kl-bill-table">
            <thead><tr>${BILL_COLS.map((c, i) => `<th scope="col"${i ? ' class="kl-col-num"' : ""}>${c}</th>`).join("")}</tr></thead>
            ${bodies}
            ${v.daily ? `<tbody>${totalRow("kl-bill-grand", "Grand Total", v.total)}</tbody>` : ""}
          </table>
        </div>
      </div>
    `;
  }

  // The image always uses the light theme so it reads well in chats and on paper.
  const INK = {
    page: "#eef2f8", card: "#ffffff", text: "#0f1b3d", muted: "#5b6b82", line: "#d5deec", head: "#e8eefb", headText: "#34456b",
    zebra: "#f7f9fd", sub: "#e3ebff", subText: "#1e3a8a", draw: "#eef3ff", accent: "#2f5bff", pos: "#15803d", neg: "#c81e1e",
    navy: "#14245c", pill: "#fde68a", pillText: "#7c2d12", note: "#fff4dc", noteText: "#8a4b08",
  };
  const FONT = "'Plus Jakarta Sans', 'Segoe UI', Arial, sans-serif";
  const font = (w, s) => `${w} ${s}px ${FONT}`;

  /** Canvas text needs the web font loaded first; give up quickly when offline. */
  function loadBillFont() {
    if (!document.fonts?.load) return Promise.resolve();
    const load = Promise.all([500, 600, 700, 800].map((w) => document.fonts.load(font(w, 14)))).catch(() => {});
    return Promise.race([load, new Promise((r) => setTimeout(r, 1500))]);
  }

  function roundRect(ctx, x, y, w, h, r) {
    ctx.beginPath();
    ctx.moveTo(x + r, y);
    ctx.arcTo(x + w, y, x + w, y + h, r);
    ctx.arcTo(x + w, y + h, x, y + h, r);
    ctx.arcTo(x, y + h, x, y, r);
    ctx.arcTo(x, y, x + w, y, r);
    ctx.closePath();
  }

  function wrapText(ctx, text, max) {
    const lines = [];
    let line = "";
    for (const word of text.split(" ")) {
      const next = line ? `${line} ${word}` : word;
      if (line && ctx.measureText(next).width > max) { lines.push(line); line = word; } else line = next;
    }
    return [...lines, line];
  }

  /** Draws the bill as a high-DPI image with the same layout as the on-screen card. */
  function drawKlBillCanvas(billData) {
    const v = billView(billData);
    const canvas = document.createElement("canvas");
    const ctx = canvas.getContext("2d");
    const measure = (t, f) => { ctx.font = f; return ctx.measureText(t).width; };

    const pad = 24, cell = 14, headH = 168, thH = 40, rowH = 36, subH = 44, drawH = 46, emptyH = 64, grandH = 54;
    const body = font(600, 14), bold = font(800, 15), grandF = font(800, 16);
    const shown = v.draws.filter((x) => x.showSub);

    // Columns grow to fit their widest value.
    const cols = [130, 80, 80, 110, 110, 120];
    const fit = (i, t, f) => { cols[i] = Math.max(cols[i], Math.ceil(measure(t, f)) + cell * 2); };
    for (const x of v.draws) {
      for (const r of x.rows) { fit(0, String(r.ticket), font(700, 14)); fit(1, formatBillNumber(r.rate), body); totalCells(r).forEach((c, i) => fit(i + 2, c, font(700, 14))); }
      if (x.showSub) totalCells(x.sub).forEach((c, i) => fit(i + 2, c, bold));
    }
    if (v.daily) totalCells(v.total).forEach((c, i) => fit(i + 2, c, grandF));
    for (const x of shown) cols[0] = Math.max(cols[0], Math.ceil(measure(x.subLabel, bold)) + cell * 2 - cols[1]);
    const cw = cols.reduce((a, b) => a + b, 0);
    const xs = cols.reduce((a, w) => [...a, a[a.length - 1] + w], [pad]);

    ctx.font = font(600, 13);
    const notes = v.notes.map((n) => wrapText(ctx, n, cw - 40));
    const noteH = (l) => 16 + l.length * 19;
    const ch = headH + notes.reduce((a, l) => a + noteH(l), 0) + thH + (v.daily ? grandH : 0) +
      v.draws.reduce((a, x) => a + (v.daily ? drawH : 0) + (x.rows.length ? x.rows.length * rowH : emptyH) + (x.showSub ? subH : 0), 0);
    const W = cw + pad * 2, H = ch + pad * 2;
    // Phones refuse very large canvases.
    const scale = Math.min(2, Math.sqrt(15.5e6 / (W * H)), 15000 / H);
    canvas.width = Math.floor(W * scale);
    canvas.height = Math.floor(H * scale);
    ctx.scale(scale, scale);
    ctx.textBaseline = "middle";

    const rect = (x, y, w, h, c) => { ctx.fillStyle = c; ctx.fillRect(x, y, w, h); };
    const text = (t, x, y, f, c, align = "left") => { ctx.font = f; ctx.fillStyle = c; ctx.textAlign = align; ctx.fillText(t, x, y); };
    const shrink = (t, w, s, max) => { const m = measure(t, font(w, s)); return font(w, m > max ? Math.max(8, Math.floor((s * max) / m)) : s); };
    const line = (x1, y1, x2, y2, c = INK.line, w = 1) => { ctx.strokeStyle = c; ctx.lineWidth = w; ctx.beginPath(); ctx.moveTo(x1, y1); ctx.lineTo(x2, y2); ctx.stroke(); };
    const pill = (t, x, y, align = "left", s = 17) => {
      const f = font(800, s), w = measure(t, f) + 20, h = s + 11, left = align === "right" ? x - w : x;
      ctx.fillStyle = INK.pill; roundRect(ctx, left, y - h / 2, w, h, 7); ctx.fill();
      text(t, left + w / 2, y + 1, f, INK.pillText, "center");
      return w;
    };
    const tone = (n, base) => (n > 0 ? INK.pos : n < 0 ? INK.neg : base);
    const L = pad, R = pad + cw;

    rect(0, 0, W, H, INK.page);
    ctx.save();
    ctx.shadowColor = "rgba(15, 27, 61, 0.14)"; ctx.shadowBlur = 22 * scale; ctx.shadowOffsetY = 6 * scale;
    ctx.fillStyle = INK.card; roundRect(ctx, L, pad, cw, ch, 16); ctx.fill();
    ctx.restore();
    ctx.save();
    roundRect(ctx, L, pad, cw, ch, 16); ctx.clip();

    // Header
    const g = ctx.createLinearGradient(L, pad, R, pad + headH);
    g.addColorStop(0, "#1e3a8a"); g.addColorStop(0.55, "#2448e0"); g.addColorStop(1, "#2f5bff");
    rect(L, pad, cw, headH, g);
    ctx.fillStyle = "rgba(255,255,255,0.06)";
    ctx.beginPath(); ctx.arc(R - 30, pad - 10, 120, 0, Math.PI * 2); ctx.fill();
    ctx.beginPath(); ctx.arc(R - 150, pad + headH + 60, 90, 0, Math.PI * 2); ctx.fill();

    const ty = pad + 40;
    ctx.fillStyle = "rgba(255,255,255,0.18)"; roundRect(ctx, L + 20, ty - 19, 38, 38, 11); ctx.fill();
    ctx.fillStyle = "#fff"; roundRect(ctx, L + 31, ty - 11, 16, 22, 3); ctx.fill();
    for (const [o, w] of [[-5, 9], [0, 9], [5, 6]]) rect(L + 34.5, ty + o - 1, w, 2, "#2448e0");
    text(BILL_TITLE, L + 70, ty + 1, font(800, 23), "#fff");
    const tagW = measure(v.tag, font(700, 14)) + 28;
    ctx.fillStyle = "rgba(255,255,255,0.16)"; roundRect(ctx, R - 20 - tagW, ty - 15, tagW, 30, 15); ctx.fill();
    ctx.strokeStyle = "rgba(255,255,255,0.35)"; ctx.lineWidth = 1; ctx.stroke();
    text(v.tag, R - 20 - tagW / 2, ty + 1, font(700, 14), "#fff", "center");

    const my = pad + 80, mw = cw - 40;
    ctx.fillStyle = "rgba(255,255,255,0.13)"; roundRect(ctx, L + 20, my, mw, 68, 12); ctx.fill();
    const third = v.daily ? ["Draws", String(v.draws.length)] : ["Result", v.draws[0].result];
    const meta = [["Group", v.group], ["Date", v.date || "-"], third, [v.daily ? "Net Balance" : "Balance", formatBillNumber(v.total.balance)]];
    let mx = L + 20;
    [0.28, 0.2, v.draws[0].result || v.daily ? 0.22 : 0.28, 0].forEach((part, i) => {
      const w = part ? mw * part : L + 20 + mw - mx;
      if (i) line(mx, my + 14, mx, my + 54, "rgba(255,255,255,0.22)");
      text(meta[i][0].toUpperCase(), mx + 14, my + 20, font(700, 11), "rgba(255,255,255,0.82)");
      if (i === 2 && !v.daily) {
        if (meta[i][1]) pill(meta[i][1], mx + 14, my + 44);
        else text("Awaiting Draw Result", mx + 14, my + 44, shrink("Awaiting Draw Result", 700, 14, w - 24), "#fff");
      } else if (i === 0 && measure(v.group, font(800, 12)) > w - 26) {
        const half = Math.ceil(v.group.length / 2), parts = [v.group.slice(0, half), v.group.slice(half)];
        const f = shrink(parts[0], 800, 12, w - 26);
        parts.forEach((p, k) => text(p, mx + 14, my + 38 + k * 15, f, "#fff"));
      } else text(meta[i][1], mx + 14, my + 45, shrink(meta[i][1], 800, 17, w - 26), "#fff");
      mx += w;
    });

    let y = pad + headH;
    for (const l of notes) {
      rect(L, y, cw, noteH(l), INK.note);
      l.forEach((t, i) => text(t, L + 20, y + 18 + i * 19, font(600, 13), INK.noteText));
      y += noteH(l);
    }

    const grid = (h, from = 1, c = INK.line) => { for (let i = from; i < 6; i++) line(xs[i], y, xs[i], y + h, c); };
    const rowCells = (vals, h, f, c, last) => vals.forEach((t, i) => text(t, xs[i + 3] - cell, y + h / 2 + 1, f, i === 3 ? last : c, "right"));

    rect(L, y, cw, thH, INK.head);
    BILL_COLS.forEach((c, i) => text(c.toUpperCase(), i ? xs[i + 1] - cell : L + cell, y + thH / 2 + 1, font(700, 12), INK.headText, i ? "right" : "left"));
    grid(thH);
    y += thH;

    for (const x of v.draws) {
      if (v.daily) {
        rect(L, y, cw, drawH, INK.draw);
        rect(L, y, 5, drawH, INK.accent);
        line(L, y, R, y);
        text(x.name, L + 18, y + drawH / 2 + 1, font(800, 16), INK.subText);
        if (x.result) {
          const w = pill(x.result, R - cell, y + drawH / 2, "right", 15);
          text("Result", R - cell - w - 10, y + drawH / 2 + 1, font(600, 13), INK.muted, "right");
        } else text("Awaiting Draw Result", R - cell, y + drawH / 2 + 1, font(700, 13), INK.noteText, "right");
        y += drawH;
      }
      x.rows.forEach((r, i) => {
        rect(L, y, cw, rowH, i % 2 ? INK.zebra : INK.card);
        line(L, y, R, y);
        grid(rowH);
        text(String(r.ticket), L + cell, y + rowH / 2 + 1, font(700, 14), INK.text);
        text(formatBillNumber(r.rate), xs[2] - cell, y + rowH / 2 + 1, body, INK.muted, "right");
        const vals = totalCells(r);
        vals.forEach((t, k) => text(t, xs[k + 3] - cell, y + rowH / 2 + 1, k === 3 ? font(700, 14) : body, k === 3 ? tone(r.balance, INK.text) : INK.text, "right"));
        y += rowH;
      });
      if (x.empty) {
        line(L, y, R, y);
        text(x.empty, L + cw / 2, y + emptyH / 2, font(600, 14), INK.muted, "center");
        y += emptyH;
      }
      if (x.showSub) {
        rect(L, y, cw, subH, INK.sub);
        line(L, y + 1, R, y + 1, "#a9bdf5", 2);
        grid(subH, 2, "#c3d2fa");
        text(x.subLabel, L + cell, y + subH / 2 + 1, bold, INK.subText);
        rowCells(totalCells(x.sub), subH, bold, INK.subText, tone(x.sub.balance, INK.subText));
        y += subH;
      }
    }
    if (v.daily) {
      rect(L, y, cw, grandH, INK.navy);
      grid(grandH, 2, "rgba(255,255,255,0.18)");
      text("Grand Total", L + cell, y + grandH / 2 + 1, grandF, "#fff");
      const b = v.total.balance;
      rowCells(totalCells(v.total), grandH, grandF, "#fff", b > 0 ? "#86efac" : b < 0 ? "#fca5a5" : "#fff");
    }
    ctx.restore();
    ctx.strokeStyle = INK.line; ctx.lineWidth = 1;
    roundRect(ctx, L + 0.5, pad + 0.5, cw - 1, ch - 1, 16); ctx.stroke();
    return canvas;
  }

  function billPngName(billData) {
    const safeGroup = String(billData.groupCode || "Group").replace(/[^\w.-]+/g, "_");
    return `Daily_Report_${safeGroup}_${formatBillDate(billData.date)}_${isDailyBill(billData) ? "Full_Day" : billData.slot || ""}.png`;
  }

  function canShareFiles(files) {
    try {
      return typeof navigator.share === "function" && typeof navigator.canShare === "function" && navigator.canShare({ files });
    } catch {
      return false;
    }
  }

  let shareRun = 0;

  // The image is built when the bill opens, because iOS only opens the share sheet
  // when navigator.share is called directly from the tap.
  function setupShareButton(modal, billData) {
    const run = ++shareRun;
    const btn = modal.querySelector("#inAppFinalBillShareBtn");
    const dlBtn = modal.querySelector("#inAppFinalBillPngBtn");
    const note = modal.querySelector("#inAppFinalBillShareNote");
    const name = billPngName(billData).replace(/[^\w.-]+/g, "_");
    const setNote = (text) => {
      note.textContent = text;
      note.hidden = !text;
    };
    const setAvailable = (on) => {
      btn.hidden = !on;
      dlBtn.classList.toggle("btn-primary", !on);
      dlBtn.classList.toggle("btn-outline", on);
    };
    const failed = () => {
      if (run === shareRun) setNote("Could not share the bill. Please download it and send the image.");
    };

    setNote("");
    btn.onclick = null;
    btn.disabled = true;
    const supported = typeof File === "function" && canShareFiles([new File([""], name, { type: "image/png" })]);
    setAvailable(supported);
    if (!supported) return;

    try {
      drawKlBillCanvas(billData).toBlob((blob) => {
        if (run !== shareRun) return;
        const files = blob ? [new File([blob], name, { type: "image/png" })] : [];
        if (!blob || !canShareFiles(files)) return setAvailable(false);
        let sharing = false;
        btn.onclick = async () => {
          if (sharing) return;
          sharing = true;
          setNote("");
          try {
            // Only the file: some apps drop the image when text is sent with it.
            await navigator.share({ files });
          } catch (err) {
            if (err?.name !== "AbortError") failed();
          } finally {
            sharing = false;
          }
        };
        btn.disabled = false;
      }, "image/png");
    } catch {
      setAvailable(false);
    }
  }

  function downloadKlBillPng(billData) {
    return loadBillFont().then(() => {
      drawKlBillCanvas(billData).toBlob((blob) => {
        if (!blob) return;
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = billPngName(billData);
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 3000);
      }, "image/png");
    });
  }

  let openRun = 0, opener = null;

  function closeBillModal() {
    openRun++;
    const modal = document.getElementById("inAppFinalBillModal");
    if (!modal?.classList.contains("show")) return;
    modal.classList.remove("show");
    if (opener?.isConnected) opener.focus({ preventScroll: true });
    opener = null;
  }

  function ensureFinalBillModalDom() {
    let modal = document.getElementById("inAppFinalBillModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "inAppFinalBillModal";
    modal.className = "modal-overlay";
    modal.setAttribute("role", "dialog");
    modal.setAttribute("aria-modal", "true");
    modal.setAttribute("aria-labelledby", "inAppFinalBillTitle");
    modal.innerHTML = `
      <div class="modal-card modal-lg kl-bill-modal-card" onclick="event.stopPropagation()">
        <div class="modal-header">
          <div>
            <h3 id="inAppFinalBillTitle">Final Bill</h3>
            <p class="muted small" id="inAppFinalBillSub"></p>
          </div>
          <button type="button" class="btn-icon" id="inAppFinalBillClose" aria-label="Close"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button>
        </div>
        <div class="modal-body" id="inAppFinalBillBody"></div>
        <div class="modal-footer kl-bill-modal-footer">
          <p class="kl-bill-share-note" id="inAppFinalBillShareNote" role="status" hidden></p>
          <div id="inAppFinalBillLeftActions"></div>
          <div class="kl-bill-right-actions">
            <button type="button" class="btn btn-outline btn-sm" id="inAppFinalBillPrintBtn">
              <i class="fa-solid fa-print" aria-hidden="true"></i> Print / PDF
            </button>
            <button type="button" class="btn btn-primary btn-sm" id="inAppFinalBillPngBtn">
              <i class="fa-solid fa-download" aria-hidden="true"></i> Download PNG
            </button>
            <button type="button" class="btn btn-primary btn-sm" id="inAppFinalBillShareBtn" hidden>
              <i class="fa-solid fa-share-nodes" aria-hidden="true"></i> Share
            </button>
          </div>
        </div>
      </div>
    `;
    modal.addEventListener("click", closeBillModal);
    // On window, so the validation workspace underneath still sees this modal as open.
    window.addEventListener("keydown", (e) => { if (e.key === "Escape" && modal.classList.contains("show")) closeBillModal(); });
    document.body.appendChild(modal);
    modal.querySelector("#inAppFinalBillClose").addEventListener("click", closeBillModal);
    return modal;
  }

  async function fetchBill(url, apiFetch) {
    const fn =
      apiFetch ||
      ((p, opts = {}) =>
        fetch(p, {
          ...opts,
          headers: {
            "x-auth-token": localStorage.getItem("authToken") || "",
            ...(opts.headers || {}),
          },
        }));
    const res = await fn(url);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "Could not load Final Bill");
      err.code = data.code;
      throw err;
    }
    return data;
  }

  const fetchFinalBillData = (sessionId, { apiFetch, preview = false } = {}) =>
    fetchBill(`/api/sessions/${sessionId}/final-bill${preview ? "?preview=1" : ""}`, apiFetch);
  const fetchDailyBillData = (code, date, { apiFetch } = {}) =>
    fetchBill(`/api/groups/${encodeURIComponent(code)}/daily-bill?date=${encodeURIComponent(date)}`, apiFetch);

  /** Loads a bill into the modal; only the latest request is shown. */
  async function showBill(load, opts, { back = null } = {}) {
    const run = ++openRun;
    const existing = document.getElementById("inAppFinalBillModal");
    const switching = Boolean(existing?.classList.contains("show"));
    try {
      const [data] = await Promise.all([load(), loadBillFont()]);
      if (run !== openRun) return;
      const modal = ensureFinalBillModalDom();
      const daily = isDailyBill(data);
      const day = formatBillDate(data.date);
      modal.querySelector("#inAppFinalBillTitle").textContent = `${daily ? "Full Day Bill" : "Final Bill"} · ${data.groupCode}`;
      modal.querySelector("#inAppFinalBillSub").textContent = `${day} · ${daily ? plural(data.draws.length, "draw") : `Slot ${data.slot}`}`;
      const body = modal.querySelector("#inAppFinalBillBody");
      body.innerHTML = renderKlBillCardHtml(data);
      body.scrollTop = 0;

      const left = modal.querySelector("#inAppFinalBillLeftActions");
      left.innerHTML = "";
      const add = (id, cls, icon, label, onClick) => {
        const b = document.createElement("button");
        b.type = "button";
        b.id = id;
        b.className = `btn ${cls} btn-sm`;
        b.innerHTML = `<i class="${icon}" aria-hidden="true"></i> ${esc(label)}`;
        b.onclick = async () => {
          b.disabled = true;
          try { await onClick(); } finally { b.disabled = false; }
        };
        left.appendChild(b);
      };
      if (!daily && !data.isPreview && data.groupCode && data.date) {
        add("inAppFullDayBtn", "btn-outline", "fa-solid fa-layer-group", "Full Day", () =>
          showBill(() => fetchDailyBillData(data.groupCode, data.date, opts), opts, { back: data }));
      }
      if (daily && back) {
        add("inAppOneDrawBtn", "btn-outline", "fa-solid fa-arrow-left", `${back.slot} only`, () => showBill(async () => back, opts));
      }
      if (!daily && data.hasFallbackImage && typeof opts.onFallbackImage === "function") {
        add("inAppFallbackImgBtn", "btn-ghost", "fa-regular fa-image", "View Manual Image", () => {
          closeBillModal();
          opts.onFallbackImage(opts.sessionId);
        });
      }

      modal.querySelector("#inAppFinalBillPngBtn").onclick = () => downloadKlBillPng(data);
      modal.querySelector("#inAppFinalBillPrintBtn").onclick = () => window.print();
      setupShareButton(modal, data);
      if (!switching) opener = document.activeElement;
      modal.classList.add("show");
      modal.querySelector("#inAppFinalBillClose").focus({ preventScroll: true });
    } catch (err) {
      if (run !== openRun) return;
      const msg = err.message || "Could not load Final Bill";
      // Toasts sit behind the modal, so a failed switch is reported inside it.
      if (switching) {
        const note = existing.querySelector("#inAppFinalBillShareNote");
        note.textContent = msg;
        note.hidden = false;
      } else if (opts.showToast) opts.showToast(msg, "error");
    }
  }

  function openFinalBillModal(sessionId, opts = {}) {
    return showBill(() => fetchFinalBillData(sessionId, opts), { ...opts, sessionId });
  }

  function openDailyBillModal(code, date, opts = {}) {
    return showBill(() => fetchDailyBillData(code, date, opts), opts);
  }

  async function quickDownloadFinalBillPng(sessionId, { apiFetch, showToast } = {}) {
    try {
      const data = await fetchFinalBillData(sessionId, { apiFetch, preview: false });
      await downloadKlBillPng(data);
    } catch (err) {
      if (showToast) showToast(err.message || "Could not download Final Bill", "error");
    }
  }

  const exported = {
    formatBillNumber,
    formatBillDate,
    billPngName,
    renderKlBillCardHtml,
    drawKlBillCanvas,
    downloadKlBillPng,
    openFinalBillModal,
    openDailyBillModal,
    quickDownloadFinalBillPng,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (typeof window !== "undefined") {
    Object.assign(window, exported);
  }
})();
