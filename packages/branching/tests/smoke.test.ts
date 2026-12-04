import { describe, expect, it } from "vitest";
import { BRANCHING_LIMITS, BRANCHING_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/branching scaffold", () => {
  it("exports package metadata and safety ceilings", () => {
    expect(BRANCHING_PACKAGE_INFO.packageName).toBe("@paradox/branching");
    expect(BRANCHING_PACKAGE_INFO.version).toBe("0.4.0");
    expect(BRANCHING_LIMITS.maxAutoCheckpointsPerBranch).toBe(20);
    expect(BRANCHING_LIMITS.maxSnapshotJsonBytes).toBe(8_388_608);
  });
});
