(function () {
  function enhance(input) {
    if (input.dataset.pwToggle) return;
    input.dataset.pwToggle = "1";

    const wrap = document.createElement("div");
    wrap.className = "password-field";
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);

    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "password-toggle";
    btn.setAttribute("aria-pressed", "false");
    btn.setAttribute("aria-label", "Show password");
    btn.title = "Show password";
    if (input.id) btn.setAttribute("aria-controls", input.id);
    btn.innerHTML = '<i class="fa-solid fa-eye" aria-hidden="true"></i>';

    btn.addEventListener("mousedown", (e) => e.preventDefault());
    btn.addEventListener("click", () => setVisible(input, btn, input.type === "password"));

    wrap.appendChild(btn);
  }

  function setVisible(input, btn, show) {
    input.type = show ? "text" : "password";
    const label = show ? "Hide password" : "Show password";
    btn.setAttribute("aria-pressed", String(show));
    btn.setAttribute("aria-label", label);
    btn.title = label;
    btn.innerHTML = `<i class="fa-solid ${show ? "fa-eye-slash" : "fa-eye"}" aria-hidden="true"></i>`;
  }

  function resetAll(root) {
    (root || document).querySelectorAll(".password-field").forEach((wrap) => {
      const input = wrap.querySelector("input");
      const btn = wrap.querySelector(".password-toggle");
      if (input && btn && input.type !== "password") setVisible(input, btn, false);
    });
  }

  function enhanceAll(root) {
    root.querySelectorAll('input[type="password"]').forEach(enhance);
    root.querySelectorAll(".modal").forEach((modal) => {
      new MutationObserver(() => {
        if (!modal.classList.contains("show")) resetAll(modal);
      }).observe(modal, { attributes: true, attributeFilter: ["class"] });
    });
  }

  window.resetPasswordToggles = resetAll;

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", () => enhanceAll(document));
  } else {
    enhanceAll(document);
  }
})();
