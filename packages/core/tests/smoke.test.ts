import { describe, expect, it } from "vitest";
import { CORE_BOUNDARY, PARADOX_CORE_VERSION } from "../src/index.js";

describe("@paradox/core scaffold", () => {
  it("exports baseline boundary metadata", () => {
    expect(PARADOX_CORE_VERSION).toBe("0.1.0");
    expect(CORE_BOUNDARY.zeroDependencies).toBe(true);
  });
});
