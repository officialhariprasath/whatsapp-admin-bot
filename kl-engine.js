const path = require("node:path");
const JSZip = require("jszip");
const XLSX = require("xlsx");
const { XMLParser, XMLBuilder } = require("fast-xml-parser");

const VALID_BOARDS = [
  "A",
  "B",
  "C",
  "AB",
  "BC",
  "AC",
  "ABC",
  "DABC",
  "1DALL",
  "2DALL",
  "3DBox",
  "4DBox",
];

const TICKET_KEYS = [
  "1D",
  "2D",
  "3D_10",
  "3D_25",
  "3D_30",
  "3D_60",
  "3D_Box10",
  "3D_Box25",
  "3D_Box30",
  "3D_Box60",
  "4D_20",
  "4D_60",
  "4D_100",
  "4D_Box20",
  "4D_Box60",
  "4D_Box100",
];

const DEFAULT_RATE_CONFIG = {
  rates: {
    "1D": 10.4,
    "2D": 10.4,
    "3D_10": 8.5,
    "3D_25": 20,
    "3D_30": 25,
    "3D_60": 50,
    "3D_Box10": 8.5,
    "3D_Box25": 20,
    "3D_Box30": 25,
    "3D_Box60": 50,
    "4D_20": 13,
    "4D_60": 45,
    "4D_100": 86,
    "4D_Box20": 13,
    "4D_Box60": 45,
    "4D_Box100": 86,
  },
  prizes: {
    "1D": { minPrice: 10.4, maxPrice: 13, win: 100 },
    "2D": { minPrice: 10.4, maxPrice: 13, win: 1000 },
    "3D_10": { minPrice: 8.5, maxPrice: 12, fullWin: 5000, bcWin: 100, cWin: 0 },
    "3D_25": { minPrice: 20, maxPrice: 25, fullWin: 10000, bcWin: 1000, cWin: 0 },
    "3D_30": { minPrice: 26, maxPrice: 40, fullWin: 15000, bcWin: 500, cWin: 50 },
    "3D_60": { minPrice: 51, maxPrice: 80, fullWin: 30000, bcWin: 1000, cWin: 100 },
    "4D_20": { minPrice: 13, maxPrice: 30, fullWin: 100000, abcWin: 0, bcWin: 0, cWin: 0 },
    "4D_60": { minPrice: 45, maxPrice: 60, fullWin: 250000, abcWin: 5000, bcWin: 500, cWin: 50 },
    "4D_100": { minPrice: 85, maxPrice: 120, fullWin: 500000, abcWin: 10000, bcWin: 1000, cWin: 100 },
  },
};

const xmlParser = new XMLParser({ ignoreAttributes: false, attributeNamePrefix: "@_" });
const xmlBuilder = new XMLBuilder({ ignoreAttributes: false, attributeNamePrefix: "@_" });

const EXPECTED_DIGITS_MAP = {
  A: 1,
  B: 1,
  C: 1,
  "1DALL": 1,
  AB: 2,
  BC: 2,
  AC: 2,
  "2DALL": 2,
  ABC: 3,
  "3DBox": 3,
  DABC: 4,
  "4DBox": 4,
};

function round6(num) {
  const n = Number(num);
  if (!Number.isFinite(n) || n === 0) return 0;
  if (Math.abs(n) > 9e9) return Number(n.toFixed(6));
  const r = Math.round(n * 1e6) / 1e6;
  return r === 0 ? 0 : r;
}

/**
 * Exact VBA Val() equivalent for Excel numeric/string/Na cells, hardened against
 * non-primitives, -0, NaN, and 309+ digit IEEE-754 Infinity overflow.
 */
function vbaVal(v) {
  if (v === null || v === undefined) return 0;
  if (typeof v === "number") {
    if (!Number.isFinite(v) || v === 0) return 0;
    return v;
  }
  if (typeof v !== "string") return 0;
  const s = v.replace(/\s+/g, "");
  if (!s) return 0;
  const m = s.match(/^[+-]?(?:\d+\.?\d*|\.\d+)/);
  if (!m) return 0;
  const n = Number(m[0]);
  if (!Number.isFinite(n) || n === 0) return 0;
  return n;
}

function stripXmlControlChars(str) {
  return String(str ?? "").replace(
    /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\x00-\x08\x0B\x0C\x0E-\x1F\uFFFE\uFFFF]/g,
    ""
  );
}

function cleanExcelText(v) {
  if (v === null || v === undefined) return "";
  return stripXmlControlChars(String(v))
    .replace(/_x000D_/gi, "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n");
}

/**
 * Extracts the last 4 digits of a result string ("0428", "WL 0428" -> "0428").
 * Returns null if the last 4 characters after trimming are not 4 ASCII digits.
 */
function extractResult4D(resultRaw) {
  const s = String(resultRaw ?? "").trim();
  if (s.length < 4) return null;
  const tail = s.slice(-4);
  return /^\d{4}$/.test(tail) ? tail : null;
}

/**
 * Parses `<sessionId>_<groupCode>_<YYYY-MM-DD>_<SLOT>[_BILL].xls[x|m]`
 */
function parseFilenameMeta(filename) {
  const parts = String(filename || "").trim().split(/[\\/]/);
  const base = parts[parts.length - 1] || "";
  const m = base.match(/^(\d+)_(.+)_(\d{4}-\d{2}-\d{2})_([A-Za-z0-9]+?)(?:_(BILL))?\.(?:xlsm|xlsx)$/i);
  if (!m) return null;
  return {
    sessionId: Number(m[1]),
    groupCode: m[2],
    date: m[3],
    slot: m[4].toUpperCase(),
    isBill: Boolean(m[5]),
  };
}

/**
 * Exact replica of VBA EscapeJSON + SaveEditedRow serialization:
 * `[{"board":"...","no":"...","price":12,"set":2}]`
 */
