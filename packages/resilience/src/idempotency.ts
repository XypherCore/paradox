import { ParadoxError, assertSafeJsonStructure, deepCloneJson, msToUs } from "@paradox/core";
import { RESILIENCE_LIMIT_CEILINGS } from "./resource-budgets.js";

export type IdempotencyInFlightPolicy = "REJECT_IN_FLIGHT_409" | "COALESCE_WAITERS";
export type IdempotencyDurability = "PERSISTENT" | "VOLATILE";

export interface IdempotencyCacheConfig {
  readonly enabled: boolean;
  readonly ttlMs: number;
  readonly maxEntries: number;
  readonly inFlightPolicy?: IdempotencyInFlightPolicy | undefined;
  readonly durability?: IdempotencyDurability | undefined;
  readonly maxWaitersPerKey?: number | undefined;
}

export interface IdempotencyWaiter {
  readonly waiterRequestId: string;
  readonly attemptTag: string;
  readonly replyToNodeId?: string | undefined;
}

export interface IdempotencyEntry {
  readonly key: string;
  readonly fingerprint: string;
  readonly state: "IN_FLIGHT" | "COMMITTED";
  readonly ownerAttemptTag: string;
  readonly createdAtLocalUs: number;
  readonly committedAtLocalUs: number | null;
  readonly response: unknown;
  readonly waiters: IdempotencyWaiter[];
}

export type IdempotencyBeginResult =
  | { readonly status: "BYPASSED" }
  | { readonly status: "ACQUIRED_NEW" }
  | {
      readonly status: "REPLAY_COMMITTED";
      readonly cachedResponse: unknown;
      readonly committedAtLocalUs: number;
    }
  | {
      readonly status: "COALESCED_IN_FLIGHT";
      readonly ownerAttemptTag: string;
    }
  | {
      readonly status: "REJECTED_IN_FLIGHT";
      readonly failureReason: "IDEMPOTENCY_IN_FLIGHT_409";
      readonly ownerAttemptTag: string;
    }
  | {
      readonly status: "FINGERPRINT_CONFLICT";
      readonly failureReason: "IDEMPOTENCY_CONFLICT_409";
      readonly existingState: "IN_FLIGHT" | "COMMITTED";
    }
  | {
      readonly status: "CAPACITY_EXCEEDED";
      readonly failureReason: "IDEMPOTENCY_CAPACITY_EXCEEDED";
    };

export interface IdempotencyCacheSnapshot {
  readonly config: {
    readonly enabled: boolean;
    readonly ttlMs: number;
    readonly maxEntries: number;
    readonly inFlightPolicy: IdempotencyInFlightPolicy;
    readonly durability: IdempotencyDurability;
    readonly maxWaitersPerKey: number;
  };
  readonly entries: readonly IdempotencyEntry[];
  readonly replaysServed: number;
  readonly inFlightCoalesced: number;
  readonly inFlightRejected: number;
  readonly fingerprintConflicts: number;
  readonly evictions: number;
  readonly expiredCount: number;
  readonly entriesLostOnCrash: number;
}

function validateIdempotencyConfig(cfg: IdempotencyCacheConfig): {
  enabled: boolean;
  ttlMs: number;
  maxEntries: number;
  inFlightPolicy: IdempotencyInFlightPolicy;
  durability: IdempotencyDurability;
  maxWaitersPerKey: number;
} {
  if (!Number.isFinite(cfg.ttlMs) || cfg.ttlMs <= 0) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "IdempotencyCache ttlMs must be > 0");
  }
  if (
    !Number.isInteger(cfg.maxEntries) ||
    cfg.maxEntries < 1 ||
    cfg.maxEntries > RESILIENCE_LIMIT_CEILINGS.maxIdempotencyEntriesPerNode
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `IdempotencyCache maxEntries must be an integer in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxIdempotencyEntriesPerNode)}]`
    );
  }
  const maxWaitersPerKey = cfg.maxWaitersPerKey ?? 64;
  if (!Number.isInteger(maxWaitersPerKey) || maxWaitersPerKey < 1 || maxWaitersPerKey > 1024) {
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "IdempotencyCache maxWaitersPerKey must be in [1, 1024]");
  }
  return {
    enabled: cfg.enabled,
    ttlMs: cfg.ttlMs,
    maxEntries: cfg.maxEntries,
    inFlightPolicy: cfg.inFlightPolicy ?? "COALESCE_WAITERS",
    durability: cfg.durability ?? "PERSISTENT",
    maxWaitersPerKey
  };
}

