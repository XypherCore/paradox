import { describe, expect, it } from "vitest";
import { RESILIENCE_MODEL_DOCS, RESILIENCE_PACKAGE_INFO } from "../src/index.js";

describe("@paradox/resilience smoke & docs", () => {
  it("exports package metadata at v0.4.0 with zero external dependencies", () => {
    expect(RESILIENCE_PACKAGE_INFO).toEqual({
      packageName: "@paradox/resilience",
      version: "0.4.0",
      zeroExternalDependencies: true
    });
    expect(RESILIENCE_MODEL_DOCS.length).toBeGreaterThanOrEqual(6);
    expect(RESILIENCE_MODEL_DOCS.map((d) => d.id)).toEqual(
      expect.arrayContaining([
        "message_queue",
        "retry_policy",
        "circuit_breaker",
        "token_bucket",
        "idempotency_cache",
        "clock_skew_and_disk"
      ])
    );
  });
});