function escapeVbaJson(str) {
  return String(str ?? "")
    .replace(/\\/g, "\\\\")
    .replace(/"/g, '\\"')
    .replace(/\r\n/g, "\\n")
    .replace(/\r/g, "\\n")
    .replace(/\n/g, "\\n");
}

function buildEditedJsonString(rows) {
  const arr = Array.isArray(rows) ? rows : [];
  if (arr.length === 0) return "[]";
  const parts = arr.map((r) => {
    const board = escapeVbaJson(String(r.board ?? "").trim());
    const no = escapeVbaJson(String(r.no ?? "").trim());
    const price = vbaVal(r.price);
    const set = vbaVal(r.set);
    return `{"board":"${board}","no":"${no}","price":${price},"set":${set}}`;
  });
  return `[${parts.join(",")}]`;
}

function normalizeBetRow(r) {
  const board = String(r?.board ?? "").trim();
  const no = String(r?.no ?? "").trim();
  const priceRaw = r?.price;
  const setRaw = r?.set;
  const price = vbaVal(priceRaw);
  const set = vbaVal(setRaw);
  const isNa =
    board.toLowerCase() === "na" ||
    no.toLowerCase() === "na" ||
    String(priceRaw ?? "").trim().toLowerCase() === "na" ||
    String(setRaw ?? "").trim().toLowerCase() === "na" ||
    !VALID_BOARDS.includes(board) ||
    !/^\d+$/.test(no) ||
    no.length !== EXPECTED_DIGITS_MAP[board] ||
    price <= 0 ||
    set <= 0;
  return {
    board,
    no,
    price,
    set,
    _isNa: isNa,
  };
}

function parseJsonRowsSafe(str) {
  const s = String(str ?? "").trim();
  if (!s) return null;
  try {
    const arr = JSON.parse(s);
    if (!Array.isArray(arr)) return null;
    return arr.map((r) => ({
      board: String(r?.board ?? "").trim(),
      no: String(r?.no ?? "").trim(),
      price: vbaVal(r?.price),
      set: vbaVal(r?.set),
    }));
  } catch {
    return null;
  }
}

function cellText(ws, r0, c0) {
  const cell = ws[XLSX.utils.encode_cell({ r: r0, c: c0 })];
  if (!cell || cell.v === undefined || cell.v === null) return "";
  if (cell.t === "n" && typeof cell.w === "string" && /^0\d+$/.test(cell.w.trim())) {
    return cleanExcelText(cell.w.trim());
  }
  return cleanExcelText(cell.v);
}

function cellRaw(ws, r0, c0) {
  const cell = ws[XLSX.utils.encode_cell({ r: r0, c: c0 })];
  if (!cell || cell.v === undefined || cell.v === null) return null;
  return cell.v;
}

/**
 * Parses a Kaggle `*_BILL.xlsm` (or partially validated `.xlsm`) buffer.
 * Handles vertical merges on A/B/C, mixed string/number cells, leading zeros, Tamil text,
 * `Na` markers, and existing `Validation_Log` + `Edited_Output` rows.
 */
function parseModelWorkbook(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 4 || buffer[0] !== 0x50 || buffer[1] !== 0x4b) {
    throw new Error("Invalid Excel file: expected a valid .xlsm / .xlsx workbook");
  }
  let wb;
  try {
    wb = XLSX.read(buffer, { type: "buffer" });
  } catch (err) {
    throw new Error(`Invalid Excel file: ${err.message}`);
  }
  const ws = wb.Sheets?.Raw_Output;
  if (!ws) {
    throw new Error("Missing required 'Raw_Output' sheet in uploaded Excel file");
  }

  const range = ws["!ref"] ? XLSX.utils.decode_range(ws["!ref"]) : { s: { r: 0, c: 0 }, e: { r: 0, c: 6 } };
  // Build merge lookup for column A (c=0): any row inside a vertical merge on col A belongs to merge start row
  const colAMergeStart = new Map();
  for (const m of ws["!merges"] || []) {
    if (m.s.c <= 0 && m.e.c >= 0 && m.s.r >= 1) {
      for (let r = m.s.r + 1; r <= m.e.r; r++) {
        colAMergeStart.set(r, m.s.r);
      }
    }
  }

  const siBlocks = [];
  const seenSiNos = new Set();
  let currentBlock = null;

  for (let r = 1; r <= range.e.r; r++) {
    const aVal = cellRaw(ws, r, 0);
    const bText = cellText(ws, r, 1);
    const cRaw = cellRaw(ws, r, 2);
    const dText = cellText(ws, r, 3).trim();
    const eText = cellText(ws, r, 4).trim();
    const fRaw = cellRaw(ws, r, 5);
    const gRaw = cellRaw(ws, r, 6);

    const isMergedContinuation = colAMergeStart.has(r);
    const hasA = aVal !== null && String(aVal).trim() !== "" && !isMergedContinuation;
    const hasBetCols =
      dText !== "" ||
      eText !== "" ||
      (fRaw !== null && String(fRaw).trim() !== "") ||
      (gRaw !== null && String(gRaw).trim() !== "");

    if (!hasA && !hasBetCols && bText.trim() === "") {
      continue; // Blank / styled trailing row
    }

    if (hasA) {
      const siNum = vbaVal(typeof aVal === "number" ? aVal : String(aVal));
      const siNo = Math.trunc(siNum);
      if (siNo <= 0) {
        currentBlock = null;
        continue;
      }
      if (siNo > 2147483647) {
        throw new Error(`Invalid SI.No ${siNo}: exceeds maximum allowed value`);
      }
      if (seenSiNos.has(siNo)) {
        throw new Error(`Duplicate SI.No ${siNo} found in Raw_Output`);
      }
      if (siBlocks.length >= 10000) {
        throw new Error("Workbook exceeds maximum of 10,000 SI blocks per session");
      }
      seenSiNos.add(siNo);
      currentBlock = {
        si_no: siNo,
        input_text: bText,
        confidence: cRaw !== null && String(cRaw).trim() !== "" ? String(cRaw).trim() : null,
        raw_rows: [],
        has_na: false,
      };
      siBlocks.push(currentBlock);
    }

    if (currentBlock && hasBetCols) {
      const norm = normalizeBetRow({ board: dText, no: eText, price: fRaw, set: gRaw });
      if (norm._isNa) currentBlock.has_na = true;
      currentBlock.raw_rows.push({
        board: norm.board,
        no: norm.no,
        price: norm.price,
        set: norm.set,
      });
    }
  }

  // Parse existing Validation_Log & Edited_Output if present (resume support)
  const resumeLogMap = new Map();
  const wsVlog = wb.Sheets?.Validation_Log;
  if (wsVlog && wsVlog["!ref"]) {
    const vRange = XLSX.utils.decode_range(wsVlog["!ref"]);
    for (let r = 1; r <= vRange.e.r; r++) {
      const siNo = Math.trunc(vbaVal(cellRaw(wsVlog, r, 0)));
      const jsonRows = parseJsonRowsSafe(cellText(wsVlog, r, 2));
      if (siNo > 0 && jsonRows !== null) {
        resumeLogMap.set(siNo, jsonRows);
      }
    }
  }

  const editedLogSet = new Set();
  const wsElog = wb.Sheets?.Edited_Output;
  if (wsElog && wsElog["!ref"]) {
    const eRange = XLSX.utils.decode_range(wsElog["!ref"]);
    for (let r = 1; r <= eRange.e.r; r++) {
      const siNo = Math.trunc(vbaVal(cellRaw(wsElog, r, 0)));
      if (siNo > 0) editedLogSet.add(siNo);
    }
  }

  // Guard against uploading an unprocessed raw Bot .xlsm (cols A & B filled, cols D..G all blank)
  if (
    siBlocks.length > 0 &&
    resumeLogMap.size === 0 &&
    siBlocks.every((b) => b.raw_rows.length === 0)
  ) {
    throw new Error(
      "Unprocessed Bot Excel detected: columns D–G (board, no, price, set) are empty. Run the file through the Kaggle model (*_BILL.xlsm) before uploading."
    );
  }

  return {
    siBlocks,
    resumeLogMap,
    editedLogSet,
  };
}

