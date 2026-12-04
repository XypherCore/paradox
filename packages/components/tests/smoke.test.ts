import { describe, expect, it } from "vitest";
import { COMPONENT_MODEL_DOCS, COMPONENTS_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/components scaffold", () => {
  it("exports package info and model documentation for all 5 core components", () => {
    expect(COMPONENTS_PACKAGE_INFO.version).toBe("0.3.0");
    expect(COMPONENT_MODEL_DOCS.map((d) => d.kind)).toEqual([
      "client",
      "load_balancer",
      "app_server",
      "database",
      "network_link"
    ]);
  });
});
