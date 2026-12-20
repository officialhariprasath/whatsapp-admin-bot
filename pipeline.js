/**
 * In-process building blocks for the WhatsApp webhook pipeline:
 * message extraction, per-key ordered execution, a single-worker job queue,
 * and a per-key throttled notifier.
 */

/** Every message in a Meta webhook body (all entries / changes), skipping malformed items. */
function extractMessages(body) {
  const out = [];
  const entries = Array.isArray(body?.entry) ? body.entry : [];
  for (const entry of entries) {
    const changes = Array.isArray(entry?.changes) ? entry.changes : [];
    for (const change of changes) {
      const messages = Array.isArray(change?.value?.messages) ? change.value.messages : [];
      for (const msg of messages) {
        if (msg && typeof msg === "object" && msg.from != null && String(msg.from).trim()) {
          out.push(msg);
        }
      }
    }
  }
  return out;
}

/** WhatsApp sends `timestamp` as unix seconds (string). Returns a Date or null. */
function waTimestampToDate(timestamp) {
  if (timestamp == null || timestamp === "") return null;
  const seconds = Number(timestamp);
  if (!Number.isFinite(seconds) || seconds <= 0) return null;
  const date = new Date(seconds * 1000);
  return Number.isNaN(date.getTime()) ? null : date;
}

/** Runs tasks one after another per key; different keys run in parallel. */
function createKeyedSerialRunner({ onError = () => {} } = {}) {
  const tails = new Map();
  let inFlight = 0;
  let idleWaiters = [];

  function settleIdle() {
    if (inFlight !== 0) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  function run(key, task) {
    inFlight += 1;
    const prev = tails.get(key) || Promise.resolve();
    const next = prev
      .then(() => task())
      .catch((err) => onError(err, key))
      .finally(() => {
        inFlight -= 1;
        if (tails.get(key) === next) tails.delete(key);
        settleIdle();
      });
    tails.set(key, next);
    return next;
  }

  function idle() {
    if (inFlight === 0) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return { run, idle, get pending() { return inFlight; } };
}

/**
 * Processes job ids one at a time. An id already waiting or running is not queued twice.
 * `enqueueLater` schedules a delayed retry and still counts as pending for `idle()`.
 */
function createSerialJobQueue(worker, { onError = () => {} } = {}) {
  const queue = [];
  const queued = new Set();
  let running = null;
  let delayed = 0;
  let idleWaiters = [];

  function isIdle() {
    return !running && queue.length === 0 && delayed === 0;
  }

  function settleIdle() {
    if (!isIdle()) return;
    const waiters = idleWaiters;
    idleWaiters = [];
    for (const resolve of waiters) resolve();
  }

  async function pump() {
    if (running) return;
    while (queue.length) {
      const id = queue.shift();
      running = id;
      try {
        await worker(id);
      } catch (err) {
        onError(err, id);
      } finally {
        queued.delete(id);
        running = null;
      }
    }
    settleIdle();
  }

  function enqueue(id) {
    if (queued.has(id)) return false;
    queued.add(id);
    queue.push(id);
    pump();
    return true;
  }

  function enqueueLater(id, ms) {
    delayed += 1;
    setTimeout(() => {
      delayed -= 1;
      enqueue(id);
      settleIdle();
    }, ms);
  }

  function idle() {
    if (isIdle()) return Promise.resolve();
    return new Promise((resolve) => idleWaiters.push(resolve));
  }

  return {
    enqueue,
    enqueueLater,
    idle,
    has: (id) => queued.has(id),
    get size() { return queue.length + (running ? 1 : 0) + delayed; },
  };
}

/**
 * Per-key throttle: the first call emits at once, later calls inside the window
 * are merged into a single trailing emit when the window closes.
 * At most one emit per key per `windowMs`.
 */
function createThrottledNotifier({
  windowMs = 2000,
  emit,
  setTimer = setTimeout,
  clearTimer = clearTimeout,
}) {
  const state = new Map();

  function openWindow(key) {
    const entry = { pending: false, timer: null };
    entry.timer = setTimer(() => {
      if (entry.pending) {
        emit(key);
        state.delete(key);
        openWindow(key);
      } else {
        state.delete(key);
      }
    }, windowMs);
    state.set(key, entry);
  }

  function notify(key) {
    const entry = state.get(key);
    if (entry) {
      entry.pending = true;
      return;
    }
    emit(key);
    openWindow(key);
  }

  function reset() {
    for (const entry of state.values()) clearTimer(entry.timer);
    state.clear();
  }

  return { notify, reset };
}

module.exports = {
  extractMessages,
  waTimestampToDate,
  createKeyedSerialRunner,
  createSerialJobQueue,
  createThrottledNotifier,
};
