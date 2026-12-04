import { describe, expect, it } from "vitest";
import { FAULTS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/faults scaffold", () => {
  it("exports faults package metadata", () => {
    expect(FAULTS_PACKAGE_INFO.version).toBe("0.4.0");
  });
});
