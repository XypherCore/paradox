import { describe, expect, it } from "vitest";
import {
  ENGINE_VERSION,
  SDK_VERSION,
  SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS
} from "@paradox/sdk";
import {
  CLI_VERSION_META,
  ENGINE_VERSION_META,
  SDK_VERSION_META,
  SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS_META
} from "../src/version-meta.js";

describe("v0.7.0 P7.4 CLI zero-import version metadata parity (M-04)", () => {
  it("matches @paradox/sdk version constants exactly", () => {
    expect(CLI_VERSION_META).toBe(SDK_VERSION);
    expect(SDK_VERSION_META).toBe(SDK_VERSION);
    expect(ENGINE_VERSION_META).toBe(ENGINE_VERSION);
    expect([...SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS_META]).toEqual([
      ...SUPPORTED_EXPERIMENT_SCHEMA_VERSIONS
    ]);
  });
});
