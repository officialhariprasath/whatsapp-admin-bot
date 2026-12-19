const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { todayInTimeZone } = require("../time");

describe("India session date", () => {
  it("uses YYYY-MM-DD format", () => {
    assert.match(todayInTimeZone("Asia/Kolkata"), /^\d{4}-\d{2}-\d{2}$/);
  });

  it("uses India date after India midnight while UTC is still yesterday", () => {
    // 2026-12-17 20:00 UTC = 2026-12-18 01:30 India
    const utcEvening = new Date("2026-12-17T20:00:00.000Z");
    assert.equal(todayInTimeZone("UTC", utcEvening), "2026-12-17");
    assert.equal(todayInTimeZone("Asia/Kolkata", utcEvening), "2026-12-18");
  });
});
