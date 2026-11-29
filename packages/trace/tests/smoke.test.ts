import { describe, expect, it } from "vitest";
import { TRACE_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/trace scaffold", () => {
  it("exports trace package metadata", () => {
    expect(TRACE_PACKAGE_INFO.version).toBe("0.1.0");
  });
});
