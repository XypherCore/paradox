import {
  MAX_VIRTUAL_TIME_US,
  ParadoxError,
  assertSafeJsonStructure,
  deepCloneJson,
  type SimTimeUs
} from "@paradox/core";
import { RESILIENCE_LIMIT_CEILINGS } from "./resource-budgets.js";

const TOKEN_SCALE = 1_000_000n;
const US_PER_SECOND = 1_000_000n;

export type RateLimitExceededPolicy = "REJECT_429" | "QUEUE_UP_TO_CAPACITY";

export interface TokenBucketConfig {
  readonly enabled: boolean;
  readonly bucketCapacity: number;
  readonly refillRatePerSec: number;
  readonly tokensPerRequest?: number | undefined;
  readonly exceededPolicy?: RateLimitExceededPolicy | undefined;
  readonly maxQueueDepth?: number | undefined;
}

export interface QueuedRateLimitEntry<T = unknown> {
  readonly queueSeq: number;
  readonly requestId: string;
  readonly costTokens: number;
  readonly enqueuedAtUs: SimTimeUs;
  readonly payload: T;
}

export interface TokenBucketSnapshot<T = unknown> {
  readonly config: {
    readonly enabled: boolean;
    readonly bucketCapacity: number;
    readonly refillRatePerSec: number;
    readonly tokensPerRequest: number;
    readonly exceededPolicy: RateLimitExceededPolicy;
    readonly maxQueueDepth: number;
  };
  readonly tokensMicro: string;
  readonly remainderNumerator: string;
  readonly lastRefillUs: SimTimeUs;
  readonly nextQueueSeq: number;
  readonly allowedCount: number;
  readonly rejectedCount: number;
  readonly queuedCount: number;
  readonly waitQueue: readonly QueuedRateLimitEntry<T>[];
}

export type RateLimitAcquireResult =
  | {
      readonly outcome: "ALLOWED";
      readonly remainingTokens: number;
    }
  | {
      readonly outcome: "QUEUED";
      readonly queueSeq: number;
      readonly estimatedDispatchUs: SimTimeUs;
    }
  | {
      readonly outcome: "REJECTED_429";
      readonly failureReason: "RATE_LIMITED_429";
      readonly retryAfterUs: number;
    };

function validateTokenBucketConfig(cfg: TokenBucketConfig): {
  enabled: boolean;
  bucketCapacity: number;
  refillRatePerSec: number;
  tokensPerRequest: number;
  exceededPolicy: RateLimitExceededPolicy;
  maxQueueDepth: number;
} {
  if (
    !Number.isFinite(cfg.bucketCapacity) ||
    cfg.bucketCapacity < 1 ||
    cfg.bucketCapacity > RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `TokenBucket bucketCapacity must be in [1, ${String(RESILIENCE_LIMIT_CEILINGS.maxTokenBucketCapacity)}]`
    );
  }
  if (!Number.isFinite(cfg.refillRatePerSec) || cfg.refillRatePerSec <= 0 || cfg.refillRatePerSec > 100_000) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      "TokenBucket refillRatePerSec must be in (0, 100000]"
    );
  }
  const tokensPerRequest = cfg.tokensPerRequest ?? 1;
  if (!Number.isFinite(tokensPerRequest) || tokensPerRequest < 1 || tokensPerRequest > cfg.bucketCapacity) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      "TokenBucket tokensPerRequest must be >= 1 and <= bucketCapacity"
    );
  }
  const maxQueueDepth = cfg.maxQueueDepth ?? 128;
  if (
    !Number.isInteger(maxQueueDepth) ||
    maxQueueDepth < 0 ||
    maxQueueDepth > RESILIENCE_LIMIT_CEILINGS.maxRateLimiterQueueDepth
  ) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `TokenBucket maxQueueDepth must be an integer in [0, ${String(RESILIENCE_LIMIT_CEILINGS.maxRateLimiterQueueDepth)}]`
    );
  }
  return {
    enabled: cfg.enabled,
    bucketCapacity: cfg.bucketCapacity,
    refillRatePerSec: cfg.refillRatePerSec,
    tokensPerRequest,
    exceededPolicy: cfg.exceededPolicy ?? "REJECT_429",
    maxQueueDepth
  };
}

/**
 * Deterministic token-bucket ingress rate limiter using exact BigInt fixed-point micro-tokens
 * with rational remainder preservation across arbitrary microsecond steps (zero cumulative drift).
 */
export class TokenBucketRateLimiter<T = unknown> {
  private config: {
    enabled: boolean;
    bucketCapacity: number;
    refillRatePerSec: number;
    tokensPerRequest: number;
    exceededPolicy: RateLimitExceededPolicy;
    maxQueueDepth: number;
  };
  private capacityMicro: bigint;
  private rateMicroPerSec: bigint;
  private tokensMicro: bigint;
  private remainderNumerator = 0n;
  private lastRefillUs: SimTimeUs = 0 as SimTimeUs;
  private nextQueueSeq = 1;
  private allowedCount = 0;
  private rejectedCount = 0;
  private queuedCount = 0;
  private waitQueue: QueuedRateLimitEntry<T>[] = [];

