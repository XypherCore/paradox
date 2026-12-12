import { ParadoxError, assertSafeJsonStructure, type Sfc32Prng } from "@paradox/core";

export type DiskIoScope = "WRITES_ONLY" | "ALL_IO";
export type DiskFailureMode = "NONE" | "FAIL_WRITES" | "FAIL_ALL_IO";

export interface DiskSlowIoConfig {
  readonly addedLatencyMs: number;
  readonly jitterMs?: number | undefined;
  readonly ioScope?: DiskIoScope | undefined;
}

export interface DiskIoFaultSnapshot {
  readonly failureMode: DiskFailureMode;
  readonly slowIo: {
    readonly addedLatencyUs: number;
    readonly jitterUs: number;
    readonly ioScope: DiskIoScope;
  } | null;
  readonly slowGeneration: number;
  readonly failureGeneration: number;
  readonly slowOpsCount: number;
  readonly totalAddedLatencyUs: number;
  readonly diskErrorsCount: number;
  readonly activeSlowAutoRestoreFaultId?: string | null | undefined;
  readonly activeFailureAutoRestoreFaultId?: string | null | undefined;
}

export type DiskIoEvaluation =
  | {
      readonly ok: true;
      readonly extraDelayUs: number;
      readonly slowed: boolean;
    }
  | {
      readonly ok: false;
      readonly failureReason: "DISK_IO_ERROR";
    };

/**
 * Per-node disk latency & failure fault model shared across Database, ReplicatedPrimary,
 * ReplicatedReplica, and durable MessageQueue components with generation-safe fault restoration.
 */
export class DiskIoFaultModel {
  private failureMode: DiskFailureMode = "NONE";
  private slowIo: { addedLatencyUs: number; jitterUs: number; ioScope: DiskIoScope } | null = null;
  private slowGeneration = 0;
  private failureGeneration = 0;
  private slowOpsCount = 0;
  private totalAddedLatencyUs = 0;
  private diskErrorsCount = 0;
  private activeSlowAutoRestoreFaultId: string | null = null;
  private activeFailureAutoRestoreFaultId: string | null = null;

  public getFailureMode(): DiskFailureMode {
    return this.failureMode;
  }

  public isSlowActive(): boolean {
    return this.slowIo !== null;
  }

  public getSlowOpsCount(): number {
    return this.slowOpsCount;
  }

  public getTotalAddedLatencyUs(): number {
    return this.totalAddedLatencyUs;
  }

  public getDiskErrorsCount(): number {
    return this.diskErrorsCount;
  }

