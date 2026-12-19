const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const PUBLIC = path.join(__dirname, "..", "public");

function htmlFiles(dir) {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return htmlFiles(full);
    return entry.name.endsWith(".html") ? [full] : [];
  });
}

describe("password show/hide toggle", () => {
  it("is loaded on every page that has a password input", () => {
    const pages = htmlFiles(PUBLIC).filter((f) => /type=["']password["']/.test(fs.readFileSync(f, "utf8")));
    assert.ok(pages.length >= 6, `expected at least 6 pages with password inputs, got ${pages.length}`);
    for (const file of pages) {
      const html = fs.readFileSync(file, "utf8");
      assert.match(html, /<script src="\/password-toggle\.js"/, `${path.relative(PUBLIC, file)} must load /password-toggle.js`);
    }
  });

  it("toggles input type and keeps an accessible label and pressed state", () => {
    const js = fs.readFileSync(path.join(PUBLIC, "password-toggle.js"), "utf8");
    assert.match(js, /input\[type="password"\]/);
    assert.match(js, /aria-pressed/);
    assert.match(js, /aria-label/);
    assert.match(js, /"text"\s*:\s*"password"|\? "text" : "password"|\? "password" : "text"/);
  });

  it("re-hides revealed passwords when their modal closes", () => {
    const js = fs.readFileSync(path.join(PUBLIC, "password-toggle.js"), "utf8");
    assert.match(js, /MutationObserver/);
    assert.match(js, /classList\.contains\("show"\)/);
    assert.match(js, /window\.resetPasswordToggles/);
  });

  it("is precached by the service worker", () => {
    const sw = fs.readFileSync(path.join(PUBLIC, "sw.js"), "utf8");
    assert.match(sw, /\/password-toggle\.js/);
  });
});
