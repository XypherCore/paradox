import { describe, expect, it } from "vitest";
import { FAULTS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/faults scaffold", () => {
  it("resolves @paradox/core dependency", () => {
    expect(FAULTS_PACKAGE_INFO.coreVersion).toBe("0.1.0");
  });
});
