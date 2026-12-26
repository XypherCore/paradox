import { asSimTimeUs } from "@paradox/core";
import { describe, expect, it } from "vitest";
import { LocalClockModel } from "../src/index.js";

describe("v0.6.1 resilience integrity regressions (D-12c)", () => {
  it("D-12c: LocalClockModel reports cumulative effective offsetMs across repeated skews and reset", () => {
    const clk = new LocalClockModel();
    clk.applySkew({ offsetMs: 500, driftPpm: 0 }, asSimTimeUs(0));
    clk.applySkew({ offsetMs: 500, driftPpm: 0 }, asSimTimeUs(1_000_000));
    expect(clk.nowUs(asSimTimeUs(1_000_000))).toBe(2_000_000);
    expect(clk.getOffsetMs()).toBe(1000);

    clk.applySkew({ offsetMs: -1000, driftPpm: 0 }, asSimTimeUs(1_000_000));
    expect(clk.nowUs(asSimTimeUs(1_000_000))).toBe(1_000_000);
    expect(clk.getOffsetMs()).toBe(0);
  });
});
