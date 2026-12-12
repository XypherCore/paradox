import {
  ParadoxError,
  assertSafeJsonStructure,
  deepCloneJson,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import { RESILIENCE_LIMIT_CEILINGS } from "./resource-budgets.js";

export const RESILIENCE_MONITOR_ID = "__paradox_resilience_monitor__" as const;

export interface ResilienceCountersSummary {
  // Logical request conservation & end-to-end client outcome
  readonly logicalRequestsStarted: number;
  readonly logicalRequestsSucceeded: number;
  readonly logicalRequestsFailed: number;
  readonly logicalRetriesSuppressedForSafety: number;

  // Transport-level retry amplification
  readonly totalTransportAttempts: number;
  readonly retryAttemptsSent: number;
  readonly retrySuccesses: number;
  readonly retriesSuppressedByBudget: number;
  readonly staleAttemptResponsesIgnored: number;

  // Broker acceptance vs consumer execution separation
  readonly brokerAccepted: number;
  readonly brokerRejectedFull: number;
  readonly brokerEvictedOverflow: number;
  readonly consumerDeliveriesDispatched: number;
  readonly consumerExecutionsSucceeded: number;
  readonly consumerExecutionsNacked: number;
  readonly brokerStaleAcksIgnored: number;
  readonly dlqMovedTotal: number;
  readonly dlqDroppedOrEvicted: number;
  readonly queueMessagesLostOnCrash: number;

  // Idempotency & duplicate write safety audit (explicit bounded truncation disclosure)
  readonly idempotentReplaysServed: number;
  readonly idempotentInFlightCoalesced: number;
  readonly idempotentInFlightRejected: number;
  readonly idempotencyFingerprintConflicts: number;
  readonly idempotencyCacheEvictions: number;
  readonly duplicateMutationsExecuted: number;
  readonly writeAuditTruncated: boolean;
  readonly writeAuditEvictedCount: number;
  readonly writeAuditMaxEntries: number;

  // Circuit breakers & rate limiters
  readonly circuitBreakerRejections: number;
  readonly circuitBreakerTransitions: number;
  readonly circuitBreakerStaleOutcomesIgnored: number;
  readonly rateLimitAllowed: number;
  readonly rateLimitRejected: number;
  readonly rateLimitQueued: number;

  // Clock skew & disk fault telemetry
  readonly clockSkewEvents: number;
  readonly clockSkewTimersRescheduled: number;
  readonly clockSkewAnomalies: number;
  readonly diskSlowIoOps: number;
  readonly diskSlowAddedLatencyTotalUs: number;
  readonly diskIoErrors: number;
  readonly diskWalFlushFailures: number;
}

export interface ResilienceMonitorSnapshot {
  readonly counters: ResilienceCountersSummary;
  readonly writeAuditEntries: readonly (readonly [string, number])[];
}

export interface ResilienceMonitorOptions {
  readonly maxAuditWriteKeys?: number | undefined;
}

/**
 * Deterministic cross-component resilience monitor separating logical request completion,
 * transport attempts, broker enqueue acceptance, consumer execution, and bounded duplicate-write auditing.
 */
export class ResilienceMonitor implements SimulationComponent {
  public readonly id = RESILIENCE_MONITOR_ID;
  public readonly kind = "resilience_monitor";
  private readonly maxAuditWriteKeys: number;
  private counters: ResilienceCountersSummary;
  private writeAuditCounts = new Map<string, number>();

  public constructor(options: ResilienceMonitorOptions = {}) {
    const cap = options.maxAuditWriteKeys ?? RESILIENCE_LIMIT_CEILINGS.maxAggregateAuditWriteKeys;
    if (
      !Number.isInteger(cap) ||
      cap < 1 ||
      cap > RESILIENCE_LIMIT_CEILINGS.maxAggregateAuditWriteKeys
    ) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `ResilienceMonitor maxAuditWriteKeys must be in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxAggregateAuditWriteKeys)}]`
      );
    }
    this.maxAuditWriteKeys = cap;
    this.counters = this.createEmptyCounters(cap);
  }

  private createEmptyCounters(maxAuditEntries: number): ResilienceCountersSummary {
    return {
      logicalRequestsStarted: 0,
      logicalRequestsSucceeded: 0,
      logicalRequestsFailed: 0,
      logicalRetriesSuppressedForSafety: 0,
      totalTransportAttempts: 0,
      retryAttemptsSent: 0,
      retrySuccesses: 0,
      retriesSuppressedByBudget: 0,
      staleAttemptResponsesIgnored: 0,
      brokerAccepted: 0,
      brokerRejectedFull: 0,
      brokerEvictedOverflow: 0,
      consumerDeliveriesDispatched: 0,
      consumerExecutionsSucceeded: 0,
      consumerExecutionsNacked: 0,
      brokerStaleAcksIgnored: 0,
      dlqMovedTotal: 0,
      dlqDroppedOrEvicted: 0,
      queueMessagesLostOnCrash: 0,
      idempotentReplaysServed: 0,
      idempotentInFlightCoalesced: 0,
      idempotentInFlightRejected: 0,
      idempotencyFingerprintConflicts: 0,
      idempotencyCacheEvictions: 0,
      duplicateMutationsExecuted: 0,
      writeAuditTruncated: false,
      writeAuditEvictedCount: 0,
      writeAuditMaxEntries: maxAuditEntries,
      circuitBreakerRejections: 0,
      circuitBreakerTransitions: 0,
      circuitBreakerStaleOutcomesIgnored: 0,
      rateLimitAllowed: 0,
      rateLimitRejected: 0,
      rateLimitQueued: 0,
      clockSkewEvents: 0,
      clockSkewTimersRescheduled: 0,
      clockSkewAnomalies: 0,
      diskSlowIoOps: 0,
      diskSlowAddedLatencyTotalUs: 0,
      diskIoErrors: 0,
      diskWalFlushFailures: 0
    };
  }

  private bump(
    key: keyof Omit<
      ResilienceCountersSummary,
      "writeAuditTruncated" | "writeAuditMaxEntries"
    >,
    delta: number = 1
  ): void {
    this.counters = {
      ...this.counters,
      [key]: this.counters[key] + delta
    };
  }

  public init(_ctx: SimulationContext): void {}

  public onEvent(_event: SimulationEvent, _ctx: SimulationContext): void {}

  public recordLogicalRequestStarted(): void {
    this.bump("logicalRequestsStarted");
  }

  public recordLogicalRequestOutcome(succeeded: boolean, hadRetries: boolean): void {
    if (succeeded) {
      this.bump("logicalRequestsSucceeded");
      if (hadRetries) this.bump("retrySuccesses");
    } else {
      this.bump("logicalRequestsFailed");
    }
  }

  public recordRetrySuppressedForSafety(): void {
    this.bump("logicalRetriesSuppressedForSafety");
  }

  public recordTransportAttempt(isRetry: boolean): void {
    this.bump("totalTransportAttempts");
    if (isRetry) this.bump("retryAttemptsSent");
  }

  public recordRetrySuppressedByBudget(): void {
    this.bump("retriesSuppressedByBudget");
  }

  public recordStaleAttemptIgnored(): void {
    this.bump("staleAttemptResponsesIgnored");
  }

  public recordBrokerAccepted(): void {
    this.bump("brokerAccepted");
  }

  public recordBrokerRejectedFull(): void {
    this.bump("brokerRejectedFull");
  }

  public recordBrokerEvictedOverflow(): void {
    this.bump("brokerEvictedOverflow");
  }

  public recordConsumerDeliveryDispatched(): void {
    this.bump("consumerDeliveriesDispatched");
  }

  public recordConsumerExecution(ok: boolean): void {
    this.bump(ok ? "consumerExecutionsSucceeded" : "consumerExecutionsNacked");
  }

  public recordBrokerStaleAckIgnored(): void {
    this.bump("brokerStaleAcksIgnored");
  }

  public recordDlqMoved(): void {
    this.bump("dlqMovedTotal");
  }

  public recordDlqDroppedOrEvicted(): void {
    this.bump("dlqDroppedOrEvicted");
  }

  public recordQueueMessagesLostOnCrash(count: number): void {
    if (count > 0) this.bump("queueMessagesLostOnCrash", count);
  }

  public recordIdempotentReplay(): void {
    this.bump("idempotentReplaysServed");
  }

  public recordIdempotentInFlight(mode: "COALESCED" | "REJECTED"): void {
    this.bump(mode === "COALESCED" ? "idempotentInFlightCoalesced" : "idempotentInFlightRejected");
  }

  public recordIdempotencyConflict(): void {
    this.bump("idempotencyFingerprintConflicts");
  }

  public recordIdempotencyEviction(): void {
    this.bump("idempotencyCacheEvictions");
  }

  /**
   * Records a committed downstream mutation keyed by logical requestId for duplicate-write auditing.
   * Bounded to maxAuditWriteKeys with explicit truncation/eviction counter disclosure.
   */
  public recordCommittedLogicalMutation(logicalWriteKey: string): {
    readonly isDuplicateExecution: boolean;
    readonly auditTruncated: boolean;
  } {
    const existingCount = this.writeAuditCounts.get(logicalWriteKey);
    if (existingCount !== undefined) {
      this.writeAuditCounts.delete(logicalWriteKey);
      this.writeAuditCounts.set(logicalWriteKey, existingCount + 1);
      this.bump("duplicateMutationsExecuted");
      return {
        isDuplicateExecution: true,
        auditTruncated: this.counters.writeAuditTruncated
      };
    }

    if (this.writeAuditCounts.size >= this.maxAuditWriteKeys) {
      const oldestKey = this.writeAuditCounts.keys().next().value;
      if (oldestKey !== undefined) {
        this.writeAuditCounts.delete(oldestKey);
        this.counters = {
          ...this.counters,
          writeAuditTruncated: true,
          writeAuditEvictedCount: this.counters.writeAuditEvictedCount + 1
        };
      }
    }

    this.writeAuditCounts.set(logicalWriteKey, 1);
    return {
      isDuplicateExecution: false,
      auditTruncated: this.counters.writeAuditTruncated
    };
  }

  public recordCircuitBreakerRejection(): void {
    this.bump("circuitBreakerRejections");
  }

  public recordCircuitBreakerTransition(): void {
    this.bump("circuitBreakerTransitions");
  }

  public recordCircuitBreakerStaleOutcomeIgnored(): void {
    this.bump("circuitBreakerStaleOutcomesIgnored");
  }

  public recordRateLimitOutcome(outcome: "ALLOWED" | "REJECTED" | "QUEUED"): void {
    if (outcome === "ALLOWED") this.bump("rateLimitAllowed");
    else if (outcome === "REJECTED") this.bump("rateLimitRejected");
    else this.bump("rateLimitQueued");
  }

  public recordClockSkewEvent(rescheduledTimers: number = 0): void {
    this.bump("clockSkewEvents");
    if (rescheduledTimers > 0) this.bump("clockSkewTimersRescheduled", rescheduledTimers);
  }

  public recordClockSkewTimersRescheduled(rescheduledTimers: number): void {
    if (rescheduledTimers > 0) this.bump("clockSkewTimersRescheduled", rescheduledTimers);
  }

  public recordClockSkewAnomaly(): void {
    this.bump("clockSkewAnomalies");
  }

  public recordDiskSlowIo(addedLatencyUs: number): void {
    this.bump("diskSlowIoOps");
    if (addedLatencyUs > 0) this.bump("diskSlowAddedLatencyTotalUs", addedLatencyUs);
  }

  public recordDiskIoError(): void {
    this.bump("diskIoErrors");
  }

  public recordDiskWalFlushFailure(): void {
    this.bump("diskWalFlushFailures");
  }

  public getSummary(): ResilienceCountersSummary {
    return { ...this.counters };
  }

  public snapshot(): ResilienceMonitorSnapshot {
    return {
      counters: { ...this.counters },
      writeAuditEntries: [...this.writeAuditCounts.entries()]
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<ResilienceMonitorSnapshot>;
    if (!snap.counters || !Array.isArray(snap.writeAuditEntries)) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted ResilienceMonitorSnapshot");
    }
    if (snap.writeAuditEntries.length > this.maxAuditWriteKeys) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "ResilienceMonitor audit log exceeds cap");
    }
    this.counters = deepCloneJson(snap.counters);
    this.writeAuditCounts = new Map();
    const rawAuditEntries: readonly unknown[] = snap.writeAuditEntries;
    for (const pair of rawAuditEntries) {
      if (!Array.isArray(pair) || pair.length !== 2) {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted ResilienceMonitor audit entry");
      }
      const key = (pair as readonly unknown[])[0];
      const count = (pair as readonly unknown[])[1];
      if (typeof key !== "string" || typeof count !== "number") {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted ResilienceMonitor audit tuple");
      }
      this.writeAuditCounts.set(key, count);
    }
  }
}