  public constructor(config: TokenBucketConfig) {
    this.config = validateTokenBucketConfig(config);
    this.capacityMicro = BigInt(Math.round(this.config.bucketCapacity * Number(TOKEN_SCALE)));
    this.rateMicroPerSec = BigInt(Math.max(1, Math.round(this.config.refillRatePerSec * Number(TOKEN_SCALE))));
    this.tokensMicro = this.capacityMicro;
  }

  /**
   * Advances exact rational refill up to nowUs, preserving remainderNumerator mod 1e6.
   */
  public refillTo(nowUs: SimTimeUs): void {
    const elapsedUs = Math.max(0, Math.trunc(nowUs) - this.lastRefillUs);
    if (elapsedUs <= 0) {
      this.lastRefillUs = Math.max(this.lastRefillUs, Math.trunc(nowUs)) as SimTimeUs;
      return;
    }
    this.lastRefillUs = Math.trunc(nowUs) as SimTimeUs;

    if (this.tokensMicro >= this.capacityMicro) {
      this.tokensMicro = this.capacityMicro;
      this.remainderNumerator = 0n;
      return;
    }

    const totalNum = this.remainderNumerator + BigInt(elapsedUs) * this.rateMicroPerSec;
    const earnedMicro = totalNum / US_PER_SECOND;
    const nextRem = totalNum % US_PER_SECOND;
    const candidate = this.tokensMicro + earnedMicro;

    if (candidate >= this.capacityMicro) {
      this.tokensMicro = this.capacityMicro;
      this.remainderNumerator = 0n;
    } else {
      this.tokensMicro = candidate;
      this.remainderNumerator = nextRem;
    }
  }

  public getRemainingTokens(nowUs?: SimTimeUs): number {
    if (nowUs !== undefined) {
      this.refillTo(nowUs);
    }
    return Number(this.tokensMicro) / Number(TOKEN_SCALE);
  }

  public getAllowedCount(): number {
    return this.allowedCount;
  }

  public getRejectedCount(): number {
    return this.rejectedCount;
  }

  public getQueuedCount(): number {
    return this.queuedCount;
  }

  public getQueueLength(): number {
    return this.waitQueue.length;
  }

  public peekQueue(): readonly QueuedRateLimitEntry<T>[] {
    return this.waitQueue.map((entry) => deepCloneJson(entry));
  }

  /**
   * Exact integer microseconds required until at least costTokens are available after nowUs.
   */
  public waitTimeUsForTokens(costTokens: number, nowUs: SimTimeUs): number {
    this.refillTo(nowUs);
    const costMicro = BigInt(Math.round(costTokens * Number(TOKEN_SCALE)));
    if (this.tokensMicro >= costMicro) return 0;
    const deficitMicro = costMicro - this.tokensMicro;
    const neededNum = deficitMicro * US_PER_SECOND - this.remainderNumerator;
    if (neededNum <= 0n) return 0;
    const waitUs = (neededNum + this.rateMicroPerSec - 1n) / this.rateMicroPerSec;
    return Number(waitUs > BigInt(MAX_VIRTUAL_TIME_US) ? MAX_VIRTUAL_TIME_US : waitUs);
  }

  /**
   * Checks ingress availability without executing bypass: if tokens are available and waitlist is empty,
   * acquires tokens immediately; otherwise rejects or appends cleanly to bounded waitQueue.
   */
  public tryAcquireOrEnqueue(
    nowUs: SimTimeUs,
    requestId: string,
    payload: T,
    costTokens: number = this.config.tokensPerRequest
  ): RateLimitAcquireResult {
    this.refillTo(nowUs);
    if (!this.config.enabled) {
      this.allowedCount += 1;
      return { outcome: "ALLOWED", remainingTokens: this.getRemainingTokens() };
    }

    const costMicro = BigInt(Math.round(costTokens * Number(TOKEN_SCALE)));
    if (this.waitQueue.length === 0 && this.tokensMicro >= costMicro) {
      this.tokensMicro -= costMicro;
      this.allowedCount += 1;
      return { outcome: "ALLOWED", remainingTokens: this.getRemainingTokens() };
    }

    const waitUs = this.waitTimeUsForTokens(costTokens, nowUs);
    if (
      this.config.exceededPolicy === "QUEUE_UP_TO_CAPACITY" &&
      this.waitQueue.length < this.config.maxQueueDepth
    ) {
      const queueSeq = this.nextQueueSeq++;
      this.queuedCount += 1;
      this.waitQueue.push({
        queueSeq,
        requestId,
        costTokens,
        enqueuedAtUs: nowUs,
        payload
      });
      return {
        outcome: "QUEUED",
        queueSeq,
        estimatedDispatchUs: Math.min(MAX_VIRTUAL_TIME_US, nowUs + waitUs) as SimTimeUs
      };
    }

    this.rejectedCount += 1;
    return {
      outcome: "REJECTED_429",
      failureReason: "RATE_LIMITED_429",
      retryAfterUs: Math.max(1, waitUs)
    };
  }