function uniquePerms3D(num3) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < 3; i++) {
    for (let j = 0; j < 3; j++) {
      if (j === i) continue;
      for (let k = 0; k < 3; k++) {
        if (k === i || k === j) continue;
        const p = num3[i] + num3[j] + num3[k];
        if (!seen.has(p)) {
          seen.add(p);
          out.push(p);
        }
      }
    }
  }
  return out;
}

function uniquePerms4D(num4) {
  const seen = new Set();
  const out = [];
  for (let i = 0; i < 4; i++) {
    for (let j = 0; j < 4; j++) {
      if (j === i) continue;
      for (let k = 0; k < 4; k++) {
        if (k === i || k === j) continue;
        for (let l = 0; l < 4; l++) {
          if (l === i || l === j || l === k) continue;
          const p = num4[i] + num4[j] + num4[k] + num4[l];
          if (!seen.has(p)) {
            seen.add(p);
            out.push(p);
          }
        }
      }
    }
  }
  return out;
}

function mergeRateConfig(rateConfig) {
  return {
    rates: { ...DEFAULT_RATE_CONFIG.rates, ...(rateConfig?.rates || {}) },
    prizes: {
      "1D": { ...DEFAULT_RATE_CONFIG.prizes["1D"], ...(rateConfig?.prizes?.["1D"] || {}) },
      "2D": { ...DEFAULT_RATE_CONFIG.prizes["2D"], ...(rateConfig?.prizes?.["2D"] || {}) },
      "3D_10": { ...DEFAULT_RATE_CONFIG.prizes["3D_10"], ...(rateConfig?.prizes?.["3D_10"] || {}) },
      "3D_25": { ...DEFAULT_RATE_CONFIG.prizes["3D_25"], ...(rateConfig?.prizes?.["3D_25"] || {}) },
      "3D_30": { ...DEFAULT_RATE_CONFIG.prizes["3D_30"], ...(rateConfig?.prizes?.["3D_30"] || {}) },
      "3D_60": { ...DEFAULT_RATE_CONFIG.prizes["3D_60"], ...(rateConfig?.prizes?.["3D_60"] || {}) },
      "4D_20": { ...DEFAULT_RATE_CONFIG.prizes["4D_20"], ...(rateConfig?.prizes?.["4D_20"] || {}) },
      "4D_60": { ...DEFAULT_RATE_CONFIG.prizes["4D_60"], ...(rateConfig?.prizes?.["4D_60"] || {}) },
      "4D_100": { ...DEFAULT_RATE_CONFIG.prizes["4D_100"], ...(rateConfig?.prizes?.["4D_100"] || {}) },
    },
  };
}

function pick3DBand(price, prizes) {
  for (const key of ["3D_10", "3D_25", "3D_30", "3D_60"]) {
    const b = prizes[key];
    if (price >= b.minPrice && price <= b.maxPrice) return { key, boxKey: key.replace("3D_", "3D_Box"), ...b };
  }
  return null;
}

function pick4DBand(price, prizes) {
  for (const key of ["4D_20", "4D_60", "4D_100"]) {
    const b = prizes[key];
    if (price >= b.minPrice && price <= b.maxPrice) return { key, boxKey: key.replace("4D_", "4D_Box"), ...b };
  }
  return null;
}

function score3D(cand, resABC, resBC, resC, band, setQty) {
  if (cand === resABC) return band.fullWin * setQty;
  if (cand.slice(-2) === resBC) return band.bcWin * setQty;
  if (cand.slice(-1) === resC) return band.cWin * setQty;
  return 0;
}

function score4D(cand, resDABC, resABC, resBC, resC, band, setQty) {
  if (cand === resDABC) return band.fullWin * setQty;
  if (cand.slice(-3) === resABC) return band.abcWin * setQty;
  if (cand.slice(-2) === resBC) return band.bcWin * setQty;
  if (cand.slice(-1) === resC) return band.cWin * setQty;
  return 0;
}

