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

  function renderKlBillCardHtml(billData) {
    const d = billData || {};
    const rows = d.report?.rows || [];
    const sub = d.report?.subTotal || { qty: 0, tRate: 0, prize: 0, balance: 0 };
    const resultBadge = d.hasResult
      ? `<span class="kl-bill-result-pill">${esc(d.result4d)}</span>`
      : `<span class="kl-bill-result-pending"><i class="fa-regular fa-clock"></i> Awaiting Draw Result</span>`;
    const previewNote = d.isPreview
      ? `<div class="kl-bill-preview-banner"><i class="fa-solid fa-circle-info"></i> Preview (${d.approvedSi}/${d.totalSi} SIs approved so far)</div>`
      : "";
    const skipped = Number(d.skippedRows) || 0;
    const rateNotes =
      (skipped > 0 ? `<div class="kl-bill-preview-banner"><i class="fa-solid fa-triangle-exclamation"></i> ${skipped} row${skipped === 1 ? "" : "s"} not counted: price is outside the allowed ranges</div>` : "") +
      (d.ratesOutdated ? `<div class="kl-bill-preview-banner kl-no-print"><i class="fa-solid fa-lock"></i> This bill uses the older rates it was generated with. Re-approve any SI to apply the current rates.</div>` : "");

    const bodyRows = rows
      .map((r) => {
        const isZero = r.qty === 0 && r.prize === 0;
        const balCls = r.balance > 0 ? "kl-pos" : r.balance < 0 ? "kl-neg" : "";
        return `<tr class="${isZero ? "kl-row-zero" : ""}">
          <td class="kl-col-ticket">${esc(r.ticket)}</td>
          <td class="kl-col-num">${formatBillNumber(r.rate)}</td>
          <td class="kl-col-num">${formatBillNumber(r.qty)}</td>
          <td class="kl-col-num">${formatBillNumber(r.tRate)}</td>
          <td class="kl-col-num">${formatBillNumber(r.prize)}</td>
          <td class="kl-col-num ${balCls}">${formatBillNumber(r.balance)}</td>
        </tr>`;
      })
      .join("");

    const subCls = sub.balance > 0 ? "kl-pos" : sub.balance < 0 ? "kl-neg" : "";

    return `
      <div class="kl-bill-card" id="klBillPrintableArea">
        ${previewNote}${rateNotes}
        <div class="kl-bill-header">
          <div class="kl-bill-title-row">
            <span class="kl-bill-title"><i class="fa-solid fa-receipt"></i> KL Report</span>
            <span class="kl-bill-slot-tag">${esc(d.date || "")} · ${esc(d.slot || "")}</span>
          </div>
          <div class="kl-bill-meta-grid">
            <div class="kl-bill-meta-box">
              <span class="kl-meta-lbl">Group</span>
              <strong class="kl-meta-val">${esc(d.groupCode || "-")}</strong>
            </div>
            <div class="kl-bill-meta-box">
              <span class="kl-meta-lbl">Result</span>
              <div class="kl-meta-val">${resultBadge}</div>
            </div>
          </div>
        </div>
        <div class="kl-bill-table-wrap">
          <table class="kl-bill-table">
            <thead>
              <tr>
                <th>Ticket</th>
                <th class="kl-col-num">Rate</th>
                <th class="kl-col-num">Qty</th>
                <th class="kl-col-num">T.Rate</th>
                <th class="kl-col-num">Prize</th>
                <th class="kl-col-num">Balance</th>
              </tr>
            </thead>
            <tbody>${bodyRows}</tbody>
            <tfoot>
              <tr class="kl-bill-subtotal">
                <td>Sub Total</td>
                <td></td>
                <td class="kl-col-num">${formatBillNumber(sub.qty)}</td>
                <td class="kl-col-num">${formatBillNumber(sub.tRate)}</td>
                <td class="kl-col-num">${formatBillNumber(sub.prize)}</td>
                <td class="kl-col-num ${subCls}">${formatBillNumber(sub.balance)}</td>
              </tr>
            </tfoot>
          </table>
        </div>
      </div>
    `;
  }

  /**
   * Draws a high-DPI shareable KL Report PNG onto a canvas (matches classic Excel sheet look).
   */
  function drawKlBillCanvas(billData) {
    const dpr = 2;
    const width = 680;
    const rows = billData?.report?.rows || [];
    const sub = billData?.report?.subTotal || { qty: 0, tRate: 0, prize: 0, balance: 0 };
    const rowH = 30;
    const headerH = 128;
    const tableHeadH = 34;
    const footerH = 44;
    const pad = 24;
    const height = pad * 2 + headerH + tableHeadH + rows.length * rowH + footerH;

    const canvas = document.createElement("canvas");
    canvas.width = width * dpr;
    canvas.height = height * dpr;
    const ctx = canvas.getContext("2d");
    ctx.scale(dpr, dpr);

    // Background
    ctx.fillStyle = "#f8fafc";
    ctx.fillRect(0, 0, width, height);

    // Card frame
    const cx = pad;
    const cy = pad;
    const cw = width - pad * 2;
    const ch = height - pad * 2;
    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 2;
    ctx.fillRect(cx, cy, cw, ch);
    ctx.strokeRect(cx, cy, cw, ch);

    // Top banner (Deep Royal Blue)
    ctx.fillStyle = "#1e3a8a";
    ctx.fillRect(cx, cy, cw, 48);
    ctx.fillStyle = "#ffffff";
    ctx.font = "bold 20px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("KL Report", cx + 18, cy + 31);
    ctx.font = "600 13px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.textAlign = "right";
    ctx.fillText(`${billData.date || ""}  •  ${billData.slot || ""}`, cx + cw - 18, cy + 30);

    // Group & Result strip
    const metaY = cy + 48;
    ctx.fillStyle = "#fef9c3";
    ctx.fillRect(cx, metaY, cw, 80);
    ctx.strokeStyle = "#cbd5e1";
    ctx.lineWidth = 1;
    ctx.beginPath();
    ctx.moveTo(cx, metaY + 40);
    ctx.lineTo(cx + cw, metaY + 40);
    ctx.moveTo(cx, metaY + 80);
    ctx.lineTo(cx + cw, metaY + 80);
    ctx.stroke();

    ctx.fillStyle = "#334155";
    ctx.font = "bold 14px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("Group", cx + 18, metaY + 25);
    ctx.fillText("Result", cx + 18, metaY + 65);

    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 16px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.fillText(String(billData.groupCode || "-"), cx + 120, metaY + 26);
    ctx.fillStyle = billData.hasResult ? "#b91c1c" : "#64748b";
    ctx.font = "bold 18px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.fillText(billData.hasResult ? String(billData.result4d) : "Awaiting Result", cx + 120, metaY + 66);

    // Columns
    const cols = [
      { label: "Ticket", x: cx + 16, align: "left" },
      { label: "Rate", x: cx + 215, align: "right" },
      { label: "Qty", x: cx + 305, align: "right" },
      { label: "T.Rate", x: cx + 415, align: "right" },
      { label: "Prize", x: cx + 520, align: "right" },
      { label: "Balance", x: cx + cw - 16, align: "right" },
    ];

    const thY = cy + headerH;
    ctx.fillStyle = "#e2e8f0";
    ctx.fillRect(cx, thY, cw, tableHeadH);
    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 13px 'Plus Jakarta Sans', Arial, sans-serif";
    for (const c of cols) {
      ctx.textAlign = c.align;
      ctx.fillText(c.label, c.x, thY + 22);
    }

    // Data rows
    rows.forEach((r, idx) => {
      const ry = thY + tableHeadH + idx * rowH;
      ctx.fillStyle = idx % 2 === 0 ? "#ffffff" : "#f8fafc";
      ctx.fillRect(cx, ry, cw, rowH);
      ctx.strokeStyle = "#e2e8f0";
      ctx.beginPath();
      ctx.moveTo(cx, ry + rowH);
      ctx.lineTo(cx + cw, ry + rowH);
      ctx.stroke();

      const muted = r.qty === 0 && r.prize === 0;
      ctx.font = muted ? "500 13px 'Plus Jakarta Sans', Arial, sans-serif" : "600 13px 'Plus Jakarta Sans', Arial, sans-serif";
      ctx.fillStyle = muted ? "#94a3b8" : "#0f172a";
      ctx.textAlign = "left";
      ctx.fillText(String(r.ticket), cols[0].x, ry + 20);

      ctx.textAlign = "right";
      ctx.fillText(formatBillNumber(r.rate), cols[1].x, ry + 20);
      ctx.fillText(formatBillNumber(r.qty), cols[2].x, ry + 20);
      ctx.fillText(formatBillNumber(r.tRate), cols[3].x, ry + 20);
      ctx.fillText(formatBillNumber(r.prize), cols[4].x, ry + 20);

      if (r.balance > 0) ctx.fillStyle = "#15803d";
      else if (r.balance < 0) ctx.fillStyle = "#dc2626";
      ctx.fillText(formatBillNumber(r.balance), cols[5].x, ry + 20);
    });

    // Sub Total footer
    const fy = thY + tableHeadH + rows.length * rowH;
    ctx.fillStyle = "#dcfce7";
    ctx.fillRect(cx, fy, cw, footerH);
    ctx.strokeStyle = "#1e293b";
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(cx, fy);
    ctx.lineTo(cx + cw, fy);
    ctx.stroke();

    ctx.fillStyle = "#0f172a";
    ctx.font = "bold 14px 'Plus Jakarta Sans', Arial, sans-serif";
    ctx.textAlign = "left";
    ctx.fillText("Sub Total", cols[0].x, fy + 27);
    ctx.textAlign = "right";
    ctx.fillText(formatBillNumber(sub.qty), cols[2].x, fy + 27);
    ctx.fillText(formatBillNumber(sub.tRate), cols[3].x, fy + 27);
    ctx.fillText(formatBillNumber(sub.prize), cols[4].x, fy + 27);
    ctx.fillStyle = sub.balance > 0 ? "#15803d" : sub.balance < 0 ? "#dc2626" : "#0f172a";
    ctx.fillText(formatBillNumber(sub.balance), cols[5].x, fy + 27);

    return canvas;
  }

  function billPngName(billData) {
    const safeGroup = String(billData.groupCode || "Group").replace(/[^\w.-]+/g, "_");
    return `Final_Bill_${safeGroup}_${billData.date || ""}_${billData.slot || ""}.png`;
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
    const canvas = drawKlBillCanvas(billData);
    canvas.toBlob((blob) => {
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
  }

  function ensureFinalBillModalDom() {
    let modal = document.getElementById("inAppFinalBillModal");
    if (modal) return modal;
    modal = document.createElement("div");
    modal.id = "inAppFinalBillModal";
    modal.className = "modal-overlay";
    modal.innerHTML = `
      <div class="modal-card modal-lg kl-bill-modal-card" onclick="event.stopPropagation()">
        <div class="modal-header">
          <div>
            <h3 id="inAppFinalBillTitle">Final Bill</h3>
            <p class="muted small" id="inAppFinalBillSub"></p>
          </div>
          <button type="button" class="btn-icon" id="inAppFinalBillClose" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <div class="modal-body" id="inAppFinalBillBody"></div>
        <div class="modal-footer kl-bill-modal-footer">
          <p class="kl-bill-share-note" id="inAppFinalBillShareNote" role="status" hidden></p>
          <div id="inAppFinalBillLeftActions"></div>
          <div class="kl-bill-right-actions">
            <button type="button" class="btn btn-outline btn-sm" id="inAppFinalBillPrintBtn">
              <i class="fa-solid fa-print"></i> Print / PDF
            </button>
            <button type="button" class="btn btn-primary btn-sm" id="inAppFinalBillPngBtn">
              <i class="fa-solid fa-download"></i> Download Bill PNG
            </button>
            <button type="button" class="btn btn-primary btn-sm" id="inAppFinalBillShareBtn" hidden>
              <i class="fa-solid fa-share-nodes"></i> Share
            </button>
          </div>
        </div>
      </div>
    `;
    modal.addEventListener("click", () => modal.classList.remove("show"));
    document.body.appendChild(modal);
    modal.querySelector("#inAppFinalBillClose").addEventListener("click", () => modal.classList.remove("show"));
    return modal;
  }

  async function fetchFinalBillData(sessionId, { apiFetch, preview = false } = {}) {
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
    const qs = preview ? "?preview=1" : "";
    const res = await fn(`/api/sessions/${sessionId}/final-bill${qs}`);
    const data = await res.json().catch(() => ({}));
    if (!res.ok) {
      const err = new Error(data.error || "Could not load Final Bill");
      err.code = data.code;
      throw err;
    }
    return data;
  }

  async function openFinalBillModal(sessionId, { apiFetch, showToast, preview = false, onFallbackImage = null } = {}) {
    try {
      const data = await fetchFinalBillData(sessionId, { apiFetch, preview });
      const modal = ensureFinalBillModalDom();
      modal.querySelector("#inAppFinalBillTitle").textContent = `Final Bill · ${data.groupCode}`;
      modal.querySelector("#inAppFinalBillSub").textContent = `${data.date} · Slot ${data.slot}`;
      modal.querySelector("#inAppFinalBillBody").innerHTML = renderKlBillCardHtml(data);

      const left = modal.querySelector("#inAppFinalBillLeftActions");
      if (data.hasFallbackImage && typeof onFallbackImage === "function") {
        left.innerHTML = `<button type="button" class="btn btn-ghost btn-sm" id="inAppFallbackImgBtn"><i class="fa-regular fa-image"></i> View Manual Image</button>`;
        left.querySelector("#inAppFallbackImgBtn").onclick = () => {
          modal.classList.remove("show");
          onFallbackImage(sessionId);
        };
      } else {
        left.innerHTML = "";
      }

      modal.querySelector("#inAppFinalBillPngBtn").onclick = () => downloadKlBillPng(data);
      modal.querySelector("#inAppFinalBillPrintBtn").onclick = () => window.print();
      setupShareButton(modal, data);
      modal.classList.add("show");
    } catch (err) {
      if (showToast) showToast(err.message || "Could not load Final Bill", "error");
    }
  }

  async function quickDownloadFinalBillPng(sessionId, { apiFetch, showToast } = {}) {
    try {
      const data = await fetchFinalBillData(sessionId, { apiFetch, preview: false });
      downloadKlBillPng(data);
    } catch (err) {
      if (showToast) showToast(err.message || "Could not download Final Bill", "error");
    }
  }

  const exported = {
    formatBillNumber,
    renderKlBillCardHtml,
    drawKlBillCanvas,
    downloadKlBillPng,
    openFinalBillModal,
    quickDownloadFinalBillPng,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (typeof window !== "undefined") {
    Object.assign(window, exported);
  }
})();
