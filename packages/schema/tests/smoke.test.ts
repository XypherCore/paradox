import { describe, expect, it } from "vitest";
import { SCHEMA_PACKAGE_INFO, SCHEMA_VERSION_SMOKE } from "../src/index.js";

describe("@paradox/schema scaffold", () => {
  it("resolves zod v4 and core dependency", () => {
    expect(SCHEMA_VERSION_SMOKE.parse("1.0.0")).toBe("1.0.0");
    expect(SCHEMA_PACKAGE_INFO.coreVersion).toBe("0.1.0");
  });
});