/**
 * Exact bit-for-bit implementation of Module2.Calculate_KL_Report.
 */
function calculateKlReport(finalRows, resultRaw, rateConfig = DEFAULT_RATE_CONFIG) {
  const cfg = mergeRateConfig(rateConfig);
  const acc = {};
  for (const key of TICKET_KEYS) {
    acc[key] = { qty: 0, prize: 0 };
  }

  const result4 = extractResult4D(resultRaw);
  if (!result4) {
    const zeroRows = TICKET_KEYS.map((ticket) => ({
      ticket,
      rate: Number(cfg.rates[ticket]) || 0,
      qty: 0,
      tRate: 0,
      prize: 0,
      balance: 0,
    }));
    return {
      hasResult: false,
      result4d: null,
      rows: zeroRows,
      subTotal: { qty: 0, tRate: 0, prize: 0, balance: 0 },
    };
  }

  const digitD = result4[0];
  const digitA = result4[1];
  const digitB = result4[2];
  const digitC = result4[3];
  const resAB = digitA + digitB;
  const resBC = digitB + digitC;
  const resAC = digitA + digitC;
  const resABC = digitA + digitB + digitC;
  const resC = digitC;
  const resDABC = result4;

  const p1d = cfg.prizes["1D"];
  const p2d = cfg.prizes["2D"];

  for (const raw of Array.isArray(finalRows) ? finalRows : []) {
    const board = String(raw?.board ?? "").trim();
    const num = String(raw?.no ?? "").trim();
    const price = vbaVal(raw?.price);
    const setQty = vbaVal(raw?.set);
    const expLen = EXPECTED_DIGITS_MAP[board];
    if (
      !expLen ||
      board.toLowerCase() === "na" ||
      num.toLowerCase() === "na" ||
      !/^\d+$/.test(num) ||
      num.length > expLen ||
      price <= 0 ||
      setQty <= 0
    ) {
      continue;
    }

    if (board === "A" || board === "B" || board === "C") {
      if (price >= p1d.minPrice && price <= p1d.maxPrice) {
        acc["1D"].qty += setQty;
        if (
          (board === "A" && num === digitA) ||
          (board === "B" && num === digitB) ||
          (board === "C" && num === digitC)
        ) {
          acc["1D"].prize += p1d.win * setQty;
        }
      }
    } else if (board === "1DALL") {
      if (price >= p1d.minPrice && price <= p1d.maxPrice) {
        acc["1D"].qty += setQty * 3;
        // 3 independent If checks (matches multiple times when digits repeat!)
        if (num === digitA) acc["1D"].prize += p1d.win * setQty;
        if (num === digitB) acc["1D"].prize += p1d.win * setQty;
        if (num === digitC) acc["1D"].prize += p1d.win * setQty;
      }
    } else if (board === "AB" || board === "BC" || board === "AC") {
      if (price >= p2d.minPrice && price <= p2d.maxPrice) {
        acc["2D"].qty += setQty;
        if (
          (board === "AB" && num === resAB) ||
          (board === "BC" && num === resBC) ||
          (board === "AC" && num === resAC)
        ) {
          acc["2D"].prize += p2d.win * setQty;
        }
      }
    } else if (board === "2DALL") {
      if (price >= p2d.minPrice && price <= p2d.maxPrice) {
        acc["2D"].qty += setQty * 3;
        if (num === resAB) acc["2D"].prize += p2d.win * setQty;
        if (num === resBC) acc["2D"].prize += p2d.win * setQty;
        if (num === resAC) acc["2D"].prize += p2d.win * setQty;
      }
    } else if (board === "ABC") {
      const band = pick3DBand(price, cfg.prizes);
      if (band) {
        acc[band.key].qty += setQty;
        if (num.length === 3) {
          acc[band.key].prize += score3D(num, resABC, resBC, resC, band, setQty);
        }
      }
    } else if (board === "3DBox" && num.length === 3) {
      const band = pick3DBand(price, cfg.prizes);
      if (band) {
        const perms = uniquePerms3D(num);
        acc[band.boxKey].qty += perms.length * setQty;
        for (const p of perms) {
          acc[band.boxKey].prize += score3D(p, resABC, resBC, resC, band, setQty);
        }
      }
    } else if (board === "DABC") {
      const band = pick4DBand(price, cfg.prizes);
      if (band) {
        acc[band.key].qty += setQty;
        if (num.length === 4) {
          acc[band.key].prize += score4D(num, resDABC, resABC, resBC, resC, band, setQty);
        }
      }
    } else if (board === "4DBox" && num.length === 4) {
      const band = pick4DBand(price, cfg.prizes);
      if (band) {
        const perms = uniquePerms4D(num);
        acc[band.boxKey].qty += perms.length * setQty;
        for (const p of perms) {
          acc[band.boxKey].prize += score4D(p, resDABC, resABC, resBC, resC, band, setQty);
        }
      }
    }
  }

  let subQty = 0;
  let subTRate = 0;
  let subPrize = 0;
  let subBalance = 0;

  const rows = TICKET_KEYS.map((ticket) => {
    const rate = Number(cfg.rates[ticket]) || 0;
    const qty = round6(acc[ticket].qty);
    const tRate = round6(qty * rate);
    const prize = round6(acc[ticket].prize);
    const balance = round6(tRate - prize);
    subQty += qty;
    subTRate += tRate;
    subPrize += prize;
    subBalance += balance;
    return { ticket, rate, qty, tRate, prize, balance };
  });

  return {
    hasResult: true,
    result4d: result4,
    rows,
    subTotal: {
      qty: round6(subQty),
      tRate: round6(subTRate),
      prize: round6(subPrize),
      balance: round6(subBalance),
    },
  };
}

