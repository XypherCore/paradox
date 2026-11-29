import { describe, expect, it } from "vitest";
import { TRACE_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/trace scaffold", () => {
  it("resolves @paradox/core workspace dependency", () => {
    expect(TRACE_PACKAGE_INFO.coreVersion).toBe("0.1.0");
  });
});
