import { describe, expect, it } from "vitest";
import { CORE_BOUNDARY, PARADOX_CORE_VERSION, PARADOX_SNAPSHOT_FORMAT_VERSION } from "../src/index.js";

describe("@paradox/core scaffold", () => {
  it("exports baseline boundary metadata", () => {
    expect(PARADOX_CORE_VERSION).toBe("0.4.0");
    expect(PARADOX_SNAPSHOT_FORMAT_VERSION).toBe(2);
    expect(CORE_BOUNDARY.zeroDependencies).toBe(true);
  });
});
