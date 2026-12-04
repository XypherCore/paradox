import { describe, expect, it } from "vitest";
import { METRICS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/metrics scaffold", () => {
  it("exports metrics package metadata", () => {
    expect(METRICS_PACKAGE_INFO.version).toBe("0.3.0");
  });
});
