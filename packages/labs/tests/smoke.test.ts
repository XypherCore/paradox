import { describe, expect, it } from "vitest";
import { LABS_PACKAGE_INFO, REFERENCE_LABS } from "../src/index.js";

describe("@paradox/labs scaffold", () => {
  it("exports all 19 reference labs", () => {
    expect(LABS_PACKAGE_INFO.version).toBe("0.5.0");
    expect(REFERENCE_LABS).toHaveLength(19);
  });
});
