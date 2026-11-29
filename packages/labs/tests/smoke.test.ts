import { describe, expect, it } from "vitest";
import { LABS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/labs scaffold", () => {
  it("resolves schema workspace dependency", () => {
    expect(LABS_PACKAGE_INFO.schemaPackage).toBe("@paradox/schema");
  });
});
