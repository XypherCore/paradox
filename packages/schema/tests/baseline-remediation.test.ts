import { describe, expect, it } from "vitest";
import { assessExperimentEngineCompatibility } from "../src/index.js";

describe("@paradox/schema P6.0 compatibility rungs & prerelease semver", () => {
  it("recognizes v0.5.0 legacy range (>=0.5.0 <0.6.0) cleanly on engine 0.6.0 (B1)", () => {
    const res = assessExperimentEngineCompatibility(
      { engineCompatibility: ">=0.5.0 <0.6.0" },
      "0.6.0"
    );
    expect(res.compatible).toBe(true);
    expect(res.legacyGenesisRange).toBe(true);
    expect(res.advisoryNotice).toContain("v0.5.0");
  });

  it("handles semver prerelease engine strings cleanly when checking ranges (B1)", () => {
    const res = assessExperimentEngineCompatibility(
      { engineCompatibility: ">=0.6.0 <0.7.0" },
      "0.6.0-rc.1"
    );
    expect(res.compatible).toBe(true);
  });
});
