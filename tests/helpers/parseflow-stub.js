// In-memory ParseFlow stand-in for the server under test (PARSEFLOW_API_URL=http://127.0.0.1:3199).
const http = require("node:http");
const path = require("node:path");
const XLSX = require("xlsx");

const STUB_PORT = Number(process.env.PARSEFLOW_STUB_PORT || 3199);

async function startParseflowStub() {
  const s = { wallets: {}, charges: [], seen: new Map(), mode: "ok", delayMs: 0 };
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.statusCode = status; res.setHeader("Content-Type", "application/json"); res.end(JSON.stringify(body)); };
    let raw = "";
    for await (const c of req) raw += c;
    if (req.url === "/api/v1/public/pricing") {
      return send(200, { currency: "USD", tax_label: "Taxes", tax_rate_percent: 0, packages: [
        { code: "plan-starter", name: "Starter", currency: "USD", price_amount: "130.00", credits: 100000, validity_days: 365, features: [] },
      ] });
    }
    if (s.mode === "down") return send(503, {});
    const w = s.wallets[(req.headers.authorization || "").replace(/^Bearer /, "")];
    if (!w) return send(401, {});
    if (req.url === "/api/v1/account/wallet") {
      return send(200, { organisation_name: "PF Test", available_credits: w.credits, total_purchased_credits: 100000,
        total_consumed_credits: w.used || 0, low_credit_threshold: 100, low_credit_alert_active: w.credits <= 100,
        can_meter_usage: w.canMeter !== false });
    }
    if (req.url === "/api/v1/account/usage" && req.method === "POST") {
      if (s.delayMs) await new Promise((r) => setTimeout(r, s.delayMs));
      if (w.canMeter === false) return send(403, {});
      const body = JSON.parse(raw);
      const idem = req.headers["idempotency-key"];
      if (!idem) return send(422, {});
      const prev = s.seen.get(idem);
      if (prev) {
        if (prev.units !== body.units || prev.reference !== body.reference) return send(409, {});
        return send(200, { id: prev.id, credits_charged: prev.units, balance_after: w.credits, idempotent_replay: true });
      }
      if (s.mode === "race") return send(402, { detail: "Insufficient credits" });
      if (w.credits < body.units) return send(402, { detail: "Insufficient credits" });
      w.credits -= body.units;
      w.used = (w.used || 0) + body.units;
      const c = { id: `pf_req_${s.charges.length + 1}`, idem, ...body };
      s.charges.push(c);
      s.seen.set(idem, c);
      if (s.mode === "lost") return send(502, {});
      return send(200, { id: c.id, credits_charged: c.units, balance_after: w.credits, idempotent_replay: false });
    }
    send(404, {});
  });
  await new Promise((r) => server.listen(STUB_PORT, "127.0.0.1", r));
  s.close = () => new Promise((r) => { server.closeAllConnections(); server.close(r); });
  return s;
}

let bill;
function modelBill(rows = 1, conf = 0.9) {
  if (rows === 1 && bill && conf === 0.9) return bill;
  const wb = XLSX.readFile(path.join(__dirname, "..", "..", "template_excel", "lottery_output.xlsm"), { bookVBA: true });
  wb.Sheets.Raw_Output = XLSX.utils.aoa_to_sheet([["SI.NO", "Input", "Confidence", "board", "no", "price", "set"],
    ...Array.from({ length: rows }, (_, i) => [i + 1, "A 9", conf, "A", "9", 12, 10])]);
  const buf = XLSX.write(wb, { type: "buffer", bookType: "xlsm", bookVBA: true });
  if (rows === 1 && conf === 0.9) bill = buf;
  return buf;
}

async function uploadModel(base, token, sid, { buf = modelBill(), name = "b.xlsm", qs = "?force=1" } = {}) {
  const fd = new FormData();
  fd.append("file", new Blob([buf]), name);
  const res = await fetch(`${base}/api/sessions/${sid}/model-excel${qs}`, { method: "POST", headers: { "x-auth-token": token }, body: fd });
  return { status: res.status, body: await res.json().catch(() => ({})) };
}

module.exports = { startParseflowStub, modelBill, uploadModel };