  public applySlowIo(config: DiskSlowIoConfig, timedFaultId?: string | null): number {
    if (
      typeof config.addedLatencyMs !== "number" ||
      !Number.isFinite(config.addedLatencyMs) ||
      config.addedLatencyMs < 0
    ) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "DISK_SLOW_IO addedLatencyMs must be >= 0");
    }
    const jitterMs = config.jitterMs ?? 0;
    if (typeof jitterMs !== "number" || !Number.isFinite(jitterMs) || jitterMs < 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "DISK_SLOW_IO jitterMs must be >= 0");
    }
    this.slowIo = {
      addedLatencyUs: Math.round(config.addedLatencyMs * 1000),
      jitterUs: Math.round(jitterMs * 1000),
      ioScope: config.ioScope ?? "ALL_IO"
    };
    this.slowGeneration += 1;
    this.activeSlowAutoRestoreFaultId = timedFaultId ?? null;
    return this.slowGeneration;
  }

  public restoreSlowIo(expectedGeneration?: number): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.slowGeneration) {
      return false;
    }
    this.slowIo = null;
    this.slowGeneration += 1;
    this.activeSlowAutoRestoreFaultId = null;
    return true;
  }

  public restoreSlowIoByAutoFault(faultId: string): boolean {
    if (this.activeSlowAutoRestoreFaultId !== faultId) {
      return false;
    }
    return this.restoreSlowIo();
  }

  public applyFailure(mode: Exclude<DiskFailureMode, "NONE"> = "FAIL_WRITES", timedFaultId?: string | null): number {
    this.failureMode = mode;
    this.failureGeneration += 1;
    this.activeFailureAutoRestoreFaultId = timedFaultId ?? null;
    return this.failureGeneration;
  }

  public recoverFailure(expectedGeneration?: number): boolean {
    if (expectedGeneration !== undefined && expectedGeneration !== this.failureGeneration) {
      return false;
    }
    this.failureMode = "NONE";
    this.failureGeneration += 1;
    this.activeFailureAutoRestoreFaultId = null;
    return true;
  }

  public recoverFailureByAutoFault(faultId: string): boolean {
    if (this.activeFailureAutoRestoreFaultId !== faultId) {
      return false;
    }
    return this.recoverFailure();
  }

  public evaluateFailure(op: "READ" | "WRITE"): DiskIoEvaluation {
    if (
      this.failureMode === "FAIL_ALL_IO" ||
      (this.failureMode === "FAIL_WRITES" && op === "WRITE")
    ) {
      this.diskErrorsCount += 1;
      return { ok: false, failureReason: "DISK_IO_ERROR" };
    }
    return { ok: true, extraDelayUs: 0, slowed: false };
  }

  public evaluateSlowDelay(
    op: "READ" | "WRITE",
    prng?: Sfc32Prng
  ): { readonly extraDelayUs: number; readonly slowed: boolean } {
    if (!this.slowIo || (this.slowIo.ioScope === "WRITES_ONLY" && op !== "WRITE")) {
      return { extraDelayUs: 0, slowed: false };
    }
    const jitter = this.slowIo.jitterUs > 0 && prng ? prng.nextInt(0, this.slowIo.jitterUs + 1) : 0;
    const extraDelayUs = this.slowIo.addedLatencyUs + jitter;
    this.slowOpsCount += 1;
    this.totalAddedLatencyUs += extraDelayUs;
    return { extraDelayUs, slowed: extraDelayUs > 0 };
  }

  public evaluateIoOperation(op: "READ" | "WRITE", prng?: Sfc32Prng): DiskIoEvaluation {
    const failureEval = this.evaluateFailure(op);
    if (!failureEval.ok) {
      return failureEval;
    }
    const slowEval = this.evaluateSlowDelay(op, prng);
    return {
      ok: true,
      extraDelayUs: slowEval.extraDelayUs,
      slowed: slowEval.slowed
    };
  }

  public snapshot(): DiskIoFaultSnapshot {
    return {
      failureMode: this.failureMode,
      slowIo: this.slowIo ? { ...this.slowIo } : null,
      slowGeneration: this.slowGeneration,
      failureGeneration: this.failureGeneration,
      slowOpsCount: this.slowOpsCount,
      totalAddedLatencyUs: this.totalAddedLatencyUs,
      diskErrorsCount: this.diskErrorsCount,
      ...(this.activeSlowAutoRestoreFaultId !== null
        ? { activeSlowAutoRestoreFaultId: this.activeSlowAutoRestoreFaultId }
        : {}),
      ...(this.activeFailureAutoRestoreFaultId !== null
        ? { activeFailureAutoRestoreFaultId: this.activeFailureAutoRestoreFaultId }
        : {})
    };
  }

  public restore(raw: unknown): void {
    assertSafeJsonStructure(raw);
    const snap = raw as Partial<DiskIoFaultSnapshot>;
    if (
      (snap.failureMode !== "NONE" &&
        snap.failureMode !== "FAIL_WRITES" &&
        snap.failureMode !== "FAIL_ALL_IO") ||
      typeof snap.slowGeneration !== "number" ||
      typeof snap.failureGeneration !== "number" ||
      typeof snap.slowOpsCount !== "number" ||
      typeof snap.totalAddedLatencyUs !== "number" ||
      typeof snap.diskErrorsCount !== "number"
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Corrupted DiskIoFaultSnapshot");
    }
    this.failureMode = snap.failureMode;
    this.slowIo = snap.slowIo ? { ...snap.slowIo } : null;
    this.slowGeneration = snap.slowGeneration;
    this.failureGeneration = snap.failureGeneration;
    this.slowOpsCount = snap.slowOpsCount;
    this.totalAddedLatencyUs = snap.totalAddedLatencyUs;
    this.diskErrorsCount = snap.diskErrorsCount;
    this.activeSlowAutoRestoreFaultId = snap.activeSlowAutoRestoreFaultId ?? null;
    this.activeFailureAutoRestoreFaultId = snap.activeFailureAutoRestoreFaultId ?? null;
  }
}
