import assert from "node:assert/strict";
import { describe, it } from "vitest";
import { computePeriodBounds, isInPeriod } from "./work-item-period.js";

// P0-005: Asia/Shanghai natural days, Monday-start weeks, left-closed right-open UTC intervals.
describe("work-item period bounds", () => {
  it("puts UTC 15:59:59.999 on the same Shanghai day as UTC 16:00:00.000", () => {
    // 2026-12-16T15:59:59.999Z is 23:59:59.999 Shanghai on 2026-12-16.
    const before = computePeriodBounds({ period: "today", at: "2026-12-15T15:59:59.999Z" });
    const at = computePeriodBounds({ period: "today", at: "2026-12-15T16:00:00.000Z" });
    assert.equal(before.fromLabel, "2026-12-15");
    assert.equal(before.toLabel, "2026-12-15");
    // 16:00:00.000Z is 00:00:00 Shanghai on 2026-12-16 -> a new day.
    assert.equal(at.fromLabel, "2026-12-16");
    assert.equal(at.fromUtc, "2026-12-15T16:00:00.000Z");
    assert.equal(at.toUtc, "2026-12-16T16:00:00.000Z");
  });

  it("does not treat UTC 16:00 as the previous day", () => {
    const bounds = computePeriodBounds({ period: "today", at: "2026-12-15T16:00:00.000Z" });
    assert.equal(bounds.fromLabel, "2026-12-16");
    assert.ok(isInPeriod("2026-12-15T16:00:00.000Z", bounds));
    assert.ok(!isInPeriod("2026-12-15T15:59:59.999Z", bounds));
  });

  it("starts weeks on Monday and lastWeek is the previous Monday-start week", () => {
    // 2026-12-16 is a Wednesday in Shanghai.
    const week = computePeriodBounds({ period: "week", at: "2026-12-16T04:00:00.000Z" });
    assert.equal(week.fromLabel, "2026-12-14"); // Monday
    assert.equal(week.toLabel, "2026-12-20"); // Sunday
    assert.equal(week.fromUtc, "2026-12-13T16:00:00.000Z"); // Monday 00:00 Shanghai = Sunday 16:00 UTC
    assert.equal(week.toUtc, "2026-12-20T16:00:00.000Z");
    const last = computePeriodBounds({ period: "lastWeek", at: "2026-12-16T04:00:00.000Z" });
    assert.equal(last.fromLabel, "2026-12-07");
    assert.equal(last.toLabel, "2026-12-13");
  });

  it("handles a Sunday instant as the end of the Monday-start week", () => {
    // 2026-12-20 is a Sunday; its week still starts 2026-12-14.
    const bounds = computePeriodBounds({ period: "week", at: "2026-12-20T04:00:00.000Z" });
    assert.equal(bounds.fromLabel, "2026-12-14");
    assert.equal(bounds.toLabel, "2026-12-20");
  });

  it("crosses month and year boundaries for month", () => {
    const bounds = computePeriodBounds({ period: "month", at: "2026-01-05T04:00:00.000Z" });
    assert.equal(bounds.fromLabel, "2026-01-01");
    assert.equal(bounds.fromUtc, "2025-12-31T16:00:00.000Z");
    assert.equal(bounds.toUtc, "2026-01-31T16:00:00.000Z");
  });

  it("handles leap years", () => {
    // 2028-02-29 exists; month bounds must end at 2028-03-01 00:00 Shanghai.
    const bounds = computePeriodBounds({ period: "month", at: "2028-02-29T04:00:00.000Z" });
    assert.equal(bounds.fromLabel, "2028-02-01");
    // March 1 00:00 Shanghai == Feb 29 16:00 UTC (the leap day is the last February day).
    assert.equal(bounds.toUtc, "2028-02-29T16:00:00.000Z");
    const custom = computePeriodBounds({ period: "custom", from: "2028-02-29", to: "2028-02-29" });
    assert.equal(custom.fromUtc, "2028-02-28T16:00:00.000Z");
    assert.equal(custom.toUtc, "2028-02-29T16:00:00.000Z");
  });

  it("treats custom from/to as inclusive local dates", () => {
    const bounds = computePeriodBounds({ period: "custom", from: "2026-12-14", to: "2026-12-16" });
    assert.equal(bounds.fromUtc, "2026-12-13T16:00:00.000Z");
    assert.equal(bounds.toUtc, "2026-12-16T16:00:00.000Z");
    assert.equal(bounds.fromLabel, "2026-12-14");
    assert.equal(bounds.toLabel, "2026-12-16");
  });

  it("rejects malformed custom periods", () => {
    assert.throws(() => computePeriodBounds({ period: "custom", from: "2026-12-16", to: "2026-12-14" }), /not be after/);
    assert.throws(() => computePeriodBounds({ period: "custom", from: "16-12-2026", to: "2026-12-16" }), /YYYY-MM-DD/);
    assert.throws(() => computePeriodBounds({ period: "custom" }), /requires from and to/);
  });
});