/** Minutes after midnight for "1PM", "1:30 PM" or "13:30"; unknown names sort last. */
function slotMinutes(slot) {
  const m = /^(\d{1,2})(?::(\d{2}))?\s*(AM|PM)?$/i.exec(String(slot || "").trim());
  if (!m || (!m[2] && !m[3])) return Infinity;
  let h = Number(m[1]);
  if (m[3]) h = (h % 12) + (m[3].toUpperCase() === "PM" ? 12 : 0);
  return h * 60 + Number(m[2] || 0);
}

function compareSlots(a, b) {
  const x = slotMinutes(a.slot), y = slotMinutes(b.slot);
  if (x !== y) return x < y ? -1 : 1;
  return String(a.slot).localeCompare(String(b.slot)) || (Number(a.sessionId) || 0) - (Number(b.sessionId) || 0);
}

/** Combines one group's bills for a day: draws in time order plus the sum of their subtotals. */
function buildDailyReport(items = []) {
  const grandTotal = { qty: 0, tRate: 0, prize: 0, balance: 0 };
  const draws = [...items].sort(compareSlots).map(({ sessionId, slot, report }) => {
    for (const k of Object.keys(grandTotal)) grandTotal[k] = round6(grandTotal[k] + (Number(report.subTotal?.[k]) || 0));
    return { sessionId, slot, hasResult: Boolean(report.hasResult), result4d: report.result4d || null, report };
  });
  return { draws, grandTotal };
}

// --- OpenXML helpers for Validated .xlsm generation ---

function asArray(v) {
  if (!v) return [];
  return Array.isArray(v) ? v : [v];
}

function colFromRef(ref = "") {
  const m = String(ref).match(/^([A-Z]+)/i);
  return m ? m[1].toUpperCase() : "";
}

function colToIndex(col = "") {
  let n = 0;
  const s = col.toUpperCase();
  for (let i = 0; i < s.length; i++) {
    n = n * 26 + (s.charCodeAt(i) - 64);
  }
  return n;
}

function sortRowCells(cells) {
  return cells.sort((a, b) => colToIndex(colFromRef(a["@_r"])) - colToIndex(colFromRef(b["@_r"])));
}

function makeInlineStrCell(ref, strVal, styleAttr) {
  const s = stripXmlControlChars(String(strVal ?? ""));
  const cell = {
    "@_r": ref,
    "@_t": "inlineStr",
    is: { t: { "@_xml:space": "preserve", "#text": s } },
  };
  if (styleAttr !== undefined) cell["@_s"] = styleAttr;
  return cell;
}

function makeNumCell(ref, numVal, styleAttr) {
  const cell = {
    "@_r": ref,
    v: Number(numVal) || 0,
  };
  if (styleAttr !== undefined) cell["@_s"] = styleAttr;
  return cell;
}

function makeFormulaCell(ref, formula, cachedVal, styleAttr) {
  const cell = {
    "@_r": ref,
    f: formula,
    v: Number(cachedVal) || 0,
  };
  if (styleAttr !== undefined) cell["@_s"] = styleAttr;
  return cell;
}

function resolveSheetZipPaths(workbookObj, relsObj) {
  const sheets = asArray(workbookObj.workbook?.sheets?.sheet);
  const rels = asArray(relsObj.Relationships?.Relationship);
  const map = new Map();
  for (const s of sheets) {
    const name = s["@_name"];
    const relId = s["@_r:id"];
    const rel = rels.find((r) => r["@_Id"] === relId);
    if (name && rel?.["@_Target"]) {
      const cleanTarget = String(rel["@_Target"]).replace(/^\/+/, "");
      const zipPath = cleanTarget.startsWith("xl/") ? cleanTarget : path.posix.join("xl", cleanTarget);
      map.set(name, zipPath);
    }
  }
  return map;
}