/**
 * Bounded deterministic idempotency cache with:
 * - Concurrent IN_FLIGHT duplicate protection (coalesced waiters or explicit 409)
 * - Request fingerprint verification against reused keys
 * - Local-clock TTL expiration (exposing clock-skew premature eviction risks)
 * - Atomic mutation/cache settlement & crash durability separation
 */
export class BoundedIdempotencyCache {
  private config: ReturnType<typeof validateIdempotencyConfig>;
  private ttlUs: number;
  private entries = new Map<string, IdempotencyEntry>();
  private replaysServed = 0;
  private inFlightCoalesced = 0;
  private inFlightRejected = 0;
  private fingerprintConflicts = 0;
  private evictions = 0;
  private expiredCount = 0;
  private entriesLostOnCrash = 0;

  public constructor(config: IdempotencyCacheConfig) {
    this.config = validateIdempotencyConfig(config);
    this.ttlUs = msToUs(this.config.ttlMs);
  }

  private isExpired(entry: IdempotencyEntry, localNowUs: number): boolean {
    // Only committed entries expire by TTL; in-flight locks must resolve via commit, abort, or crash recovery.
    if (entry.state !== "COMMITTED" || entry.committedAtLocalUs === null) {
      return false;
    }
    return localNowUs - entry.committedAtLocalUs >= this.ttlUs;
  }

  private evictOldestCommittedIfFull(): boolean {
    if (this.entries.size < this.config.maxEntries) {
      return true;
    }
    for (const [k, v] of this.entries) {
      if (v.state === "COMMITTED") {
        this.entries.delete(k);
        this.evictions += 1;
        return true;
      }
    }
    return false;
  }

  public size(): number {
    return this.entries.size;
  }

  public getStats(): {
    readonly entriesCount: number;
    readonly replaysServed: number;
    readonly inFlightCoalesced: number;
    readonly inFlightRejected: number;
    readonly fingerprintConflicts: number;
    readonly evictions: number;
    readonly expiredCount: number;
    readonly entriesLostOnCrash: number;
  } {
    return {
      entriesCount: this.entries.size,
      replaysServed: this.replaysServed,
      inFlightCoalesced: this.inFlightCoalesced,
      inFlightRejected: this.inFlightRejected,
      fingerprintConflicts: this.fingerprintConflicts,
      evictions: this.evictions,
      expiredCount: this.expiredCount,
      entriesLostOnCrash: this.entriesLostOnCrash
    };
  }

  /**
   * Checks key/fingerprint status atomically and acquires an IN_FLIGHT slot when novel.
   */
  public beginOrLookup(input: {
    readonly key: string;
    readonly fingerprint: string;
    readonly attemptTag: string;
    readonly waiterRequestId?: string | undefined;
    readonly waiterReplyToNodeId?: string | undefined;
    readonly localNowUs: number;
  }): IdempotencyBeginResult {
    if (!this.config.enabled) {
      return { status: "BYPASSED" };
    }

    const existing = this.entries.get(input.key);
    if (existing) {
      if (this.isExpired(existing, input.localNowUs)) {
        this.entries.delete(input.key);
        this.expiredCount += 1;
      } else {
        if (existing.fingerprint !== input.fingerprint) {
          this.fingerprintConflicts += 1;
          return {
            status: "FINGERPRINT_CONFLICT",
            failureReason: "IDEMPOTENCY_CONFLICT_409",
            existingState: existing.state
          };
        }
        if (existing.state === "IN_FLIGHT") {
          if (
            this.config.inFlightPolicy === "COALESCE_WAITERS" &&
            input.waiterRequestId !== undefined &&
            existing.waiters.length < this.config.maxWaitersPerKey
          ) {
            existing.waiters.push({
              waiterRequestId: input.waiterRequestId,
              attemptTag: input.attemptTag,
              ...(input.waiterReplyToNodeId !== undefined
                ? { replyToNodeId: input.waiterReplyToNodeId }
                : {})
            });
            this.inFlightCoalesced += 1;
            return {
              status: "COALESCED_IN_FLIGHT",
              ownerAttemptTag: existing.ownerAttemptTag
            };
          }
          this.inFlightRejected += 1;
          return {
            status: "REJECTED_IN_FLIGHT",
            failureReason: "IDEMPOTENCY_IN_FLIGHT_409",
            ownerAttemptTag: existing.ownerAttemptTag
          };
        }

        // Refresh LRU order cleanly on hit
        this.entries.delete(input.key);
        this.entries.set(input.key, existing);
        this.replaysServed += 1;
        return {
          status: "REPLAY_COMMITTED",
          cachedResponse: deepCloneJson(existing.response),
          committedAtLocalUs: existing.committedAtLocalUs ?? existing.createdAtLocalUs
        };
      }
    }

    if (!this.evictOldestCommittedIfFull()) {
      return {
        status: "CAPACITY_EXCEEDED",
        failureReason: "IDEMPOTENCY_CAPACITY_EXCEEDED"
      };
    }

    this.entries.set(input.key, {
      key: input.key,
      fingerprint: input.fingerprint,
      state: "IN_FLIGHT",
      ownerAttemptTag: input.attemptTag,
      createdAtLocalUs: input.localNowUs,
      committedAtLocalUs: null,
      response: null,
      waiters: []
    });
    return { status: "ACQUIRED_NEW" };
  }

