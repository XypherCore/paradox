import type { CooperativeSignal, CooperativeYieldScheduler } from "./types.js";

/**
 * Environment-neutral macrotask yield adapter (zero DOM or @types/node dependencies).
 * Uses MessageChannel when available (avoids nested timer clamping in browser/worker event loops)
 * and falls back cleanly to setTimeout(..., 0) on Node.js >=22.12 and generic runtimes.
 */
export function createMacrotaskYieldScheduler(): CooperativeYieldScheduler {
  return {
    yieldSlice(signal?: CooperativeSignal): Promise<void> {
      if (signal?.aborted) {
        return Promise.resolve();
      }
      const g = globalThis as unknown as {
        readonly MessageChannel?: new () => {
          readonly port1: { onmessage: (() => void) | null; close?(): void };
          readonly port2: { postMessage(value: unknown): void; close?(): void };
        };
        readonly setTimeout?: (fn: () => void, ms?: number) => unknown;
      };

      if (typeof g.MessageChannel === "function") {
        return new Promise<void>((resolve) => {
          const channel = new g.MessageChannel!();
          channel.port1.onmessage = () => {
            channel.port1.onmessage = null;
            channel.port1.close?.();
            channel.port2.close?.();
            resolve();
          };
          channel.port2.postMessage(undefined);
        });
      }

      if (typeof g.setTimeout === "function") {
        return new Promise<void>((resolve) => {
          g.setTimeout!(() => {
            resolve();
          }, 0);
        });
      }

      return Promise.resolve();
    }
  };
}

/**
 * Resolves an observational wall-clock timer strictly for host slicing telemetry and wall-timeout enforcement.
 * NEVER touches simulation SimTimeUs or PRNG state.
 */
export function resolveHostNowMs(customNowMs?: () => number): () => number {
  if (customNowMs) {
    return customNowMs;
  }
  const perf = (
    globalThis as unknown as {
      readonly performance?: { readonly now?: () => number };
    }
  ).performance;
  if (typeof perf?.now === "function") {
    return () => perf.now!();
  }
  return () => Date.now();
}

export function detectRuntimeKind(): "node" | "web-worker" | "browser" | "unknown" {
  const g = globalThis as unknown as {
    readonly process?: { readonly versions?: { readonly node?: unknown } };
    readonly WorkerGlobalScope?: unknown;
    readonly document?: unknown;
  };
  if (typeof g.process?.versions?.node === "string") {
    return "node";
  }
  if (typeof g.WorkerGlobalScope !== "undefined") {
    return "web-worker";
  }
  if (typeof g.document !== "undefined") {
    return "browser";
  }
  return "unknown";
}
