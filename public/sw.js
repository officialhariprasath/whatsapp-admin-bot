const CACHE_NAME = "billmaster-v33";
const APP_SHELL = [
  "/",
  "/index.html",
  "/login.html",
  "/agent.html",
  "/manager.html",
  "/style.css",
  "/theme.js",
  "/password-toggle.js",
  "/slot-progress.js",
  "/final-bill.js",
  "/validation-modal.js",
  "/rates-ui.js",
  "/assign-ui.js",
  "/people-ui.js",
  "/monitor-activity.js",
  "/monitor-ui.js",
  "/parseflow-ui.js",
  "/live-updates.js",
  "/app.js",
  "/agent.js",
  "/manager.js",
  "/pricing.html",
  "/logo.svg",
  "/manifest.webmanifest",
  "/icon.svg",
  "/offline.html",
];

self.addEventListener("install", (event) => {
  self.skipWaiting();
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_SHELL))
  );
});

self.addEventListener("activate", (event) => {
  event.waitUntil(
    caches
      .keys()
      .then((keys) =>
        Promise.all(
          keys
            .filter((key) => key !== CACHE_NAME)
            .map((key) => caches.delete(key))
        )
      )
      .then(() => self.clients.claim())
  );
});

self.addEventListener("fetch", (event) => {
  if (event.request.method !== "GET") return;

  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith("/api/") || url.pathname.startsWith("/superadmin")) return;

  // Network-first for HTML/JS/CSS so app updates apply immediately; fallback to cache/offline when offline
  event.respondWith(
    fetch(event.request)
      .then((response) => {
        if (response && response.status === 200 && response.type === "basic") {
          const responseClone = response.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, responseClone));
        }
        return response;
      })
      .catch(() =>
        caches.match(event.request).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === "navigate") return caches.match("/offline.html");
          return Response.error();
        })
      )
  );
});

self.addEventListener("message", (event) => {
  if (event.data && event.data.type === "SKIP_WAITING") {
    self.skipWaiting();
  }
});
