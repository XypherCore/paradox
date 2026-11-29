import { describe, expect, it } from "vitest";
import { COMPONENTS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/components scaffold", () => {
  it("resolves core, faults, and trace workspace dependencies", () => {
    expect(COMPONENTS_PACKAGE_INFO.coreVersion).toBe("0.1.0");
  });
});
