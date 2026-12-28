import { describe, expect, it } from "vitest";
import { assessExperimentEngineCompatibility, compareSemver, parseSemver } from "../src/index.js";

describe("@paradox/schema SemVer 2.0.0 parsing & compatibility bounds", () => {
  it("recognizes v0.5.0 legacy range (>=0.5.0 <0.6.0) cleanly on stable engine 0.6.0 (B1)", () => {
    const res = assessExperimentEngineCompatibility(
      { engineCompatibility: ">=0.5.0 <0.6.0" },
      "0.6.0"
    );
    expect(res.compatible).toBe(true);
    expect(res.legacyGenesisRange).toBe(true);
    expect(res.advisoryNotice).toContain("v0.5.0");
  });

  it("ignores SemVer build metadata for compatibility range precedence", () => {
    const parsed = parseSemver("0.6.0+build.20261212.sha1a2b");
    expect(parsed).not.toBeNull();
    expect(parsed?.buildMetadata).toEqual(["build", "20261212", "sha1a2b"]);

    const res = assessExperimentEngineCompatibility(
      { engineCompatibility: ">=0.6.0 <0.7.0" },
      "0.6.0+build.20261212.sha1a2b"
    );
    expect(res.compatible).toBe(true);
    expect(res.exactRuntimeMatch).toBe(true);
  });

  it("does not conflate valid SemVer parsing with compatibility acceptance for prereleases or out-of-range versions", () => {
    const rc = parseSemver("0.6.0-rc.1");
    const nextPre = parseSemver("0.7.0-alpha.1");
    const nextStable = parseSemver("0.7.0");
    expect(rc).not.toBeNull();
    expect(nextPre).not.toBeNull();
    expect(nextStable).not.toBeNull();
    expect(compareSemver(rc!, parseSemver("0.6.0")!)).toBeLessThan(0);

    // Valid SemVer strings MUST NOT pass stable >=0.6.0 <0.7.0 implicitly
    expect(assessExperimentEngineCompatibility({ engineCompatibility: ">=0.6.0 <0.7.0" }, "0.6.0-rc.1").compatible).toBe(false);
    expect(assessExperimentEngineCompatibility({ engineCompatibility: ">=0.6.0 <0.7.0" }, "0.7.0-alpha.1").compatible).toBe(false);
    // Out-of-range active ceiling >=0.8.0 <0.9.0 rejects 0.9.0 and prereleases; v0.7.0 range triggers legacy rung on 0.8.0
    expect(assessExperimentEngineCompatibility({ engineCompatibility: ">=0.8.0 <0.9.0" }, "0.9.0").compatible).toBe(false);
    const v070LegacyOn080 = assessExperimentEngineCompatibility({ engineCompatibility: ">=0.7.0 <0.8.0" }, "0.8.0");
    expect(v070LegacyOn080.compatible).toBe(true);
    expect(v070LegacyOn080.legacyGenesisRange).toBe(true);
    expect(v070LegacyOn080.exactRuntimeMatch).toBe(false);
    expect(v070LegacyOn080.advisoryNotice).toContain("v0.7.0");
    const v060LegacyOn070 = assessExperimentEngineCompatibility({ engineCompatibility: ">=0.6.0 <0.7.0" }, "0.7.0");
    expect(v060LegacyOn070.compatible).toBe(true);
    expect(v060LegacyOn070.legacyGenesisRange).toBe(true);
    expect(v060LegacyOn070.exactRuntimeMatch).toBe(false);
    expect(v060LegacyOn070.advisoryNotice).toContain("v0.6.0");

    // Explicit prerelease comparator opts in cleanly for the same major.minor.patch tuple
    const optIn = assessExperimentEngineCompatibility(
      { engineCompatibility: ">=0.6.0-rc.1 <0.7.0" },
      "0.6.0-rc.1"
    );
    expect(optIn.compatible).toBe(true);
    expect(optIn.exactRuntimeMatch).toBe(true);
    expect(
      assessExperimentEngineCompatibility({ engineCompatibility: ">=0.6.0-rc.1 <0.7.0" }, "0.6.0-alpha.2").compatible
    ).toBe(false);
  });

  it("rejects malformed SemVer strings and leading-zero identifiers", () => {
    for (const invalid of ["01.6.0", "0.06.0", "0.6", "v0.6.0", "0.6.0-", "0.6.0+", "0.6.0-01", "0.6.0+bad..1", ""]) {
      expect(parseSemver(invalid)).toBeNull();
      expect(assessExperimentEngineCompatibility({ engineCompatibility: ">=0.6.0 <0.7.0" }, invalid).compatible).toBe(
        false
      );
    }
  });
});
