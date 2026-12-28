import { describe, expect, it } from "vitest";
import { ParadoxError, canonicalStringify, deepCloneJson } from "../src/index.js";

describe("v0.8.0 P8.1 canonicalStringify & deepCloneJson hardening (H-11, object audit)", () => {
  it("rejects circular references and excessive nesting depth in canonicalStringify with ParadoxError", () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => canonicalStringify(cyc)).toThrowError(ParadoxError);

    let deep: unknown = { v: 1 };
    for (let i = 0; i < 40; i += 1) {
      deep = { a: deep };
    }
    expect(() => canonicalStringify(deep)).toThrowError(ParadoxError);
  });

  it("still serializes shared non-cyclic sibling objects deterministically", () => {
    const shared = { b: 2, a: 1 };
    expect(canonicalStringify([shared, shared])).toBe('[{"a":1,"b":2},{"a":1,"b":2}]');
  });

  it("rejects non-plain objects and wraps throwing getters as ParadoxError in deepCloneJson", () => {
    expect(() => deepCloneJson(new Date())).toThrowError(ParadoxError);
    expect(() => deepCloneJson(new Map([["a", 1]]))).toThrowError(ParadoxError);
    expect(() => deepCloneJson(new Set([1]))).toThrowError(ParadoxError);

    const badGetter = Object.defineProperty({}, "boom", {
      enumerable: true,
      get() {
        throw new Error("getter failure");
      }
    });
    expect(() => deepCloneJson(badGetter)).toThrowError(ParadoxError);
  });

  it("accepts null-prototype plain objects and preserves JSON array/number semantics", () => {
    const nullProto = Object.assign(Object.create(null) as Record<string, unknown>, { x: 1, z: -0 });
    const cloned = deepCloneJson(nullProto);
    expect(cloned).toEqual({ x: 1, z: -0 });
    // Sparse array serializes holes cleanly as undefined -> null in canonicalStringify
    // eslint-disable-next-line no-sparse-arrays
    expect(canonicalStringify([1, , 3])).toBe("[1,null,3]");
  });
});