function updateLogSheetXml(sheetXml, records) {
  const wsObj = xmlParser.parse(sheetXml);
  const worksheet = wsObj.worksheet;
  const rows = asArray(worksheet?.sheetData?.row);
  const rowMap = new Map(rows.map((r) => [Number(r["@_r"] || 0), r]));

  for (const r of rows) {
    const rNum = Number(r["@_r"] || 0);
    if (rNum >= 2) delete r.c;
  }

  records.forEach((rec, idx) => {
    const rNum = idx + 2;
    let row = rowMap.get(rNum);
    if (!row) {
      row = { "@_r": String(rNum) };
      rows.push(row);
      rowMap.set(rNum, row);
    }
    row.c = [
      makeNumCell(`A${rNum}`, rec.si_no),
      makeInlineStrCell(`B${rNum}`, rec.input_text ?? ""),
      makeInlineStrCell(`C${rNum}`, rec.json_str ?? "[]"),
    ];
  });

  rows.sort((a, b) => Number(a["@_r"] || 0) - Number(b["@_r"] || 0));
  worksheet.sheetData.row = rows;
  const maxRow = Math.max(2, records.length + 1);
  worksheet.dimension = { ...(worksheet.dimension || {}), "@_ref": `A1:C${maxRow}` };

  let xml = xmlBuilder.build(wsObj);
  if (!xml.startsWith("<?xml")) {
    xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${xml}`;
  }
  return xml;
}

function updateFinalOutputSheetXml(sheetXml, { groupCode, resultRaw, flatRows, report, hasTemplateStyles = true }) {
  const wsObj = xmlParser.parse(sheetXml);
  const worksheet = wsObj.worksheet;
  const rows = asArray(worksheet?.sheetData?.row);
  const rowMap = new Map(rows.map((r) => [Number(r["@_r"] || 0), r]));

  function getRow(rNum) {
    let row = rowMap.get(rNum);
    if (!row) {
      row = { "@_r": String(rNum), c: [] };
      rows.push(row);
      rowMap.set(rNum, row);
    }
    return row;
  }

  function upsertCell(rNum, col, makeFn) {
    const row = getRow(rNum);
    const cells = asArray(row.c);
    const ref = `${col}${rNum}`;
    const existingIdx = cells.findIndex((c) => c?.["@_r"] === ref);
    const existingStyle = existingIdx >= 0 ? cells[existingIdx]["@_s"] : undefined;
    const nextCell = makeFn(ref, existingStyle);
    if (existingIdx >= 0) cells[existingIdx] = nextCell;
    else cells.push(nextCell);
    row.c = sortRowCells(cells);
  }

  // 1. Clear previous A..E data rows on row >= 2 while keeping columns F..Z (KL Report card) intact!
  for (const row of rows) {
    const rNum = Number(row["@_r"] || 0);
    if (rNum < 2 || !row.c) continue;
    const kept = asArray(row.c).filter((c) => {
      const col = colFromRef(c?.["@_r"]);
      return !["A", "B", "C", "D", "E"].includes(col);
    });
    if (kept.length === 0) delete row.c;
    else row.c = kept;
  }

  // 2. Write flattened approved rows into A2:E(N+1) with leading-zero-safe inlineStr for board & no
  flatRows.forEach((item, idx) => {
    const rNum = idx + 2;
    const row = getRow(rNum);
    const kept = asArray(row.c);
    const textStyle = hasTemplateStyles ? "5" : undefined;
    kept.push(
      makeNumCell(`A${rNum}`, item.si_no),
      makeInlineStrCell(`B${rNum}`, item.board, textStyle),
      makeInlineStrCell(`C${rNum}`, item.no, textStyle),
      makeNumCell(`D${rNum}`, item.price),
      makeNumCell(`E${rNum}`, item.set)
    );
    row.c = sortRowCells(kept);
  });

  // 3. Write K3 (Group) and K4 (Result — stored as inlineStr so leading zeros like "0004" never vanish!)
  upsertCell(3, "K", (ref, s) => makeInlineStrCell(ref, groupCode || "", s));
  upsertCell(4, "K", (ref, s) => makeInlineStrCell(ref, resultRaw || "", s));

  // 4. Write K6:O21 (16 ticket rows) and L22:O22 (Sub Total formulas + cached values)
  const reportRows = report?.rows || calculateKlReport([], "").rows;
  reportRows.forEach((rk, i) => {
    const rNum = 6 + i;
    upsertCell(rNum, "K", (ref, s) => makeNumCell(ref, rk.rate, s));
    upsertCell(rNum, "L", (ref, s) => makeNumCell(ref, rk.qty, s));
    upsertCell(rNum, "M", (ref, s) => makeNumCell(ref, rk.tRate, s));
    upsertCell(rNum, "N", (ref, s) => makeNumCell(ref, rk.prize, s));
    upsertCell(rNum, "O", (ref, s) => makeNumCell(ref, rk.balance, s));
  });

  const sub = report?.subTotal || { qty: 0, tRate: 0, prize: 0, balance: 0 };
  upsertCell(22, "L", (ref, s) => makeFormulaCell(ref, "SUM(L6:L21)", sub.qty, s));
  upsertCell(22, "M", (ref, s) => makeFormulaCell(ref, "SUM(M6:M21)", sub.tRate, s));
  upsertCell(22, "N", (ref, s) => makeFormulaCell(ref, "SUM(N6:N21)", sub.prize, s));
  upsertCell(22, "O", (ref, s) => makeFormulaCell(ref, "SUM(O6:O21)", sub.balance, s));

  rows.sort((a, b) => Number(a["@_r"] || 0) - Number(b["@_r"] || 0));
  worksheet.sheetData.row = rows;
  const maxRow = Math.max(25, flatRows.length + 1);
  worksheet.dimension = { ...(worksheet.dimension || {}), "@_ref": `A1:P${maxRow}` };

  let xml = xmlBuilder.build(wsObj);
  if (!xml.startsWith("<?xml")) {
    xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${xml}`;
  }
  return xml;
}

/**
 * Builds a complete Validated `.xlsm` buffer from the uploaded Model `.xlsm` (or bot template),
 * keeping `Raw_Output` + `vbaProject.bin` intact and writing `Final_Output` (including `KL Report`),
 * `Validation_Log`, and `Edited_Output`.
 */
