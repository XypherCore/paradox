import { describe, expect, it } from "vitest";
import { METRICS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/metrics scaffold", () => {
  it("resolves @paradox/trace dependency", () => {
    expect(METRICS_PACKAGE_INFO.traceVersion).toBe("0.1.0");
  });
});
