// Pure helpers for rate/prize configuration: defaults, per-group overrides and validation.
const { TICKET_KEYS, DEFAULT_RATE_CONFIG, vbaVal } = require("./kl-engine");

const BANDS = Object.keys(DEFAULT_RATE_CONFIG.prizes);
const FAMILIES = [
  ["3D_10", "3D_25", "3D_30", "3D_60"],
  ["4D_20", "4D_60", "4D_100"],
];
const BOARD_BANDS = {
  A: ["1D"], B: ["1D"], C: ["1D"], "1DALL": ["1D"],
  AB: ["2D"], BC: ["2D"], AC: ["2D"], "2DALL": ["2D"],
  ABC: FAMILIES[0], "3DBox": FAMILIES[0],
  DABC: FAMILIES[1], "4DBox": FAMILIES[1],
};
const MAX_PRICE = 1000000;
const MAX_PRIZE = 1000000000;

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);
const props = (band) => Object.keys(DEFAULT_RATE_CONFIG.prizes[band]);
const isRange = (p) => p === "minPrice" || p === "maxPrice";
const stored = (o, k) => (isObj(o) && has(o, k) && o[k] !== null && o[k] !== "" && Number.isFinite(Number(o[k])) ? Number(o[k]) : undefined);

/** Keeps only known, numeric fields. */
function cleanOverrides(cfg) {
  const out = { rates: {}, prizes: {} };
  if (!isObj(cfg)) return out;
  for (const k of TICKET_KEYS) {
    const v = stored(cfg.rates, k);
    if (v !== undefined) out.rates[k] = v;
  }
  for (const b of BANDS) {
    const src = isObj(cfg.prizes) && has(cfg.prizes, b) ? cfg.prizes[b] : null;
    for (const p of props(b)) {
      const v = stored(src, p);
      if (v !== undefined) (out.prizes[b] ||= {})[p] = v;
    }
  }
  return out;
}

function applyOverrides(base, overrides) {
  const o = cleanOverrides(overrides);
  const prizes = {};
  for (const b of BANDS) prizes[b] = { ...base.prizes[b], ...(o.prizes[b] || {}) };
  return { rates: { ...base.rates, ...o.rates }, prizes };
}

const fullConfig = (cfg) => applyOverrides(DEFAULT_RATE_CONFIG, cfg);

function diffConfig(base, cfg) {
  const out = { rates: {}, prizes: {} };
  for (const k of TICKET_KEYS) if (cfg.rates[k] !== base.rates[k]) out.rates[k] = cfg.rates[k];
  for (const b of BANDS) for (const p of props(b)) {
    if (cfg.prizes[b][p] !== base.prizes[b][p]) (out.prizes[b] ||= {})[p] = cfg.prizes[b][p];
  }
  return out;
}

const countOverrides = (o) =>
  Object.keys(o?.rates || {}).length + Object.values(o?.prizes || {}).reduce((n, b) => n + Object.keys(b).length, 0);

const sameConfig = (a, b) => countOverrides(diffConfig(fullConfig(a), fullConfig(b))) === 0;

function parseAmount(v, max) {
  let n;
  if (typeof v === "number") n = v;
  else if (typeof v === "string" && v.length <= 32 && /^(\d+(\.\d*)?|\.\d+)$/.test(v.trim())) n = Number(v.trim());
  else return null;
  if (!Number.isFinite(n) || n < 0 || n > max) return null;
  return Math.round(n * 1e6) / 1e6 + 0;
}

/** Applies a patch to `base`. With allowClear, `null` removes the field. Returns { config } or { error }. */
function applyPatch(base, patch, { allowClear = false } = {}) {
  const next = cleanOverrides(base);
  if (patch.rates !== undefined) {
    if (!isObj(patch.rates)) return { error: "rates must be an object" };
    for (const k of Object.keys(patch.rates)) {
      if (!TICKET_KEYS.includes(k)) return { error: `Unknown ticket key '${k.slice(0, 40)}'` };
      const raw = patch.rates[k];
      if (raw === null && allowClear) { delete next.rates[k]; continue; }
      const v = parseAmount(raw, MAX_PRICE);
      if (v === null) return { error: `Invalid rate for ${k}: enter a number from 0 to 1,000,000` };
      next.rates[k] = v;
    }
  }
  if (patch.prizes !== undefined) {
    if (!isObj(patch.prizes)) return { error: "prizes must be an object" };
    for (const b of Object.keys(patch.prizes)) {
      if (!BANDS.includes(b)) return { error: `Unknown prize band '${b.slice(0, 40)}'` };
      const inc = patch.prizes[b];
      if (!isObj(inc)) return { error: `Prize band '${b}' must be an object` };
      const band = { ...(next.prizes[b] || {}) };
      for (const p of Object.keys(inc)) {
        if (!props(b).includes(p)) return { error: `Unknown property '${p.slice(0, 40)}' in prize band '${b}'` };
        if (inc[p] === null && allowClear) { delete band[p]; continue; }
        const max = isRange(p) ? MAX_PRICE : MAX_PRIZE;
        const v = parseAmount(inc[p], max);
        if (v === null) return { error: `Invalid numeric value for ${b}.${p}: enter a number from 0 to ${max.toLocaleString("en-US")}` };
        band[p] = v;
      }
      if (Object.keys(band).length) next.prizes[b] = band;
      else delete next.prizes[b];
    }
  }
  return { config: next };
}

const touchesRanges = (patch) =>
  isObj(patch?.prizes) && Object.values(patch.prizes).some((b) => isObj(b) && Object.keys(b).some(isRange));

function validateRanges(cfg) {
  for (const b of BANDS) {
    const { minPrice, maxPrice } = cfg.prizes[b];
    if (minPrice > maxPrice) return `${b}: minimum price cannot be higher than maximum price`;
  }
  for (const fam of FAMILIES) {
    const sorted = [...fam].sort((x, y) => cfg.prizes[x].minPrice - cfg.prizes[y].minPrice);
    for (let i = 1; i < sorted.length; i++) {
      const a = cfg.prizes[sorted[i - 1]];
      const c = cfg.prizes[sorted[i]];
      if (c.minPrice <= a.maxPrice) {
        return `${sorted[i - 1]} (${a.minPrice}–${a.maxPrice}) and ${sorted[i]} (${c.minPrice}–${c.maxPrice}) price ranges overlap`;
      }
    }
  }
  return null;
}

/** Rows the engine silently ignores because their price fits no range. */
function findOutOfRangeRows(rows, cfg) {
  const out = [];
  (Array.isArray(rows) ? rows : []).forEach((r, index) => {
    const board = String(r?.board ?? "").trim();
    if (!has(BOARD_BANDS, board) || !/^\d+$/.test(String(r?.no ?? "").trim())) return;
    const price = vbaVal(r.price);
    if (price <= 0 || vbaVal(r.set) <= 0) return;
    const hit = BOARD_BANDS[board].some((b) => price >= cfg.prizes[b].minPrice && price <= cfg.prizes[b].maxPrice);
    if (!hit) out.push({ index, board, price });
  });
  return out;
}

const priceBands = (cfg) =>
  Object.fromEntries(BANDS.map((b) => [b, { minPrice: cfg.prizes[b].minPrice, maxPrice: cfg.prizes[b].maxPrice }]));

module.exports = { isObj, touchesRanges, cleanOverrides, applyOverrides, fullConfig, diffConfig, countOverrides, sameConfig, applyPatch, validateRanges, findOutOfRangeRows, priceBands };
