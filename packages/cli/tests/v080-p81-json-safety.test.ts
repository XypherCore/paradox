import { describe, expect, it } from "vitest";
import { EXIT_CODES } from "../src/exit-codes-core.js";
import { safeParseCliJson } from "../src/safe-json.js";

describe("v0.8.0 P8.1 CLI safeParseCliJson hardening (H-10, R-01)", () => {
  it("rejects prototype pollution keys, excessive depth, and empty-object bombs with Exit 5", () => {
    for (const payload of [
      '{"__proto__":{"polluted":true}}',
      '{"a":{"constructor":{"x":1}}}',
      '{"prototype":1}',
      `${"[".repeat(33)}1${"]".repeat(33)}`,
      `[${"{},".repeat(120_000)}{}]`
    ]) {
      let caught: { exitCode?: number; code?: string } | null = null;
      try {
        safeParseCliJson(payload, "test input", 2_097_152);
      } catch (err) {
        caught = err as { exitCode?: number; code?: string };
      }
      expect(caught?.exitCode).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
      expect(caught?.code).toBe("INVALID_JSON");
    }
  });

  it("accepts valid nested JSON up to depth 32 and ignores braces inside strings", () => {
    const valid = safeParseCliJson('{"note":"{{{[[[__proto__","ok":true}', "test", 4096);
    expect(valid).toEqual({ note: "{{{[[[__proto__", ok: true });
    expect(() => safeParseCliJson(`${"[".repeat(32)}1${"]".repeat(32)}`, "depth32", 4096)).not.toThrow();
  });
});