  public hasReservation(key: string, fingerprint: string): boolean {
    const existing = this.entries.get(key);
    return existing !== undefined && existing.fingerprint === fingerprint;
  }

  /**
   * Re-acquires a persistent IN_FLIGHT lock after durable log crash recovery for an item
   * that survived on disk while awaiting consumer acknowledgment.
   */
  public ensureInFlightAfterRecovery(
    key: string,
    fingerprint: string,
    attemptTag: string,
    localNowUs: number
  ): boolean {
    if (!this.config.enabled || this.config.durability !== "PERSISTENT") {
      return false;
    }
    const existing = this.entries.get(key);
    if (existing) {
      return existing.fingerprint === fingerprint;
    }
    if (!this.evictOldestCommittedIfFull()) {
      return false;
    }
    this.entries.set(key, {
      key,
      fingerprint,
      state: "IN_FLIGHT",
      ownerAttemptTag: attemptTag,
      createdAtLocalUs: localNowUs,
      committedAtLocalUs: null,
      response: null,
      waiters: []
    });
    return true;
  }

  /**
   * Atomically settles an IN_FLIGHT mutation as COMMITTED and returns any coalesced waiters.
   */
  public commit(
    key: string,
    fingerprint: string,
    response: unknown,
    localNowUs: number
  ): readonly IdempotencyWaiter[] {
    const existing = this.entries.get(key);
    if (!existing || existing.fingerprint !== fingerprint) {
      throw new ParadoxError(
        "INVALID_STATE",
        `Cannot commit idempotency key "${key}" without matching IN_FLIGHT reservation`
      );
    }
    const waiters = [...existing.waiters];
    this.entries.set(key, {
      ...existing,
      state: "COMMITTED",
      committedAtLocalUs: localNowUs,
      response: deepCloneJson(response),
      waiters: []
    });
    return waiters;
  }

  /**
   * Releases an IN_FLIGHT reservation when storage write failed atomically before mutating durable state,
   * returning any coalesced waiters so callers fail identically and retries can re-acquire cleanly.
   */
  public abortInFlight(key: string, fingerprint: string): readonly IdempotencyWaiter[] {
    const existing = this.entries.get(key);
    if (!existing || existing.state !== "IN_FLIGHT" || existing.fingerprint !== fingerprint) {
      return [];
    }
    const waiters = [...existing.waiters];
    this.entries.delete(key);
    return waiters;
  }

  /**
   * Handles node crash semantics:
   * - VOLATILE loses all committed & in-flight entries
   * - PERSISTENT retains COMMITTED results while clearing stranded IN_FLIGHT locks
   */
  public onNodeCrash(): {
    readonly clearedInFlightWaiters: readonly IdempotencyWaiter[];
    readonly clearedCommittedCount: number;
  } {
    const clearedWaiters: IdempotencyWaiter[] = [];
    let clearedCommitted = 0;

    if (this.config.durability === "VOLATILE") {
      for (const entry of this.entries.values()) {
        if (entry.state === "COMMITTED") {
          clearedCommitted += 1;
        }
        clearedWaiters.push(...entry.waiters);
      }
      this.entriesLostOnCrash += this.entries.size;
      this.entries.clear();
      return { clearedInFlightWaiters: clearedWaiters, clearedCommittedCount: clearedCommitted };
    }

    for (const [k, entry] of this.entries.entries()) {
      if (entry.state === "IN_FLIGHT") {
        clearedWaiters.push(...entry.waiters);
        this.entries.delete(k);
        this.entriesLostOnCrash += 1;
      }
    }
    return { clearedInFlightWaiters: clearedWaiters, clearedCommittedCount: 0 };
  }

