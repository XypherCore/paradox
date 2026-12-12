import { describe, expect, it } from "vitest";
import { EXPERIMENT_SCHEMA_VERSION, SCHEMA_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/schema scaffold", () => {
  it("exports schema version and package metadata", () => {
    expect(EXPERIMENT_SCHEMA_VERSION).toBe("1.0.0");
    expect(SCHEMA_PACKAGE_INFO.version).toBe("0.5.0");
  });
});
