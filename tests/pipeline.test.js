const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const {
  extractMessages,
  waTimestampToDate,
  createKeyedSerialRunner,
  createSerialJobQueue,
  createThrottledNotifier,
} = require("../pipeline");
const { createLiveRefresher } = require("../public/live-updates");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function fakeClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map();
  return {
    setTimer(fn, ms) {
      const id = ++seq;
      timers.set(id, { fn, at: now + ms });
      return id;
    },
    clearTimer(id) {
      timers.delete(id);
    },
    advance(ms) {
      const target = now + ms;
      for (;;) {
        const due = [...timers.entries()]
          .filter(([, t]) => t.at <= target)
          .sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) break;
        timers.delete(due[0]);
        now = due[1].at;
        due[1].fn();
      }
      now = target;
    },
    get now() {
      return now;
    },
  };
}

describe("extractMessages", () => {
  it("returns every message across entries and changes", () => {
    const body = {
      entry: [
        { changes: [{ value: { messages: [{ from: "1", id: "a" }, { from: "1", id: "b" }] } }] },
        { changes: [{ value: { statuses: [{ id: "x" }] } }, { value: { messages: [{ from: "2", id: "c" }] } }] },
      ],
    };
    assert.deepEqual(extractMessages(body).map((m) => m.id), ["a", "b", "c"]);
  });

  it("ignores status-only, empty, malformed and sender-less payloads", () => {
    assert.deepEqual(extractMessages({ entry: [{ changes: [{ value: { statuses: [{}] } }] }] }), []);
    assert.deepEqual(extractMessages({}), []);
    assert.deepEqual(extractMessages(null), []);
    assert.deepEqual(extractMessages({ entry: "nope" }), []);
    assert.deepEqual(extractMessages({ entry: [{ changes: [{ value: { messages: [null, 5, { id: "n" }, { from: " " }] } }] }] }), []);
  });
});

describe("waTimestampToDate", () => {
  it("parses unix seconds strings", () => {
    assert.equal(waTimestampToDate("1700000000").toISOString(), "2023-11-14T22:13:20.000Z");
  });
  it("returns null for missing or invalid values", () => {
    for (const v of [undefined, null, "", "abc", "-5", "0"]) assert.equal(waTimestampToDate(v), null);
  });
});

describe("createKeyedSerialRunner", () => {
  it("runs one key in order and different keys in parallel", async () => {
    const runner = createKeyedSerialRunner();
    const log = [];
    runner.run("a", async () => { await sleep(30); log.push("a1"); });
    runner.run("a", async () => { log.push("a2"); });
    runner.run("b", async () => { log.push("b1"); });
    await runner.idle();
    assert.deepEqual(log, ["b1", "a1", "a2"]);
    assert.equal(runner.pending, 0);
  });

  it("keeps going after a task throws", async () => {
    const errors = [];
    const runner = createKeyedSerialRunner({ onError: (e) => errors.push(e.message) });
    const log = [];
    runner.run("a", async () => { throw new Error("boom"); });
    runner.run("a", async () => { log.push("after"); });
    await runner.idle();
    assert.deepEqual(errors, ["boom"]);
    assert.deepEqual(log, ["after"]);
  });

  it("idle() resolves immediately when nothing is running", async () => {
    await createKeyedSerialRunner().idle();
  });
});

describe("createSerialJobQueue", () => {
  it("runs one job at a time and skips ids already waiting", async () => {
    let active = 0;
    let maxActive = 0;
    const done = [];
    const q = createSerialJobQueue(async (id) => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await sleep(10);
      done.push(id);
      active -= 1;
    });
    assert.equal(q.enqueue(1), true);
    assert.equal(q.enqueue(2), true);
    assert.equal(q.enqueue(2), false);
    assert.equal(q.enqueue(1), false, "running id is not queued again");
    await q.idle();
    assert.deepEqual(done, [1, 2]);
    assert.equal(maxActive, 1);
    assert.equal(q.size, 0);
  });

  it("waits for delayed retries in idle()", async () => {
    const done = [];
    const q = createSerialJobQueue(async (id) => { done.push(id); });
    q.enqueueLater(7, 30);
    assert.equal(q.size, 1);
    await q.idle();
    assert.deepEqual(done, [7]);
  });

  it("survives a worker error", async () => {
    const errors = [];
    const q = createSerialJobQueue(async (id) => { if (id === 1) throw new Error("x"); }, {
      onError: (e, id) => errors.push(id),
    });
    q.enqueue(1);
    q.enqueue(2);
    await q.idle();
    assert.deepEqual(errors, [1]);
  });
});

describe("createThrottledNotifier", () => {
  it("emits once at the start and once at the end of a burst", () => {
    const clock = fakeClock();
    const emits = [];
    const n = createThrottledNotifier({
      windowMs: 2000,
      emit: (k) => emits.push([k, clock.now]),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let i = 0; i < 30; i += 1) {
      n.notify("1");
      clock.advance(33);
    }
    assert.deepEqual(emits, [["1", 0]]);
    clock.advance(2000);
    assert.deepEqual(emits, [["1", 0], ["1", 2000]]);
    clock.advance(10000);
    assert.equal(emits.length, 2, "no extra emits once quiet");
  });

  it("never emits more than once per window under constant load", () => {
    const clock = fakeClock();
    const times = [];
    const n = createThrottledNotifier({
      windowMs: 2000,
      emit: () => times.push(clock.now),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    for (let t = 0; t < 10000; t += 100) {
      n.notify("1");
      clock.advance(100);
    }
    clock.advance(4000);
    for (let i = 1; i < times.length; i += 1) assert.ok(times[i] - times[i - 1] >= 2000);
    assert.ok(times.length >= 5 && times.length <= 6, `got ${times.length}`);
  });

  it("keeps orgs separate", () => {
    const clock = fakeClock();
    const emits = [];
    const n = createThrottledNotifier({
      windowMs: 2000,
      emit: (k) => emits.push(k),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    n.notify("1");
    n.notify("2");
    n.notify("1");
    assert.deepEqual(emits, ["1", "2"]);
    clock.advance(2000);
    assert.deepEqual(emits, ["1", "2", "1"]);
  });

  it("emits again immediately after a quiet window", () => {
    const clock = fakeClock();
    const emits = [];
    const n = createThrottledNotifier({
      windowMs: 2000,
      emit: () => emits.push(clock.now),
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });
    n.notify("1");
    clock.advance(2500);
    n.notify("1");
    assert.deepEqual(emits, [0, 2500]);
  });
});

describe("createLiveRefresher (browser)", () => {
  it("never overlaps refreshes and runs one more after a busy period", async () => {
    let running = 0;
    let maxRunning = 0;
    let calls = 0;
    const live = createLiveRefresher(async () => {
      calls += 1;
      running += 1;
      maxRunning = Math.max(maxRunning, running);
      await sleep(20);
      running -= 1;
    }, { hidden: false });
    live.onUpdate();
    live.onUpdate();
    live.onUpdate();
    await sleep(80);
    assert.equal(maxRunning, 1);
    assert.equal(calls, 2);
  });

  it("waits while the tab is hidden and refreshes once it is visible", async () => {
    let calls = 0;
    const doc = { hidden: true };
    const live = createLiveRefresher(async () => { calls += 1; }, doc);
    live.onUpdate();
    live.onUpdate();
    await sleep(5);
    assert.equal(calls, 0);
    doc.hidden = false;
    live.onVisible();
    await sleep(5);
    assert.equal(calls, 1);
    live.onVisible();
    await sleep(5);
    assert.equal(calls, 1, "no extra refresh without a new update");
  });
});
