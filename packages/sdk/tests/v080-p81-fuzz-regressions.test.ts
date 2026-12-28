import { describe, expect, it } from "vitest";
import { LAB_HEALTHY_THREE_TIER } from "@paradox/labs";
import {
  ParadoxSdkError,
  createSimulationSession,
  parseExperimentJson,
  validateExperimentSpec
} from "../src/index.js";

describe("v0.8.0 P8.1 fuzz-discovered regressions (F-01, F-02, F-03)", () => {
  it("F-01: rejects JSON numbers overflowing IEEE-754 to Infinity/non-finite during sanitization", () => {
    const res = parseExperimentJson('{"v":1e309}');
    expect(res.valid).toBe(false);
    expect(res.issues.some((i) => i.message.toLowerCase().includes("non-finite"))).toBe(true);
  });

  it("F-02: wraps throwing or non-finite host nowMs() callbacks in ParadoxSdkError(INTERNAL_ERROR)", () => {
    const s1 = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    try {
      expect(() =>
        s1.runToCompletion({
          maxWallClockMs: 50,
          nowMs: () => {
            throw new Error("NOW_BOOM");
          }
        })
      ).toThrowError(ParadoxSdkError);
    } finally {
      s1.dispose();
    }

    const s2 = createSimulationSession(LAB_HEALTHY_THREE_TIER.definition);
    try {
      let caught: unknown;
      try {
        s2.runToCompletion({
          maxWallClockMs: 50,
          nowMs: () => Number.NaN
        });
      } catch (err) {
        caught = err;
      }
      expect(caught).toBeInstanceOf(ParadoxSdkError);
      expect((caught as ParadoxSdkError).code).toBe("INTERNAL_ERROR");
    } finally {
      s2.dispose();
    }
  });

  it("F-03: rejects extreme node canvas coordinates outside [-1_000_000, 1_000_000]", () => {
    const copy = JSON.parse(
      JSON.stringify(LAB_HEALTHY_THREE_TIER.definition)
    ) as typeof LAB_HEALTHY_THREE_TIER.definition;
    const bad = {
      ...copy,
      nodes: copy.nodes.map((n, idx) => (idx === 0 ? { ...n, position: { x: 1e20, y: 0 } } : n))
    };
    const res = validateExperimentSpec(bad);
    expect(res.valid).toBe(false);
  });
});