  /**
   * Attempts to dequeue and execute the head waiting item strictly ONLY after acquiring full tokens.
   * Ensures queued requests never execute while the bucket lacks sufficient tokens.
   */
  public tryDequeueReadyForExecution(nowUs: SimTimeUs): QueuedRateLimitEntry<T> | null {
    if (this.waitQueue.length === 0) return null;
    this.refillTo(nowUs);
    if (!this.config.enabled) {
      const head = this.waitQueue.shift()!;
      this.allowedCount += 1;
      return head;
    }
    const head = this.waitQueue[0]!;
    const costMicro = BigInt(Math.round(head.costTokens * Number(TOKEN_SCALE)));
    if (this.tokensMicro < costMicro) {
      return null;
    }
    this.tokensMicro -= costMicro;
    this.allowedCount += 1;
    return this.waitQueue.shift()!;
  }

  public clearQueue(): readonly QueuedRateLimitEntry<T>[] {
    const dropped = this.waitQueue;
    this.waitQueue = [];
    return dropped;
  }

  /**
   * Updates rate limiter policy on branch mutations while clamping tokens cleanly to new capacity.
   */
  public updatePolicy(nextConfig: TokenBucketConfig, nowUs: SimTimeUs): void {
    this.refillTo(nowUs);
    const validated = validateTokenBucketConfig(nextConfig);
    this.config = validated;
    this.capacityMicro = BigInt(Math.round(validated.bucketCapacity * Number(TOKEN_SCALE)));
    this.rateMicroPerSec = BigInt(Math.max(1, Math.round(validated.refillRatePerSec * Number(TOKEN_SCALE))));
    if (this.tokensMicro >= this.capacityMicro) {
      this.tokensMicro = this.capacityMicro;
      this.remainderNumerator = 0n;
    }
  }

  public snapshot(): TokenBucketSnapshot<T> {
    return {
      config: { ...this.config },
      tokensMicro: this.tokensMicro.toString(),
      remainderNumerator: this.remainderNumerator.toString(),
      lastRefillUs: this.lastRefillUs,
      nextQueueSeq: this.nextQueueSeq,
      allowedCount: this.allowedCount,
      rejectedCount: this.rejectedCount,
      queuedCount: this.queuedCount,
      waitQueue: this.waitQueue.map((entry) => ({ ...entry }))
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<TokenBucketSnapshot<T>>;
    if (
      !snap.config ||
      typeof snap.tokensMicro !== "string" ||
      !/^\d+$/.test(snap.tokensMicro) ||
      typeof snap.remainderNumerator !== "string" ||
      !/^\d+$/.test(snap.remainderNumerator) ||
      typeof snap.lastRefillUs !== "number" ||
      typeof snap.nextQueueSeq !== "number" ||
      typeof snap.allowedCount !== "number" ||
      typeof snap.rejectedCount !== "number" ||
      typeof snap.queuedCount !== "number" ||
      !Array.isArray(snap.waitQueue)
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted TokenBucketSnapshot");
    }
    const validated = validateTokenBucketConfig(snap.config);
    const capMicro = BigInt(Math.round(validated.bucketCapacity * Number(TOKEN_SCALE)));
    const parsedTokens = BigInt(snap.tokensMicro);
    const parsedRem = BigInt(snap.remainderNumerator);
    if (parsedTokens > capMicro || parsedRem >= US_PER_SECOND) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "TokenBucketSnapshot balance out of bounds");
    }
    this.config = validated;
    this.capacityMicro = capMicro;
    this.rateMicroPerSec = BigInt(Math.max(1, Math.round(validated.refillRatePerSec * Number(TOKEN_SCALE))));
    this.tokensMicro = parsedTokens;
    this.remainderNumerator = parsedRem;
    this.lastRefillUs = snap.lastRefillUs;
    this.nextQueueSeq = snap.nextQueueSeq;
    this.allowedCount = snap.allowedCount;
    this.rejectedCount = snap.rejectedCount;
    this.queuedCount = snap.queuedCount;
    const nextQueue: QueuedRateLimitEntry<T>[] = [];
    const rawQueue: readonly unknown[] = snap.waitQueue;
    for (const rawEntry of rawQueue) {
      if (!rawEntry || typeof rawEntry !== "object" || Array.isArray(rawEntry)) {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted TokenBucket waitQueue entry");
      }
      const entry = rawEntry as Partial<QueuedRateLimitEntry<T>>;
      if (
        typeof entry.queueSeq !== "number" ||
        typeof entry.requestId !== "string" ||
        typeof entry.costTokens !== "number" ||
        typeof entry.enqueuedAtUs !== "number"
      ) {
        throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted TokenBucket waitQueue fields");
      }
      nextQueue.push({
        queueSeq: entry.queueSeq,
        requestId: entry.requestId,
        costTokens: entry.costTokens,
        enqueuedAtUs: entry.enqueuedAtUs,
        payload: entry.payload as T
      });
    }
    this.waitQueue = nextQueue;
  }
}
