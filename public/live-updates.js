/**
 * Live dashboard updates over Socket.IO.
 * The server only sends "dashboard-update" to the signed-in user's organisation, at most
 * once every couple of seconds. Refreshes never overlap, and a hidden browser tab waits
 * until it is visible again before refreshing.
 */
(function () {
  function createLiveRefresher(refresh, doc) {
    let running = false;
    let again = false;
    let deferred = false;

    async function run() {
      if (running) {
        again = true;
        return;
      }
      running = true;
      try {
        await refresh();
      } catch (err) {
        console.error("Live refresh failed:", err);
      } finally {
        running = false;
        if (again) {
          again = false;
          run();
        }
      }
    }

    function onUpdate() {
      if (doc && doc.hidden) {
        deferred = true;
        return;
      }
      return run();
    }

    function onVisible() {
      if (doc && !doc.hidden && deferred) {
        deferred = false;
        run();
      }
    }

    return { onUpdate, onVisible };
  }

  function connectLiveUpdates(refresh) {
    if (typeof io !== "function") return null;
    const socket = io({
      auth: (cb) => cb({ token: localStorage.getItem("authToken") || "" }),
    });
    const live = createLiveRefresher(refresh, document);
    let connectedBefore = false;
    socket.on("connect", () => {
      // After a reconnect, events sent while offline were missed.
      if (connectedBefore) live.onUpdate();
      connectedBefore = true;
    });
    socket.on("dashboard-update", live.onUpdate);
    document.addEventListener("visibilitychange", live.onVisible);
    return socket;
  }

  if (typeof window !== "undefined") {
    window.connectLiveUpdates = connectLiveUpdates;
    window.createLiveRefresher = createLiveRefresher;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = { createLiveRefresher };
  }
})();