  public updateConfig(nextConfig: IdempotencyCacheConfig): void {
    const validated = validateIdempotencyConfig(nextConfig);
    this.config = validated;
    this.ttlUs = msToUs(validated.ttlMs);
    while (this.entries.size > this.config.maxEntries) {
      if (!this.evictOldestCommittedIfFull()) break;
    }
  }

  public snapshot(): IdempotencyCacheSnapshot {
    return {
      config: { ...this.config },
      entries: [...this.entries.values()].map((e) => ({
        ...e,
        response: deepCloneJson(e.response),
        waiters: e.waiters.map((w) => ({ ...w }))
      })),
      replaysServed: this.replaysServed,
      inFlightCoalesced: this.inFlightCoalesced,
      inFlightRejected: this.inFlightRejected,
      fingerprintConflicts: this.fingerprintConflicts,
      evictions: this.evictions,
      expiredCount: this.expiredCount,
      entriesLostOnCrash: this.entriesLostOnCrash
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<IdempotencyCacheSnapshot>;
    if (
      !snap.config ||
      !Array.isArray(snap.entries) ||
      typeof snap.replaysServed !== "number" ||
      typeof snap.inFlightCoalesced !== "number" ||
      typeof snap.inFlightRejected !== "number" ||
      typeof snap.fingerprintConflicts !== "number" ||
      typeof snap.evictions !== "number" ||
      typeof snap.expiredCount !== "number" ||
      typeof snap.entriesLostOnCrash !== "number"
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted IdempotencyCacheSnapshot");
    }
    const validated = validateIdempotencyConfig(snap.config);
    this.config = validated;
    this.ttlUs = msToUs(validated.ttlMs);
    this.entries = new Map();
    const rawEntries: readonly unknown[] = snap.entries;
    for (const rawItem of rawEntries) {
      if (!rawItem || typeof rawItem !== "object" || Array.isArray(rawItem)) {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted IdempotencyEntry");
      }
      const item = rawItem as Partial<IdempotencyEntry>;
      if (
        typeof item.key !== "string" ||
        typeof item.fingerprint !== "string" ||
        (item.state !== "IN_FLIGHT" && item.state !== "COMMITTED") ||
        typeof item.ownerAttemptTag !== "string" ||
        typeof item.createdAtLocalUs !== "number" ||
        !Array.isArray(item.waiters)
      ) {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted IdempotencyEntry fields");
      }
      const waitersList: IdempotencyWaiter[] = [];
      for (const rawWaiter of item.waiters as readonly unknown[]) {
        if (!rawWaiter || typeof rawWaiter !== "object" || Array.isArray(rawWaiter)) {
          throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted IdempotencyWaiter");
        }
        const w = rawWaiter as Partial<IdempotencyWaiter>;
        if (typeof w.waiterRequestId !== "string" || typeof w.attemptTag !== "string") {
          throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted IdempotencyWaiter fields");
        }
        waitersList.push({
          waiterRequestId: w.waiterRequestId,
          attemptTag: w.attemptTag,
          ...(typeof w.replyToNodeId === "string" ? { replyToNodeId: w.replyToNodeId } : {})
        });
      }
      this.entries.set(item.key, {
        key: item.key,
        fingerprint: item.fingerprint,
        state: item.state,
        ownerAttemptTag: item.ownerAttemptTag,
        createdAtLocalUs: item.createdAtLocalUs,
        committedAtLocalUs: item.committedAtLocalUs ?? null,
        response: deepCloneJson(item.response),
        waiters: waitersList
      });
    }
    this.replaysServed = snap.replaysServed;
    this.inFlightCoalesced = snap.inFlightCoalesced;
    this.inFlightRejected = snap.inFlightRejected;
    this.fingerprintConflicts = snap.fingerprintConflicts;
    this.evictions = snap.evictions;
    this.expiredCount = snap.expiredCount;
    this.entriesLostOnCrash = snap.entriesLostOnCrash;
  }
}
