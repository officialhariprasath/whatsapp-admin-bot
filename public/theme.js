(function () {
  const STORAGE_KEY = "kl-theme";

  function systemTheme() {
    return window.matchMedia && window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function resolveTheme(preferred) {
    if (preferred === "light" || preferred === "dark") return preferred;
    return systemTheme();
  }

  function applyTheme(theme) {
    const resolved = resolveTheme(theme);
    document.documentElement.setAttribute("data-theme", resolved);
    const meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = resolved === "dark" ? "#0B1220" : "#EEF2F8";
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      const next = resolved === "dark" ? "light" : "dark";
      btn.setAttribute("aria-label", next === "dark" ? "Switch to dark mode" : "Switch to light mode");
      btn.setAttribute("title", next === "dark" ? "Dark mode" : "Light mode");
      const icon = btn.querySelector("i");
      if (icon) {
        icon.className = resolved === "dark" ? "fa-solid fa-sun" : "fa-solid fa-moon";
      }
    });
    return resolved;
  }

  function getStored() {
    try {
      return localStorage.getItem(STORAGE_KEY);
    } catch {
      return null;
    }
  }

  function setStored(theme) {
    try {
      localStorage.setItem(STORAGE_KEY, theme);
    } catch {
      /* ignore */
    }
  }

  window.KLTheme = {
    apply: applyTheme,
    toggle() {
      const current = document.documentElement.getAttribute("data-theme") || systemTheme();
      const next = current === "dark" ? "light" : "dark";
      setStored(next);
      return applyTheme(next);
    },
    init() {
      return applyTheme(getStored() || "system");
    },
  };

  applyTheme(getStored() || "system");

  if (window.matchMedia) {
    window.matchMedia("(prefers-color-scheme: dark)").addEventListener("change", () => {
      if (!getStored()) applyTheme("system");
    });
  }

  document.addEventListener("DOMContentLoaded", () => {
    applyTheme(getStored() || "system");
    document.querySelectorAll("[data-theme-toggle]").forEach((btn) => {
      btn.addEventListener("click", () => window.KLTheme.toggle());
    });
  });
})();

function toggleTheme() {
  if (window.KLTheme) window.KLTheme.toggle();
}
