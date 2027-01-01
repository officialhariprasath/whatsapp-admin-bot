(function () {
  const VALID_BOARDS = [
    "A", "B", "C", "AB", "BC", "AC", "ABC",
    "DABC", "1DALL", "2DALL", "3DBox", "4DBox",
  ];

  const BOARD_DIGITS = {
    A: 1, B: 1, C: 1, "1DALL": 1,
    AB: 2, BC: 2, AC: 2, "2DALL": 2,
    ABC: 3, "3DBox": 3,
    DABC: 4, "4DBox": 4,
  };

  function esc(s) {
    return String(s ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  function todayIndiaIso(now = new Date()) {
    const d = now instanceof Date ? now : new Date(now);
    return new Intl.DateTimeFormat("en-CA", {
      timeZone: "Asia/Kolkata",
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
    }).format(d);
  }

  function expectedDigitsForBoard(board) {
    return BOARD_DIGITS[String(board || "").trim()] || 4;
  }

  const PRICE_BANDS_BY_FAMILY = {
    1: ["1D"], 2: ["2D"], 3: ["3D_10", "3D_25", "3D_30", "3D_60"], 4: ["4D_20", "4D_60", "4D_100"],
  };
  function priceBandsFor(board, bands) {
    if (!bands || !VALID_BOARDS.includes(board)) return [];
    return (PRICE_BANDS_BY_FAMILY[expectedDigitsForBoard(board)] || []).map((b) => bands[b]).filter(Boolean);
  }
  /** True when a valid row would be left out of the bill because its price fits no range. */
  function priceOutOfRange(r, bands) {
    const board = String(r?.board ?? "").trim();
    const list = priceBandsFor(board, bands);
    if (!list.length || !/^\d+$/.test(String(r?.no ?? "").trim())) return false;
    const num = (v) => parseFloat(String(v ?? "").replace(/\s+/g, "")) || 0;
    const price = num(r.price);
    if (price <= 0 || num(r.set) <= 0) return false;
    return !list.some((b) => price >= b.minPrice && price <= b.maxPrice);
  }
  function priceWarningHtml(rows, bands) {
    const out = [];
    rows.forEach((r, i) => {
      if (!priceOutOfRange(r, bands)) return;
      const allowed = priceBandsFor(String(r.board).trim(), bands).map((b) => `${b.minPrice}–${b.maxPrice}`).join(", ");
      out.push(`<div>Row ${i + 1}: price ${esc(r.price)} is outside the allowed ranges (${esc(allowed)}) and will not be counted in the bill.</div>`);
    });
    return out.length ? `<div class="kl-rate-warning" role="status">${out.join("")}</div>` : "";
  }

  function rowNeedsFix(r) {
    const b = String(r?.board || "").trim();
    const n = String(r?.no || "").trim();
    if (!VALID_BOARDS.includes(b)) return true;
    if (!/^\d+$/.test(n) || n.length !== expectedDigitsForBoard(b)) return true;
    if (!(Number(r?.price) > 0) || !(Number(r?.set) > 0)) return true;
    return false;
  }

  function itemNeedsNaAttention(item) {
    if (!item) return false;
    const rows = item.is_approved ? item.approved_rows || [] : item.raw_rows || [];
    if (item.has_na && !item.is_approved) return true;
    return rows.some((r) => rowNeedsFix(r));
  }

  function computeValidationFilterCounts(items = []) {
    let unapproved = 0;
    let na = 0;
    let edited = 0;
    for (const it of items) {
      if (!it.is_approved) unapproved += 1;
      if (itemNeedsNaAttention(it)) na += 1;
      if (it.was_edited) edited += 1;
    }
    return { all: items.length, unapproved, na, edited };
  }

  function filterValidationItems(items = [], filterKey = "all") {
    if (filterKey === "unapproved") return items.filter((it) => !it.is_approved);
    if (filterKey === "na") return items.filter((it) => itemNeedsNaAttention(it));
    if (filterKey === "edited") return items.filter((it) => Boolean(it.was_edited));
    return items;
  }

  function canAdvanceNextSi(currentItem, isEditing) {
    if (!currentItem || isEditing) return false;
    return Boolean(currentItem.is_approved);
  }

  /**
   * Renders role-appropriate In-App Billing action buttons for a session row/card.
   * Accepts both raw DB session objects (`id`, `model_excel_path`) and dashboard-map rows (`session_id`, `has_model_excel`).
   */
  const DEFAULT_ROLE_PERMS = {
    manager: {
      excel_download: true,
      model_upload: true,
      validate: true,
      slot_results: true,
      final_bill: true,
      validated_excel: true,
      bill_upload: true,
      bill_view: true,
    },
    agent: { final_bill: true, bill_view: true },
  };

  /** Effective permission map for `role`; `perms` from /api/me overrides the role defaults. Admin is always allowed. */
  function effectivePerms(role, perms) {
    if (role === "admin") return new Proxy({}, { get: () => true });
    return { ...(DEFAULT_ROLE_PERMS[role] || {}), ...(perms || {}) };
  }

  let billingPermsCtx = effectivePerms("admin");

  /** Pages call this after /api/me so modals only offer actions the server will allow. */
  function setBillingPermissions(role, perms) {
    billingPermsCtx = effectivePerms(role, perms);
  }

  function canBilling(key) {
    return Boolean(billingPermsCtx[key]);
  }

  /** Same rule as kl-engine siAccuracy: approved SIs that were never edited count as correct. */
  function siAccuracyText(session) {
    const reviewed = Math.max(0, Number(session?.approved_si ?? session?.approvedSi) || 0);
    if (!reviewed) return "";
    const edited = Math.min(reviewed, Math.max(0, Number(session?.edited_si ?? session?.editedSi) || 0));
    const correct = reviewed - edited;
    const pct = Math.round((correct / reviewed) * 1000) / 10;
    return `${pct}% correct (${correct}/${reviewed})`;
  }

  function siAccuracyBadgeHtml(session) {
    const text = siAccuracyText(session);
    if (!text) return "";
    const edited = Math.max(0, Number(session?.edited_si ?? session?.editedSi) || 0);
    return `<span class="kl-accuracy-badge" title="SIs approved without any edit = correct. Edited: ${edited}">
      <i class="fa-solid fa-bullseye"></i> ${esc(text)}
    </span>`;
  }

  function renderSessionBillingActionsHtml(session, { role = "admin", dateStr = "", perms = null } = {}) {
    if (!session) return "";
    const can = effectivePerms(role, perms);
    const sid = session.id ?? session.session_id;
    if (!sid) return "";

    const isActive = session.status === "started" || session.status === "receiving" || session.status === "idle";
    const hasModel = Boolean(session.has_model_excel || session.model_excel_path || session.model_uploaded_at);
    const totalSi = Number(session.total_si) || 0;
    const approvedSi = Number(session.approved_si) || 0;
    const isValidated = Boolean(session.is_validated || session.validated_at || (hasModel && approvedSi === totalSi));
    const slotResult = session.slot_result || "";
    const slot = session.slot || "";
    const hasLegacyBill = Boolean(session.has_bill || session.bill_image_path);

    const legacyBillButtons = () => [
      `<button type="button" class="btn btn-primary btn-sm" data-bill-action="legacy-bill-view" data-session-id="${sid}">
        <i class="fa-regular fa-image"></i> View Bill
      </button>`,
      `<button type="button" class="btn btn-outline btn-sm" data-bill-action="legacy-bill-download" data-session-id="${sid}">
        <i class="fa-solid fa-download"></i> Download Bill
      </button>`,
    ];

    // Read-only view (agent defaults): Final Bill + PNG when validated, else the manual bill image.
    if (!can.model_upload && !can.validate) {
      const parts = [];
      if (isValidated && can.final_bill) {
        parts.push(
          `<button type="button" class="btn btn-primary btn-sm" data-bill-action="final-bill" data-session-id="${sid}">
            <i class="fa-solid fa-receipt"></i> View Bill${slotResult ? ` (${esc(slotResult)})` : ""}
          </button>`
        );
        if (slotResult) {
          parts.push(
            `<button type="button" class="btn btn-outline btn-sm" data-bill-action="final-bill-png" data-session-id="${sid}">
              <i class="fa-solid fa-download"></i> Bill PNG
            </button>`
          );
        }
      } else if (hasLegacyBill && can.bill_view && role === "agent") {
        parts.push(...legacyBillButtons());
      }
      if (isValidated && !slotResult && slot && can.slot_results) {
        parts.push(
          `<button type="button" class="btn btn-outline btn-sm kl-btn-warn" data-bill-action="set-slot-result" data-slot="${esc(slot)}" data-date="${esc(dateStr || session.session_date || "")}">
            <i class="fa-solid fa-trophy"></i> Enter ${esc(slot)} Result
          </button>`
        );
      }
      if (isValidated && can.validated_excel) {
        parts.push(
          `<button type="button" class="btn btn-outline btn-sm" data-bill-action="validated-excel" data-session-id="${sid}" title="Download Validated .xlsm">
            <i class="fa-solid fa-file-excel"></i> Validated .xlsm
          </button>`
        );
      }
      if (parts.length) parts.push(siAccuracyBadgeHtml(session));
      return parts.length ? `<div class="kl-session-actions">${parts.join("")}</div>` : "";
    }

    // Billing operator view (admin, and managers/agents allowed to upload or validate)
    if (isActive) return "";
    const btns = [];
    const reuploadBtn = () =>
      `<button type="button" class="btn btn-ghost btn-sm" data-bill-action="model-upload" data-session-id="${sid}" data-has-approved="${approvedSi > 0 ? "1" : "0"}" title="Re-upload Kaggle _BILL.xlsm">
        <i class="fa-solid fa-rotate"></i> Re-upload
      </button>`;

    if (!hasModel) {
      const aiStatus = String(session.ai_status || "");
      if (aiStatus === "queued" || aiStatus === "running") {
        btns.push(
          `<span class="badge badge-ai_processing" role="status" aria-atomic="true">AI processing</span>`
        );
      } else if (aiStatus === "failed") {
        const reason = session.ai_error ? ` title="${esc(session.ai_error)}"` : "";
        btns.push(
          `<span class="badge badge-ai_failed" role="alert" aria-atomic="true"${reason}>AI failed</span>`
        );
        if (can.model_upload) {
          btns.push(
            `<button type="button" class="btn btn-outline btn-sm" data-bill-action="ai-retry" data-session-id="${sid}">
              <i class="fa-solid fa-rotate"></i> Retry AI
            </button>`
          );
        }
      }
      if (can.model_upload) btns.push(
        `<button type="button" class="btn btn-outline btn-sm" data-bill-action="model-upload" data-session-id="${sid}" data-has-approved="0">
          <i class="fa-solid fa-file-arrow-up"></i> Upload Model Excel
        </button>`
      );
    } else if (!isValidated) {
      if (can.validate) {
        btns.push(
          `<button type="button" class="btn btn-primary btn-sm" data-bill-action="validate" data-session-id="${sid}">
            <i class="fa-solid fa-list-check"></i> Validate (${approvedSi}/${totalSi})
          </button>`
        );
      }
      if (can.model_upload) btns.push(reuploadBtn());
    } else {
      if (!slotResult && slot && can.slot_results) {
        btns.push(
          `<button type="button" class="btn btn-outline btn-sm kl-btn-warn" data-bill-action="set-slot-result" data-slot="${esc(slot)}" data-date="${esc(dateStr || session.session_date || "")}">
            <i class="fa-solid fa-trophy"></i> Enter ${esc(slot)} Result
          </button>`
        );
      }
      if (can.final_bill) {
        btns.push(
          `<button type="button" class="btn btn-primary btn-sm" data-bill-action="final-bill" data-session-id="${sid}">
            <i class="fa-solid fa-receipt"></i> Final Bill${slotResult ? ` (${esc(slotResult)})` : ""}
          </button>`,
          `<button type="button" class="btn btn-outline btn-sm" data-bill-action="final-bill-png" data-session-id="${sid}" title="Download Final Bill PNG">
            <i class="fa-solid fa-image"></i> PNG
          </button>`
        );
      }
      if (can.validated_excel) {
        btns.push(
          `<button type="button" class="btn btn-outline btn-sm" data-bill-action="validated-excel" data-session-id="${sid}" title="Download Validated .xlsm">
            <i class="fa-solid fa-file-excel"></i> Validated .xlsm
          </button>`
        );
      }
      if (can.validate) {
        btns.push(
          `<button type="button" class="btn btn-ghost btn-sm" data-bill-action="validate" data-session-id="${sid}" title="Review or edit validated SIs">
            <i class="fa-solid fa-check-double"></i> SIs (${approvedSi}/${totalSi})
          </button>`
        );
      }
      if (can.model_upload) btns.push(reuploadBtn());
    }
    if (role === "agent" && hasLegacyBill && can.bill_view && !isValidated) btns.push(...legacyBillButtons());

    if (!btns.length) return "";
    btns.push(siAccuracyBadgeHtml(session));
    return `<div class="kl-session-actions">${btns.join("")}</div>`;
  }

  /** Opens the combined bill of a group's day; offered once at least one session is validated. */
  function renderDailyBillButtonHtml(code, dateStr, sessions, { role = "admin", perms = null, compact = false, counts = null } = {}) {
    if (!code || !effectivePerms(role, perms).final_bill) return "";
    const list = (sessions || []).filter((s) => s && (s.id ?? s.session_id));
    const ready = counts ? Number(counts.ready) || 0 : list.filter((s) => {
      const hasModel = Boolean(s.has_model_excel || s.model_excel_path || s.model_uploaded_at);
      return s.is_validated || s.validated_at || (hasModel && (Number(s.approved_si) || 0) === (Number(s.total_si) || 0));
    }).length;
    if (!ready) return "";
    const count = `${ready} of ${counts ? Number(counts.total) || ready : list.length}`;
    return `<button type="button" class="btn ${compact ? "btn-outline" : "btn-primary"} btn-sm kl-daily-bill-btn${compact ? " is-compact" : ""}" data-bill-action="daily-bill" data-group="${esc(code)}" data-date="${esc(dateStr)}" title="Combined bill for ${esc(code)}: ${count} sessions validated">
      <i class="fa-solid fa-layer-group" aria-hidden="true"></i> Full Day Bill${compact ? "" : ` <span class="kl-daily-bill-count">${count}</span>`}
    </button>`;
  }

  /**
   * Renders the shared Date + Slot Results strip for Admin & Manager.
   */
  function renderSlotResultsBarHtml(dateStr, slots = [], resultsList = [], { canEdit = true } = {}) {
    const resMap = new Map((resultsList || []).map((r) => [String(r.slot || "").toUpperCase(), r.result_4d]));
    const defaultSlots = ["1PM", "3PM", "6PM", "8PM"];
    const mergedSlots = Array.from(
      new Set([...defaultSlots, ...(slots || []).map((s) => String(s || "").toUpperCase())].filter(Boolean))
    );

    const pills = mergedSlots
      .map((slot) => {
        const val = resMap.get(slot);
        if (val) {
          return `<button type="button" class="kl-slot-pill kl-slot-pill-set" ${
            canEdit ? `data-bill-action="set-slot-result" data-slot="${esc(slot)}" data-date="${esc(dateStr)}" data-current="${esc(val)}"` : "disabled"
          }>
            <span class="kl-sp-name">${esc(slot)}</span>
            <strong class="kl-sp-val">${esc(val)}</strong>
            ${canEdit ? `<i class="fa-solid fa-pen kl-sp-ico"></i>` : ""}
          </button>`;
        }
        return `<button type="button" class="kl-slot-pill kl-slot-pill-empty" ${
          canEdit ? `data-bill-action="set-slot-result" data-slot="${esc(slot)}" data-date="${esc(dateStr)}" data-current=""` : "disabled"
        }>
          <span class="kl-sp-name">${esc(slot)}</span>
          <span class="kl-sp-set">${canEdit ? "Set result" : "Pending"}</span>
        </button>`;
      })
      .join("");

    return `
      <div class="kl-slot-results-bar">
        <div class="kl-srb-label">
          <i class="fa-solid fa-trophy"></i>
          <span>Draw Results<span class="kl-srb-date"> (${esc(dateStr)})</span></span>
        </div>
        <div class="kl-srb-pills">${pills}</div>
      </div>
    `;
  }

  function safeBillingFetch(customFetch) {
    return (urlPath, options = {}) => {
      const isFormData = typeof FormData !== "undefined" && options.body instanceof FormData;
      if (isFormData) {
        const cleanHeaders = { ...(options.headers || {}) };
        delete cleanHeaders["Content-Type"];
        delete cleanHeaders["content-type"];
        cleanHeaders["x-auth-token"] = localStorage.getItem("authToken") || "";
        return fetch(urlPath, { ...options, headers: cleanHeaders });
      }
      if (typeof customFetch === "function") return customFetch(urlPath, options);
      const headers = {
        "x-auth-token": localStorage.getItem("authToken") || "",
        ...(options.body ? { "Content-Type": "application/json" } : {}),
        ...(options.headers || {}),
      };
      return fetch(urlPath, { ...options, headers });
    };
  }

  function ensureSlotResultModalDom() {
    let m = document.getElementById("inAppSlotResultModal");
    if (m) return m;
    m = document.createElement("div");
    m.id = "inAppSlotResultModal";
    m.className = "modal-overlay";
    m.innerHTML = `
      <div class="modal-card modal-sm" onclick="event.stopPropagation()">
        <div class="modal-header">
          <h3 id="srModalTitle">Set Draw Result</h3>
          <button type="button" class="btn-icon" id="srModalClose" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>
        </div>
        <form id="srModalForm" class="modal-body">
          <p class="muted small" id="srModalSub" style="margin-bottom:12px"></p>
          <label class="field-label" for="srModalInput">4-Digit Winning Number</label>
          <input type="text" id="srModalInput" class="input" placeholder="e.g. 1997 or 0428" inputmode="numeric" maxlength="12" autocomplete="off" required />
          <p class="muted small" style="margin-top:6px">Applies to all groups in your organization for this date &amp; time slot. Leading zeros (e.g. <code>0428</code>) are preserved.</p>
          <div class="modal-footer" style="padding:14px 0 0; border:0; display:flex; justify-content:space-between; gap:8px">
            <button type="button" class="btn btn-ghost btn-sm" id="srModalClearBtn" style="color:var(--danger); display:none">Clear</button>
            <div style="margin-left:auto; display:flex; gap:8px">
              <button type="button" class="btn btn-outline btn-sm" id="srModalCancelBtn">Cancel</button>
              <button type="submit" class="btn btn-primary btn-sm" id="srModalSaveBtn">Save Result</button>
            </div>
          </div>
        </form>
      </div>
    `;
    m.addEventListener("click", () => m.classList.remove("show"));
    document.body.appendChild(m);
    m.querySelector("#srModalClose").onclick = () => m.classList.remove("show");
    m.querySelector("#srModalCancelBtn").onclick = () => m.classList.remove("show");
    return m;
  }

  function openSlotResultModal({ date, slot, current = "", apiFetch, showToast, onSaved }) {
    const doFetch = safeBillingFetch(apiFetch);
    const m = ensureSlotResultModalDom();
    const cleanDate = String(date || "").slice(0, 10);
    const cleanSlot = String(slot || "").toUpperCase();
    m.querySelector("#srModalTitle").textContent = `${cleanSlot} Draw Result`;
    m.querySelector("#srModalSub").textContent = `Date: ${cleanDate} · Shared across all groups`;
    const input = m.querySelector("#srModalInput");
    input.value = current || "";

    const clearBtn = m.querySelector("#srModalClearBtn");
    const saveBtn = m.querySelector("#srModalSaveBtn");
    let busy = false;
    clearBtn.style.display = current ? "inline-flex" : "none";
    clearBtn.onclick = async () => {
      if (busy) return;
      busy = true;
      clearBtn.disabled = true;
      if (saveBtn) saveBtn.disabled = true;
      try {
        const r = await doFetch(`/api/slot-results?date=${encodeURIComponent(cleanDate)}&slot=${encodeURIComponent(cleanSlot)}`, {
          method: "DELETE",
        });
        if (!r.ok) {
          const d = await r.json().catch(() => ({}));
          throw new Error(d.error || "Failed to clear result");
        }
        m.classList.remove("show");
        if (showToast) showToast(`Cleared ${cleanSlot} result`, "success");
        if (typeof onSaved === "function") onSaved();
      } catch (err) {
        if (showToast) showToast(err.message, "error");
      } finally {
        busy = false;
        clearBtn.disabled = false;
        if (saveBtn) saveBtn.disabled = false;
      }
    };

    m.querySelector("#srModalForm").onsubmit = async (e) => {
      e.preventDefault();
      if (busy) return;
      busy = true;
      clearBtn.disabled = true;
      if (saveBtn) saveBtn.disabled = true;
      const val = input.value.trim();
      try {
        const r = await doFetch("/api/slot-results", {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ date: cleanDate, slot: cleanSlot, result: val }),
        });
        const d = await r.json().catch(() => ({}));
        if (!r.ok) throw new Error(d.error || "Failed to save result");
        m.classList.remove("show");
        if (showToast) showToast(`Saved ${cleanSlot} result: ${d.slotResult.result_4d}`, "success");
        if (typeof onSaved === "function") onSaved(d.slotResult);
      } catch (err) {
        if (showToast) showToast(err.message, "error");
      } finally {
        busy = false;
        clearBtn.disabled = false;
        if (saveBtn) saveBtn.disabled = false;
      }
    };

    m.classList.add("show");
    setTimeout(() => input.focus(), 50);
  }

  function chooseReuploadModeModal(approvedCount = 0) {
    return new Promise((resolve) => {
      let m = document.getElementById("inAppReuploadModeModal");
      if (!m) {
        m = document.createElement("div");
        m.id = "inAppReuploadModeModal";
        m.className = "modal-overlay";
        m.innerHTML = `
          <div class="modal-card modal-sm" onclick="event.stopPropagation()">
            <div class="modal-header">
              <h3>Re-upload Model Excel</h3>
              <button type="button" class="btn-icon" id="reupCloseBtn" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div class="modal-body">
              <p id="reupDesc" style="margin-bottom:14px"></p>
              <div style="display:flex;flex-direction:column;gap:8px">
                <button type="button" class="btn btn-primary" id="reupKeepBtn">
                  <i class="fa-solid fa-shield-halved"></i> Keep Approved SIs (Recommended)
                </button>
                <button type="button" class="btn btn-outline" id="reupResetBtn" style="color:var(--danger);border-color:var(--danger)">
                  <i class="fa-solid fa-rotate-left"></i> Reset All Approvals
                </button>
                <button type="button" class="btn btn-ghost" id="reupCancelBtn">Cancel Upload</button>
              </div>
            </div>
          </div>
        `;
        document.body.appendChild(m);
      }
      const finish = (choice) => {
        m.classList.remove("show");
        resolve(choice);
      };
      m.querySelector("#reupDesc").textContent =
        approvedCount > 0
          ? `This session already has ${approvedCount} approved SI(s). How should existing approvals be handled?`
          : "This session already has approved SIs. How should existing approvals be handled?";
      m.onclick = () => finish(null);
      m.querySelector("#reupCloseBtn").onclick = () => finish(null);
      m.querySelector("#reupCancelBtn").onclick = () => finish(null);
      m.querySelector("#reupKeepBtn").onclick = () => finish("keep_approved");
      m.querySelector("#reupResetBtn").onclick = () => finish("reset");
      m.classList.add("show");
    });
  }

  function triggerModelExcelUpload(sessionId, { hasApproved = false, apiFetch, showToast, onUploaded, autoOpenValidation = true } = {}) {
    let input = document.getElementById("klHiddenModelFileInput");
    if (!input) {
      input = document.createElement("input");
      input.type = "file";
      input.id = "klHiddenModelFileInput";
      input.accept = ".xlsm,.xlsx";
      input.style.display = "none";
      document.body.appendChild(input);
    }
    input.value = "";
    input.onchange = async () => {
      const file = input.files?.[0];
      if (!file) return;

      let chosenMode = null;
      if (hasApproved) {
        chosenMode = await chooseReuploadModeModal();
        if (!chosenMode) return;
      }

      async function doUpload(forceFlag, explicitMode) {
        const doFetch = safeBillingFetch(apiFetch);
        const fd = new FormData();
        fd.append("file", file, file.name);
        const params = new URLSearchParams();
        if (explicitMode) params.set("mode", explicitMode);
        if (forceFlag) params.set("force", "1");
        const qs = params.toString() ? `?${params.toString()}` : "";
        const res = await doFetch(`/api/sessions/${sessionId}/model-excel${qs}`, {
          method: "POST",
          body: fd,
        });
        const data = await res.json().catch(() => ({}));
        if (res.status === 409 && data.code === "OVERWRITE_MODE_REQUIRED" && !explicitMode) {
          const picked = await chooseReuploadModeModal(data.approvedSi);
          if (!picked) return null;
          return doUpload(forceFlag, picked);
        }
        if (res.status === 409 && data.code === "FILENAME_MISMATCH" && !forceFlag) {
          if (window.confirm(`${data.error}\n\nPress OK to upload anyway.`)) {
            return doUpload(true, explicitMode);
          }
          return null;
        }
        if (!res.ok && window.showCreditBlock?.(data.code, data.error)) return null;
        if (!res.ok) throw new Error(data.error || "Model Excel upload failed");
        return data;
      }

      try {
        if (showToast) showToast("Uploading Model Excel...", "info");
        const result = await doUpload(false, chosenMode);
        if (!result) return;
        const spent = Number(result.creditsCharged) || 0;
        if (spent) window.loadParseflowSummary?.().catch(() => {});
        if (showToast) {
          showToast(
            `Uploaded ${result.totalSi} SIs (${result.approvedSi}/${result.totalSi} approved)${spent ? ` · ${spent.toLocaleString("en-IN")} ParseFlow ${spent === 1 ? "credit" : "credits"} used` : ""}`,
            "success"
          );
        }
        if (typeof onUploaded === "function") await onUploaded(result);
        if (autoOpenValidation && result.totalSi > 0 && canBilling("validate")) {
          openValidationWorkspace(sessionId, { apiFetch, showToast, onUpdated: onUploaded });
        }
      } catch (err) {
        if (showToast) showToast(err.message || "Upload failed", "error");
      }
    };
    input.click();
  }

  // --- Full In-App Validation Workspace (frmValidation replica) ---

  let activeWorkspaceCleanup = null;

  function ensureValidationModalDom() {
    let m = document.getElementById("inAppValidationModal");
    if (m) return m;
    m = document.createElement("div");
    m.id = "inAppValidationModal";
    m.className = "modal-overlay kl-val-overlay";
    m.innerHTML = `
      <div class="modal-card kl-val-card" onclick="event.stopPropagation()">
        <div class="kl-val-header">
          <div>
            <h3 id="klValTitle">Validate Session</h3>
            <p class="muted small" id="klValSub"></p>
          </div>
          <div class="kl-val-progress-wrap">
            <span class="kl-val-prog-badge" id="klValProgBadge">0 / 0 Approved</span>
            <div class="kl-val-prog-track"><div class="kl-val-prog-fill" id="klValProgFill"></div></div>
          </div>
          <button type="button" class="btn-icon" id="klValCloseBtn" aria-label="Close"><i class="fa-solid fa-xmark"></i></button>
        </div>

        <div class="kl-val-filters" id="klValFilters"></div>
        <div id="klValCompleteBanner"></div>

        <div class="kl-val-split" id="klValBody">
          <div class="kl-val-left">
            <div class="kl-val-si-meta" id="klValSiMeta"></div>
            <label class="field-label">Original WhatsApp Message</label>
            <pre class="kl-val-msg-box" id="klValMsgBox"></pre>
            <p class="muted small kl-val-shortcut-hint">
              Shortcuts: <kbd>Enter</kbd> Approve &amp; Next · <kbd>E</kbd> Edit · <kbd>←</kbd> / <kbd>→</kbd> Navigate
            </p>
          </div>

          <div class="kl-val-right">
            <div class="kl-val-rows-head">
              <strong id="klValRowsTitle">Parsed Bet Rows</strong>
              <div id="klValRowsToolbar"></div>
            </div>
            <div class="kl-val-rows-scroll" id="klValRowsWrap"></div>
          </div>
        </div>

        <div class="kl-val-footer">
          <button type="button" class="btn btn-outline" id="klValPrevBtn">
            <i class="fa-solid fa-arrow-left"></i> Previous
          </button>
          <div class="kl-val-footer-right">
            <button type="button" class="btn btn-outline" id="klValEditBtn">
              <i class="fa-solid fa-pen-to-square"></i> Edit
            </button>
            <button type="button" class="btn btn-outline" id="klValNextBtn">
              Next <i class="fa-solid fa-arrow-right"></i>
            </button>
            <button type="button" class="btn btn-primary" id="klValApproveBtn">
              <i class="fa-solid fa-check"></i> Approve &amp; Next
            </button>
          </div>
        </div>
      </div>
    `;
    document.body.appendChild(m);
    return m;
  }

  async function openValidationWorkspace(sessionId, { apiFetch, showToast, onUpdated, getToken } = {}) {
    const doFetch = safeBillingFetch(apiFetch);
    try {
      const res = await doFetch(`/api/sessions/${sessionId}/validation`);
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || "Could not load validation workspace");

      const modal = ensureValidationModalDom();
      if (activeWorkspaceCleanup) activeWorkspaceCleanup();

      const state = {
        session: payload.session,
        slotResult: payload.slotResult || "",
        items: payload.items || [],
        filter: "all",
        currentSiNo: payload.resumeSiNo || 1,
        editing: false,
        draftRows: [],
        saving: false,
        priceBands: payload.priceBands || null,
        ratesOutdated: Boolean(payload.ratesOutdated),
      };

      const outOfRangeItems = () =>
        state.items.filter((it) => activeRowsForItem(it).some((r) => priceOutOfRange(r, state.priceBands)));

      function getFiltered() {
        return state.filter === "range" ? outOfRangeItems() : filterValidationItems(state.items, state.filter);
      }

      function getCurrentItem() {
        const list = getFiltered();
        if (!list.length) return null;
        return list.find((it) => it.si_no === state.currentSiNo) || list[0];
      }

      function activeRowsForItem(item) {
        if (!item) return [];
        const src = item.is_approved && Array.isArray(item.approved_rows) ? item.approved_rows : item.raw_rows || [];
        return src.map((r) => ({
          board: String(r.board ?? ""),
          no: String(r.no ?? ""),
          price: r.price ?? 0,
          set: r.set ?? 1,
        }));
      }

      function syncDraftFromDom() {
        if (!state.editing) return;
        const trs = modal.querySelectorAll("#klValRowsWrap tbody tr[data-row-idx]");
        state.draftRows = Array.from(trs).map((tr) => ({
          board: tr.querySelector(".kl-inp-board")?.value || "A",
          no: tr.querySelector(".kl-inp-no")?.value ?? "",
          price: tr.querySelector(".kl-inp-price")?.value ?? "",
          set: tr.querySelector(".kl-inp-set")?.value ?? "",
        }));
      }

      function render() {
        const sess = state.session;
        const counts = computeValidationFilterCounts(state.items);
        const pct = sess.total_si > 0 ? Math.round((sess.approved_si / sess.total_si) * 100) : 100;

        modal.querySelector("#klValTitle").textContent = `Validate · ${sess.group_code} · ${sess.slot}`;
        modal.querySelector("#klValSub").textContent = `${sess.session_date} · Draw Result: ${state.slotResult || "Pending"}`;
        modal.querySelector("#klValProgBadge").textContent = `${sess.approved_si} / ${sess.total_si} Approved (${pct}%)`;
        modal.querySelector("#klValProgFill").style.width = `${pct}%`;

        // Filter bar
        const filterDefs = [
          { key: "all", label: `All (${counts.all})` },
          { key: "unapproved", label: `Unapproved (${counts.unapproved})` },
          { key: "na", label: `Needs Fix / Na (${counts.na})` },
          { key: "edited", label: `Edited (${counts.edited})` },
        ];
        const outCount = outOfRangeItems().length;
        if (outCount || state.filter === "range") filterDefs.push({ key: "range", label: `Price out of range (${outCount})` });
        const filtersEl = modal.querySelector("#klValFilters");
        filtersEl.innerHTML = filterDefs
          .map(
            (f) =>
              `<button type="button" class="kl-filter-chip ${state.filter === f.key ? "active" : ""}" data-f="${f.key}">${esc(f.label)}</button>`
          )
          .join("");
        filtersEl.querySelectorAll("button[data-f]").forEach((btn) => {
          btn.onclick = () => {
            if (state.editing && !window.confirm("Discard unsaved row edits?")) return;
            state.editing = false;
            state.filter = btn.dataset.f;
            const list = getFiltered();
            if (list.length && !list.some((x) => x.si_no === state.currentSiNo)) {
              state.currentSiNo = list[0].si_no;
            }
            render();
          };
        });

        // Completion banner when 100% approved
        const bannerEl = modal.querySelector("#klValCompleteBanner");
        if (sess.total_si > 0 && sess.approved_si === sess.total_si) {
          bannerEl.innerHTML = `
            <div class="kl-val-done-banner">
              <div>
                <i class="fa-solid fa-circle-check"></i>
                <strong>All ${sess.total_si} SIs validated!</strong>
                <span>${state.slotResult ? `Result: ${esc(state.slotResult)}` : "Enter draw result to calculate prizes."}</span>
                ${siAccuracyBadgeHtml(sess)}
              </div>
              <div class="kl-val-done-actions">
                ${
                  !state.slotResult && canBilling("slot_results")
                    ? `<button type="button" class="btn btn-outline btn-sm" id="klBannerSetResBtn"><i class="fa-solid fa-trophy"></i> Set ${esc(sess.slot)} Result</button>`
                    : ""
                }
                ${
                  canBilling("validated_excel")
                    ? `<button type="button" class="btn btn-outline btn-sm" id="klBannerDlXlsmBtn"><i class="fa-solid fa-file-excel"></i> Validated .xlsm</button>`
                    : ""
                }
                ${
                  canBilling("final_bill")
                    ? `<button type="button" class="btn btn-primary btn-sm" id="klBannerViewBillBtn"><i class="fa-solid fa-receipt"></i> View Final Bill</button>`
                    : ""
                }
              </div>
            </div>
            ${state.ratesOutdated ? `<div class="kl-rate-warning"><i class="fa-solid fa-lock"></i> This bill uses the older rates it was generated with. Approving any SI again will recalculate it with the current rates.</div>` : ""}
          `;
          const setResBtn = bannerEl.querySelector("#klBannerSetResBtn");
          if (setResBtn) {
            setResBtn.onclick = () =>
              openSlotResultModal({
                date: sess.session_date,
                slot: sess.slot,
                current: state.slotResult,
                apiFetch,
                showToast,
                onSaved: (sr) => {
                  state.slotResult = sr?.result_4d || "";
                  render();
                  if (typeof onUpdated === "function") onUpdated();
                },
              });
          }
          const dlXlsmBtn = bannerEl.querySelector("#klBannerDlXlsmBtn");
          if (dlXlsmBtn) dlXlsmBtn.onclick = () => downloadValidatedExcel(sess.id, { apiFetch, showToast, getToken });
          const viewBillBtn = bannerEl.querySelector("#klBannerViewBillBtn");
          if (viewBillBtn) {
            viewBillBtn.onclick = () => {
              if (window.openFinalBillModal) {
                window.openFinalBillModal(sess.id, { apiFetch, showToast });
              }
            };
          }
        } else {
          bannerEl.innerHTML = "";
        }

        const list = getFiltered();
        const item = getCurrentItem();
        if (!item) {
          modal.querySelector("#klValSiMeta").innerHTML = `<span class="muted">No SIs match this filter.</span>`;
          modal.querySelector("#klValMsgBox").textContent = "";
          modal.querySelector("#klValRowsTitle").textContent = "Parsed Bet Rows (0)";
          modal.querySelector("#klValRowsToolbar").innerHTML = "";
          modal.querySelector("#klValRowsWrap").innerHTML = `<p class="empty">No items in "${esc(state.filter)}" filter.</p>`;
          modal.querySelector("#klValPrevBtn").disabled = true;
          modal.querySelector("#klValNextBtn").disabled = true;
          modal.querySelector("#klValEditBtn").disabled = true;
          modal.querySelector("#klValApproveBtn").disabled = true;
          return;
        }

        state.currentSiNo = item.si_no;
        const idxInList = list.findIndex((x) => x.si_no === item.si_no);
        const rows = state.editing ? state.draftRows : activeRowsForItem(item);

        // Status badges
        const badges = [];
        if (item.is_approved) badges.push(`<span class="badge badge-success"><i class="fa-solid fa-check"></i> Approved</span>`);
        else badges.push(`<span class="badge badge-warn">Pending</span>`);
        if (item.was_edited) badges.push(`<span class="badge badge-info">Edited</span>`);
        if (itemNeedsNaAttention(item)) badges.push(`<span class="badge badge-danger">Contains Na</span>`);
        if (state.editing) badges.push(`<span class="badge badge-primary">Editing Unlocked</span>`);

        modal.querySelector("#klValSiMeta").innerHTML = `
          <div><strong>SI #${item.si_no}</strong> <span class="muted small">(${idxInList + 1} of ${list.length})</span></div>
          <div class="kl-val-badges">${badges.join(" ")}</div>
        `;
        modal.querySelector("#klValMsgBox").textContent = item.input_text || "(empty message)";
        modal.querySelector("#klValRowsTitle").textContent = `Parsed Bet Rows (${rows.length})`;

        const toolbar = modal.querySelector("#klValRowsToolbar");
        if (state.editing) {
          toolbar.innerHTML = `
            <button type="button" class="btn btn-outline btn-sm" id="klAddRowBtn"><i class="fa-solid fa-plus"></i> Add Row</button>
            <button type="button" class="btn btn-ghost btn-sm" id="klCancelEditBtn">Cancel Edit</button>
          `;
          toolbar.querySelector("#klAddRowBtn").onclick = () => {
            syncDraftFromDom();
            const last = state.draftRows[state.draftRows.length - 1];
            state.draftRows.push({
              board: last && VALID_BOARDS.includes(last.board) ? last.board : "ABC",
              no: "",
              price: last ? last.price : 12,
              set: last ? last.set : 1,
            });
            render();
          };
          toolbar.querySelector("#klCancelEditBtn").onclick = () => {
            state.editing = false;
            state.draftRows = [];
            render();
          };
        } else {
          toolbar.innerHTML = `<span class="muted small"><i class="fa-solid fa-lock"></i> Locked — click Edit to modify</span>`;
        }

        const rowsWrap = modal.querySelector("#klValRowsWrap");
        if (rows.length === 0) {
          rowsWrap.innerHTML = `
            <div class="kl-empty-rows-box">
              <i class="fa-regular fa-comment-dots"></i>
              <p>0 bet rows — approving will record <code>[]</code> (non-bet / chat message).</p>
            </div>
          `;
        } else {
          const trs = rows
            .map((r, rIdx) => {
              const curBoard = String(r.board || "");
              const boardIsNa = !VALID_BOARDS.includes(curBoard);
              const needsFix = rowNeedsFix(r);
              const expLen = expectedDigitsForBoard(curBoard);
              if (!state.editing) {
                return `<tr class="${needsFix ? "kl-row-na" : ""}">
                  <td class="kl-col-idx">${rIdx + 1}</td>
                  <td><strong>${esc(curBoard)}</strong></td>
                  <td><code class="kl-code-no">${esc(r.no)}</code></td>
                  <td>${esc(r.price)}</td>
                  <td>${esc(r.set)}</td>
                  <td></td>
                </tr>`;
              }
              const opts = [
                ...(boardIsNa ? [`<option value="${esc(curBoard)}" selected>${esc(curBoard || "Na")} (Fix)</option>`] : []),
                ...VALID_BOARDS.map(
                  (b) => `<option value="${b}" ${b === curBoard ? "selected" : ""}>${b}</option>`
                ),
              ].join("");
              return `<tr data-row-idx="${rIdx}" class="${needsFix ? "kl-row-na" : ""}">
                <td class="kl-col-idx">${rIdx + 1}</td>
                <td><select class="input input-sm kl-inp-board">${opts}</select></td>
                <td><input type="text" class="input input-sm kl-inp-no" value="${esc(r.no)}" inputmode="numeric" maxlength="${expLen}" placeholder="${"0".repeat(expLen)}" /></td>
                <td><input type="number" step="any" min="0" class="input input-sm kl-inp-price" value="${esc(r.price)}" /></td>
                <td><input type="number" step="any" min="0" class="input input-sm kl-inp-set" value="${esc(r.set)}" /></td>
                <td><button type="button" class="btn-icon kl-del-row-btn" data-del-idx="${rIdx}" title="Delete row"><i class="fa-solid fa-trash"></i></button></td>
              </tr>`;
            })
            .join("");

          rowsWrap.innerHTML = `
            <table class="kl-val-table">
              <thead>
                <tr>
                  <th>#</th>
                  <th>Board</th>
                  <th>No</th>
                  <th>Price</th>
                  <th>Set</th>
                  <th></th>
                </tr>
              </thead>
              <tbody>${trs}</tbody>
            </table>
            <div id="klPriceWarn">${priceWarningHtml(rows, state.priceBands)}</div>
          `;

          rowsWrap.oninput = rowsWrap.onchange = state.editing
            ? () => {
                syncDraftFromDom();
                rowsWrap.querySelector("#klPriceWarn").innerHTML = priceWarningHtml(state.draftRows, state.priceBands);
              }
            : null;

          if (state.editing) {
            rowsWrap.querySelectorAll(".kl-inp-board").forEach((sel) => {
              sel.onchange = () => {
                const tr = sel.closest("tr");
                const noInp = tr?.querySelector(".kl-inp-no");
                if (noInp && VALID_BOARDS.includes(sel.value)) {
                  const len = expectedDigitsForBoard(sel.value);
                  noInp.maxLength = len;
                  noInp.placeholder = "0".repeat(len);
                }
                tr?.classList.toggle("kl-row-na", !VALID_BOARDS.includes(sel.value));
              };
            });
            rowsWrap.querySelectorAll(".kl-del-row-btn").forEach((btn) => {
              btn.onclick = () => {
                syncDraftFromDom();
                const delIdx = Number(btn.dataset.delIdx);
                state.draftRows.splice(delIdx, 1);
                render();
              };
            });
          }
        }

        // Footer buttons
        const prevBtn = modal.querySelector("#klValPrevBtn");
        const nextBtn = modal.querySelector("#klValNextBtn");
        const editBtn = modal.querySelector("#klValEditBtn");
        const approveBtn = modal.querySelector("#klValApproveBtn");

        prevBtn.disabled = state.saving || idxInList <= 0;
        nextBtn.disabled = state.saving || idxInList >= list.length - 1 || !canAdvanceNextSi(item, state.editing);
        editBtn.disabled = state.saving || state.editing;
        approveBtn.disabled = state.saving;
        approveBtn.innerHTML = state.saving
          ? `<i class="fa-solid fa-spinner fa-spin"></i> Saving...`
          : `<i class="fa-solid fa-check"></i> ${idxInList < list.length - 1 ? "Approve & Next" : "Approve"}`;

        prevBtn.onclick = () => {
          if (idxInList <= 0) return;
          if (state.editing && !window.confirm("Discard unsaved row edits?")) return;
          state.editing = false;
          state.currentSiNo = list[idxInList - 1].si_no;
          render();
        };

        nextBtn.onclick = () => {
          if (!canAdvanceNextSi(item, state.editing) || idxInList >= list.length - 1) return;
          state.currentSiNo = list[idxInList + 1].si_no;
          render();
        };

        editBtn.onclick = () => {
          if (state.editing) return;
          state.editing = true;
          state.draftRows = activeRowsForItem(item);
          render();
        };

        approveBtn.onclick = () => handleApprove(item, list, idxInList);
      }

      async function handleApprove(item, listBefore, idxBefore) {
        if (state.saving || !item) return;
        if (state.editing) syncDraftFromDom();
        const candidateRows = state.editing ? state.draftRows : activeRowsForItem(item);

        const hasNaRow = candidateRows.some(
          (r) =>
            String(r.board || "").trim().toLowerCase() === "na" ||
            String(r.no || "").trim().toLowerCase() === "na"
        );
        let confirmNa = false;
        if (hasNaRow) {
          confirmNa = window.confirm(
            "One or more rows still contain 'Na' (ignored in KL calculation).\n\nClick OK to approve as-is, or Cancel to Edit / Delete the row."
          );
          if (!confirmNa) return;
        }

        const askReprice = () => window.confirm("Approving will recalculate this bill with the current rates and prizes. Continue?");
        let confirmReprice = false;
        if (state.ratesOutdated) {
          if (!askReprice()) return;
          confirmReprice = true;
        }

        const nextSiCandidate = idxBefore < listBefore.length - 1 ? listBefore[idxBefore + 1].si_no : null;

        state.saving = true;
        render();
        try {
          const send = () => doFetch(`/api/sessions/${state.session.id}/validation/${item.si_no}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              rows: candidateRows,
              wasEdited: state.editing,
              confirmNa,
              confirmReprice,
            }),
          });
          let r = await send();
          let data = await r.json().catch(() => ({}));
          if (r.status === 409 && data.code === "REPRICE_CONFIRM_REQUIRED") {
            state.ratesOutdated = true;
            if (!askReprice()) {
              state.saving = false;
              render();
              return;
            }
            confirmReprice = true;
            r = await send();
            data = await r.json().catch(() => ({}));
          }
          if (!r.ok) throw new Error(data.error || "Approval failed");

          const targetIdx = state.items.findIndex((x) => x.si_no === item.si_no);
          if (targetIdx >= 0) state.items[targetIdx] = data.item;
          state.session = {
            ...state.session,
            total_si: data.session.total_si,
            approved_si: data.session.approved_si,
            edited_si: data.session.edited_si,
            is_validated: Boolean(data.session.validated_at) || data.session.approved_si === data.session.total_si,
          };
          state.editing = false;
          state.draftRows = [];
          state.saving = false;
          state.ratesOutdated = false;

          if (nextSiCandidate !== null) {
            state.currentSiNo = nextSiCandidate;
          } else {
            const nextList = getFiltered();
            if (nextList.length) state.currentSiNo = nextList[0].si_no;
          }
          render();
          if (typeof onUpdated === "function") onUpdated();
        } catch (err) {
          state.saving = false;
          render();
          if (showToast) showToast(err.message || "Validation error", "error");
        }
      }

      function onKeyDown(e) {
        if (!modal.classList.contains("show")) return;
        // Ignore shortcuts when a child modal (Final Bill, Slot Result, Re-upload) is open on top
        if (
          document.getElementById("inAppFinalBillModal")?.classList.contains("show") ||
          document.getElementById("inAppSlotResultModal")?.classList.contains("show") ||
          document.getElementById("inAppReuploadModeModal")?.classList.contains("show") ||
          document.getElementById("creditAlertModal")?.classList.contains("show")
        ) {
          return;
        }
        const tag = (e.target?.tagName || "").toUpperCase();
        const inField = tag === "INPUT" || tag === "SELECT" || tag === "TEXTAREA";
        if (e.key === "Escape") {
          if (state.editing) {
            if (!window.confirm("Discard unsaved row edits?")) return;
            state.editing = false;
            state.draftRows = [];
            render();
          } else {
            closeModal();
          }
          return;
        }
        if (inField) return;
        if (e.repeat) return;
        if (e.key === "Enter") {
          e.preventDefault();
          modal.querySelector("#klValApproveBtn")?.click();
        } else if (e.key === "e" || e.key === "E") {
          e.preventDefault();
          modal.querySelector("#klValEditBtn")?.click();
        } else if (e.key === "ArrowLeft") {
          e.preventDefault();
          modal.querySelector("#klValPrevBtn")?.click();
        } else if (e.key === "ArrowRight") {
          e.preventDefault();
          modal.querySelector("#klValNextBtn")?.click();
        }
      }

      function closeModal() {
        if (state.editing && !window.confirm("Close validation workspace and discard unsaved edits?")) return;
        modal.classList.remove("show");
        if (activeWorkspaceCleanup) activeWorkspaceCleanup();
      }

      document.addEventListener("keydown", onKeyDown);
      modal.querySelector("#klValCloseBtn").onclick = closeModal;
      activeWorkspaceCleanup = () => {
        document.removeEventListener("keydown", onKeyDown);
        activeWorkspaceCleanup = null;
      };

      render();
      modal.classList.add("show");
    } catch (err) {
      if (showToast) showToast(err.message || "Could not open validation", "error");
    }
  }

  async function downloadValidatedExcel(sessionId, { apiFetch, showToast } = {}) {
    const doFetch = safeBillingFetch(apiFetch);
    try {
      const res = await doFetch(`/api/sessions/${sessionId}/validated-excel`);
      if (!res.ok) {
        const d = await res.json().catch(() => ({}));
        throw new Error(d.error || "Could not download Validated Excel");
      }
      const disp = res.headers.get("content-disposition") || "";
      const m = disp.match(/filename="?([^";]+)"?/i);
      const filename = m ? m[1] : `session_${sessionId}_VALIDATED.xlsm`;
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = filename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 3000);
    } catch (err) {
      if (showToast) showToast(err.message || "Download failed", "error");
    }
  }

  /**
   * Attaches one document-level click listener for all `[data-bill-action]` buttons.
   */
  function bindBillingActionDelegation({
    apiFetch,
    showToast,
    onRefresh,
    getToken,
    onLegacyBillView,
    onLegacyBillDownload,
  } = {}) {
    if (typeof document === "undefined" || document.__klBillingDelegationBound) return;
    document.__klBillingDelegationBound = true;

    document.addEventListener("click", (e) => {
      const btn = e.target.closest?.("[data-bill-action]");
      if (!btn) return;
      const action = btn.dataset.billAction;
      const sid = Number(btn.dataset.sessionId);

      if (action === "model-upload" && sid) {
        triggerModelExcelUpload(sid, {
          hasApproved: btn.dataset.hasApproved === "1",
          apiFetch,
          showToast,
          onUploaded: onRefresh,
        });
      } else if (action === "ai-retry" && sid) {
        const doFetch = safeBillingFetch(apiFetch);
        doFetch(`/api/sessions/${sid}/ai-process`, { method: "POST" })
          .then(async (res) => {
            const body = await res.json().catch(() => ({}));
            if (!res.ok) throw new Error(body.error || "Retry failed");
            if (typeof showToast === "function") showToast("AI processing restarted");
            if (typeof onRefresh === "function") onRefresh();
          })
          .catch((err) => {
            if (typeof showToast === "function") showToast(err.message || "Retry failed");
          });
      } else if (action === "validate" && sid) {
        openValidationWorkspace(sid, { apiFetch, showToast, onUpdated: onRefresh, getToken });
      } else if (action === "validated-excel" && sid) {
        downloadValidatedExcel(sid, { apiFetch, showToast, getToken });
      } else if (action === "final-bill" && sid && window.openFinalBillModal) {
        window.openFinalBillModal(sid, {
          apiFetch,
          showToast,
          onFallbackImage: onLegacyBillView,
        });
      } else if (action === "daily-bill" && window.openDailyBillModal) {
        if (btn.getAttribute("aria-busy") === "true") return;
        btn.setAttribute("aria-busy", "true");
        window.openDailyBillModal(btn.dataset.group, btn.dataset.date, { apiFetch, showToast })
          .finally(() => btn.removeAttribute("aria-busy"));
      } else if (action === "final-bill-png" && sid && window.quickDownloadFinalBillPng) {
        window.quickDownloadFinalBillPng(sid, { apiFetch, showToast });
      } else if (action === "set-slot-result") {
        openSlotResultModal({
          date: btn.dataset.date,
          slot: btn.dataset.slot,
          current: btn.dataset.current || "",
          apiFetch,
          showToast,
          onSaved: onRefresh,
        });
      } else if (action === "legacy-bill-view" && sid && typeof onLegacyBillView === "function") {
        onLegacyBillView(sid);
      } else if (action === "legacy-bill-download" && sid && typeof onLegacyBillDownload === "function") {
        onLegacyBillDownload(sid);
      }
    });
  }

  const exported = {
    VALID_BOARDS,
    priceOutOfRange,
    todayIndiaIso,
    expectedDigitsForBoard,
    computeValidationFilterCounts,
    filterValidationItems,
    canAdvanceNextSi,
    renderSessionBillingActionsHtml,
    renderDailyBillButtonHtml,
    renderSlotResultsBarHtml,
    setBillingPermissions,
    siAccuracyText,
    openSlotResultModal,
    chooseReuploadModeModal,
    triggerModelExcelUpload,
    openValidationWorkspace,
    downloadValidatedExcel,
    bindBillingActionDelegation,
  };

  if (typeof module !== "undefined" && module.exports) {
    module.exports = exported;
  }
  if (typeof window !== "undefined") {
    Object.assign(window, exported);
  }
})();
