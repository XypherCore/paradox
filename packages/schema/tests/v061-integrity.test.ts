import { deepCloneJson } from "@paradox/core";
import { describe, expect, it } from "vitest";
import { validateExperiment } from "../src/index.js";
import { LAB_HEALTHY_THREE_TIER } from "../../labs/src/scenarios/01-healthy-three-tier.js";

describe("v0.6.1 schema integrity regressions (D-14)", () => {
  it("rejects prerelease upper-bound <0.6.0-rc.1 as a v0.5.0 legacy rung false match", () => {
    const def = deepCloneJson(LAB_HEALTHY_THREE_TIER.definition);
    const res = validateExperiment({
      ...def,
      engineCompatibility: ">=0.1.0 <0.6.0-rc.1"
    });
    expect(res.valid).toBe(false);
  });

  it("caps recordedCommands[].action.params key count and string value length", () => {
    const def = deepCloneJson(LAB_HEALTHY_THREE_TIER.definition);
    const manyParams: Record<string, string> = {};
    for (let i = 0; i < 40; i += 1) {
      manyParams[`k${String(i)}`] = "v";
    }
    const res = validateExperiment({
      ...def,
      recordedCommands: [
        {
          commandSeq: 1,
          atTimeUs: 1000,
          afterSeq: 0,
          action: { kind: "NODE_CRASH", targetId: "app-1", params: manyParams }
        }
      ]
    });
    expect(res.valid).toBe(false);
  });

  it("rejects non-quantizable LINK_LATENCY_SPIKE.addedLatencyMs", () => {
    const def = deepCloneJson(LAB_HEALTHY_THREE_TIER.definition);
    const linkId = def.links[0]!.id;
    const res = validateExperiment({
      ...def,
      faults: [
        {
          id: "f-subus",
          atTimeMs: 100,
          type: "LINK_LATENCY_SPIKE",
          targetId: linkId,
          direction: "BOTH",
          addedLatencyMs: 999_999_999,
          durationMs: 100
        }
      ]
    });
    expect(res.valid).toBe(false);
  });
});
