import { describe, expect, it } from "vitest";
import { PARADOX_CORE_VERSION } from "@paradox/core";

describe("@paradox/studio scaffold", () => {
  it("resolves workspace core version", () => {
    expect(PARADOX_CORE_VERSION).toBe("0.1.0");
  });
});