async function buildValidatedWorkbook(sourceBuffer, { groupCode = "", resultRaw = "", siItems = [], report = null } = {}) {
  const zip = await JSZip.loadAsync(sourceBuffer);
  const workbookXml = await zip.file("xl/workbook.xml").async("string");
  const relsXml = await zip.file("xl/_rels/workbook.xml.rels").async("string");
  const workbookObj = xmlParser.parse(workbookXml);
  const relsObj = xmlParser.parse(relsXml);
  const sheetPaths = resolveSheetZipPaths(workbookObj, relsObj);

  const sortedItems = [...siItems].sort((a, b) => Number(a.si_no) - Number(b.si_no));
  const approvedItems = sortedItems.filter((it) => Boolean(it.is_approved));

  const flatRows = [];
  const validationRecords = [];
  const editedRecords = [];

  for (const item of approvedItems) {
    const rows = Array.isArray(item.approved_rows) ? item.approved_rows : [];
    const jsonStr = buildEditedJsonString(rows);
    validationRecords.push({
      si_no: item.si_no,
      input_text: item.input_text ?? "",
      json_str: jsonStr,
    });
    if (item.was_edited) {
      editedRecords.push({
        si_no: item.si_no,
        input_text: item.input_text ?? "",
        json_str: jsonStr,
      });
    }
    for (const r of rows) {
      flatRows.push({
        si_no: item.si_no,
        board: String(r.board ?? "").trim(),
        no: String(r.no ?? "").trim(),
        price: vbaVal(r.price),
        set: vbaVal(r.set),
      });
    }
  }

  const computedReport = report || calculateKlReport(flatRows, resultRaw);

  const finPath = sheetPaths.get("Final_Output");
  let hasTemplateStyles = false;
  if (zip.file("xl/vbaProject.bin") && zip.file("xl/styles.xml")) {
    const stylesXml = await zip.file("xl/styles.xml").async("string");
    const m = stylesXml.match(/<cellXfs[^>]*count="(\d+)"/);
    hasTemplateStyles = Boolean(m && Number(m[1]) >= 6);
  }
  if (finPath && zip.file(finPath)) {
    const finXml = await zip.file(finPath).async("string");
    zip.file(
      finPath,
      updateFinalOutputSheetXml(finXml, {
        groupCode,
        resultRaw,
        flatRows,
        report: computedReport,
        hasTemplateStyles,
      })
    );
  }

  // Sync Excel Table range in xl/tables/table1.xml if present (Final_Output A1:E<N+1>)
  if (zip.file("xl/tables/table1.xml")) {
    const tblXml = await zip.file("xl/tables/table1.xml").async("string");
    const tblObj = xmlParser.parse(tblXml);
    if (tblObj.table) {
      const tableRef = `A1:E${Math.max(2, flatRows.length + 1)}`;
      tblObj.table["@_ref"] = tableRef;
      if (tblObj.table.autoFilter) {
        tblObj.table.autoFilter["@_ref"] = tableRef;
      }
      let nextTblXml = xmlBuilder.build(tblObj);
      if (!nextTblXml.startsWith("<?xml")) {
        nextTblXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${nextTblXml}`;
      }
      zip.file("xl/tables/table1.xml", nextTblXml);
    }
  }

  const vlogPath = sheetPaths.get("Validation_Log");
  if (vlogPath && zip.file(vlogPath)) {
    const vlogXml = await zip.file(vlogPath).async("string");
    zip.file(vlogPath, updateLogSheetXml(vlogXml, validationRecords));
  }

  const elogPath = sheetPaths.get("Edited_Output");
  if (elogPath && zip.file(elogPath)) {
    const elogXml = await zip.file(elogPath).async("string");
    zip.file(elogPath, updateLogSheetXml(elogXml, editedRecords));
  }

  // Remove stale calcChain.xml if present and mark fullCalcOnLoad="1" so Excel never complains
  if (zip.file("xl/calcChain.xml")) {
    zip.remove("xl/calcChain.xml");
    if (relsObj.Relationships?.Relationship) {
      relsObj.Relationships.Relationship = asArray(relsObj.Relationships.Relationship).filter(
        (r) => !String(r["@_Target"] || "").includes("calcChain.xml")
      );
      let newRels = xmlBuilder.build(relsObj);
      if (!newRels.startsWith("<?xml")) {
        newRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${newRels}`;
      }
      zip.file("xl/_rels/workbook.xml.rels", newRels);
    }
    if (zip.file("[Content_Types].xml")) {
      const ctXml = await zip.file("[Content_Types].xml").async("string");
      zip.file("[Content_Types].xml", ctXml.replace(/<Override[^>]*calcChain\.xml[^>]*\/>/gi, ""));
    }
  }
  if (workbookObj.workbook) {
    workbookObj.workbook.calcPr = { ...(workbookObj.workbook.calcPr || {}), "@_fullCalcOnLoad": "1" };
    let newWb = xmlBuilder.build(workbookObj);
    if (!newWb.startsWith("<?xml")) {
      newWb = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>${newWb}`;
    }
    zip.file("xl/workbook.xml", newWb);
  }

  return zip.generateAsync({ type: "nodebuffer", compression: "DEFLATE" });
}

/**
 * Aggregates per-session KL reports for Admin Overall KL Report view & .xlsx export.
 */
/** OCR accuracy: an approved SI that was never edited counts as correct. `percent` is null until something is reviewed. */
function siAccuracy({ approvedSi, editedSi } = {}) {
  const reviewed = Math.max(0, Number(approvedSi) || 0);
  const edited = Math.min(reviewed, Math.max(0, Number(editedSi) || 0));
  const correct = reviewed - edited;
  const percent = reviewed > 0 ? Math.round((correct / reviewed) * 1000) / 10 : null;
  return { reviewed, edited, correct, percent };
}

function aggregateKlReports(sessionReports = []) {
  const byTicketMap = new Map(
    TICKET_KEYS.map((t) => [t, { ticket: t, rate: DEFAULT_RATE_CONFIG.rates[t], qty: 0, tRate: 0, prize: 0, balance: 0 }])
  );
  const slotMap = new Map();
  const bySession = [];

  let totalQty = 0;
  let totalTRate = 0;
  let totalPrize = 0;
  let totalBalance = 0;
  let validatedSessions = 0;
  let reviewedSi = 0;
  let editedSiTotal = 0;

  for (const item of sessionReports) {
    const acc = siAccuracy(item);
    reviewedSi += acc.reviewed;
    editedSiTotal += acc.edited;
    const rep = item.report || calculateKlReport([], "");
    const sub = rep.subTotal || { qty: 0, tRate: 0, prize: 0, balance: 0 };
    const isVal = item.status === "validated";
    if (isVal) {
      validatedSessions += 1;
      totalQty = round6(totalQty + sub.qty);
      totalTRate = round6(totalTRate + sub.tRate);
      totalPrize = round6(totalPrize + sub.prize);
      totalBalance = round6(totalBalance + sub.balance);

      for (const r of rep.rows || []) {
        const tk = byTicketMap.get(r.ticket);
        if (tk) {
          if (tk._seenRate === undefined) {
            tk._seenRate = r.rate;
            tk.rate = r.rate;
          } else if (tk._seenRate !== r.rate) {
            tk.rate = "Mixed";
          }
          tk.qty = round6(tk.qty + r.qty);
          tk.tRate = round6(tk.tRate + r.tRate);
          tk.prize = round6(tk.prize + r.prize);
          tk.balance = round6(tk.balance + r.balance);
        }
      }
    }

    const normSlot = String(item.slot || "").trim().toUpperCase();
    const slotKey = `${item.date || ""}__${normSlot}`;
    let sl = slotMap.get(slotKey);
    if (!sl) {
      sl = {
        date: item.date || "",
        slot: normSlot || item.slot || "",
        result4d: item.result4d || rep.result4d || "",
        sessionCount: 0,
        qty: 0,
        tRate: 0,
        prize: 0,
        balance: 0,
      };
      slotMap.set(slotKey, sl);
    }
    if (!sl.result4d && (item.result4d || rep.result4d)) {
      sl.result4d = item.result4d || rep.result4d;
    }
    sl.sessionCount += 1;
    if (isVal) {
      sl.qty = round6(sl.qty + sub.qty);
      sl.tRate = round6(sl.tRate + sub.tRate);
      sl.prize = round6(sl.prize + sub.prize);
      sl.balance = round6(sl.balance + sub.balance);
    }

    bySession.push({
      sessionId: item.sessionId,
      date: item.date || "",
      slot: item.slot || "",
      groupCode: item.groupCode || "",
      groupName: item.groupName || "",
      result4d: item.result4d || rep.result4d || "",
      totalSi: Number(item.totalSi) || 0,
      approvedSi: Number(item.approvedSi) || 0,
      editedSi: Number(item.editedSi) || 0,
      correctSi: acc.correct,
      accuracyPct: acc.percent,
      status: item.status || "pending",
      hasResult: Boolean(rep.hasResult),
      qty: isVal ? sub.qty : 0,
      tRate: isVal ? sub.tRate : 0,
      prize: isVal ? sub.prize : 0,
      balance: isVal ? sub.balance : 0,
    });
  }

  const byTicketClean = Array.from(byTicketMap.values()).map(({ _seenRate, ...rest }) => rest);
  const overallAcc = siAccuracy({ approvedSi: reviewedSi, editedSi: editedSiTotal });

  return {
    overall: {
      totalSessions: sessionReports.length,
      validatedSessions,
      reviewedSi: overallAcc.reviewed,
      correctSi: overallAcc.correct,
      editedSi: overallAcc.edited,
      accuracyPct: overallAcc.percent,
      qty: totalQty,
      tRate: totalTRate,
      prize: totalPrize,
      balance: totalBalance,
      byTicket: byTicketClean,
    },
    bySlot: Array.from(slotMap.values()),
    bySession,
  };
}

function buildKlSummaryWorkbook(summary) {
  const wb = XLSX.utils.book_new();

  const groupRows = [
    ["Date", "Slot", "Group Code", "Group Name", "Result", "Status", "Approved SI", "Total SI", "Edited SI", "Correct SI", "Accuracy %", "Qty", "T.Rate", "Prize", "Balance"],
    ...(summary?.bySession || []).map((s) => [
      s.date,
      s.slot,
      s.groupCode,
      s.groupName,
      s.result4d || "",
      s.status,
      s.approvedSi,
      s.totalSi,
      s.editedSi,
      s.correctSi ?? "",
      s.accuracyPct ?? "",
      s.qty,
      s.tRate,
      s.prize,
      s.balance,
    ]),
    [
      "TOTAL",
      "",
      "",
      "",
      "",
      "",
      summary?.overall?.reviewedSi ?? "",
      "",
      summary?.overall?.editedSi ?? "",
      summary?.overall?.correctSi ?? "",
      summary?.overall?.accuracyPct ?? "",
      summary?.overall?.qty || 0,
      summary?.overall?.tRate || 0,
      summary?.overall?.prize || 0,
      summary?.overall?.balance || 0,
    ],
  ];
  const wsGroup = XLSX.utils.aoa_to_sheet(groupRows);
  // Keep Result column (col E = index 4) as text so leading zeros like "0004" stay intact
  for (let r = 1; r < groupRows.length - 1; r++) {
    const ref = XLSX.utils.encode_cell({ r, c: 4 });
    if (wsGroup[ref]) wsGroup[ref].t = "s";
  }
  XLSX.utils.book_append_sheet(wb, wsGroup, "Summary_By_Group");

  const ticketRows = [
    ["Ticket", "Rate", "Qty", "T.Rate", "Prize", "Balance"],
    ...(summary?.overall?.byTicket || []).map((t) => [t.ticket, t.rate, t.qty, t.tRate, t.prize, t.balance]),
    [
      "Sub Total",
      "",
      summary?.overall?.qty || 0,
      summary?.overall?.tRate || 0,
      summary?.overall?.prize || 0,
      summary?.overall?.balance || 0,
    ],
  ];
  XLSX.utils.book_append_sheet(wb, XLSX.utils.aoa_to_sheet(ticketRows), "Summary_By_Ticket");

  const slotRows = [
    ["Date", "Slot", "Result", "Sessions", "Qty", "T.Rate", "Prize", "Balance"],
    ...(summary?.bySlot || []).map((sl) => [
      sl.date,
      sl.slot,
      sl.result4d || "",
      sl.sessionCount,
      sl.qty,
      sl.tRate,
      sl.prize,
      sl.balance,
    ]),
  ];
  const wsSlot = XLSX.utils.aoa_to_sheet(slotRows);
  for (let r = 1; r < slotRows.length; r++) {
    const ref = XLSX.utils.encode_cell({ r, c: 2 });
    if (wsSlot[ref]) wsSlot[ref].t = "s";
  }
  XLSX.utils.book_append_sheet(wb, wsSlot, "Slot_Breakdown");

  return XLSX.write(wb, { type: "buffer", bookType: "xlsx" });
}

module.exports = {
  VALID_BOARDS,
  TICKET_KEYS,
  DEFAULT_RATE_CONFIG,
  vbaVal,
  stripXmlControlChars,
  cleanExcelText,
  extractResult4D,
  parseFilenameMeta,
  buildEditedJsonString,
  parseModelWorkbook,
  calculateKlReport,
  buildDailyReport,
  compareSlots,
  buildValidatedWorkbook,
  aggregateKlReports,
  siAccuracy,
  buildKlSummaryWorkbook,
};
