import { ParadoxError, deepCloneJson, msToUs, type SimTimeUs } from "@paradox/core";
import type { ExperimentDefinitionV1, HydrateOptions, HydratedSimulation } from "@paradox/schema";
import { captureSnapshotV2, deepFreeze, verifyAndRestoreSnapshotV2 } from "./snapshot-v2.js";
import type { TraceLineageStore } from "./trace-lineage.js";
import {
  BRANCHING_LIMITS,
  type AutoCheckpointPolicy,
  type BranchMutationRecord,
  type CheckpointKind,
  type CheckpointRecord
} from "./types.js";

export interface CheckpointManagerOptions {
  readonly maxCheckpointsPerExperiment?: number;
  readonly maxAutoCheckpointsPerBranch?: number;
  readonly maxSnapshotBytes?: number;
}

export interface CaptureCheckpointInput {
  readonly sim: HydratedSimulation;
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly experimentId: string;
  readonly branchId: string;
  readonly parentCheckpointId: string | null;
  readonly branchMutationsApplied: readonly BranchMutationRecord[];
  readonly kind: CheckpointKind;
  readonly label?: string;
  readonly pinned?: boolean;
  readonly createdAtIso?: string;
  readonly checkpointId?: string;
  readonly baseTraceSegmentIds?: readonly string[];
  readonly traceStartSeq?: number;
  readonly referencedForkCheckpointIds?: ReadonlySet<string>;
}

export interface CaptureCheckpointResult {
  readonly checkpoint: CheckpointRecord;
  readonly newlySealedSegmentId: string | null;
  readonly evictedCheckpointIds: readonly string[];
  readonly sizeWarning: boolean;
}

/**
 * Evaluates whether an automatic checkpoint should capture before executing/continuing the next boundary.
 */
export function shouldTriggerAutoCheckpoint(input: {
  readonly policy: AutoCheckpointPolicy;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly lastAutoTimeUs: SimTimeUs;
  readonly lastAutoEvents: number;
  readonly nextEventIsFault?: boolean;
  readonly pendingLiveFault?: boolean;
}): boolean {
  const { policy } = input;
  if (policy.mode === "OFF") {
    return false;
  }
  if (policy.mode === "ON_FAULT_INJECTION") {
    return Boolean(input.nextEventIsFault || input.pendingLiveFault);
  }
  if (policy.mode === "INTERVAL_TIME") {
    const intervalUs = msToUs(policy.everyVirtualMs);
    return intervalUs > 0 && input.virtualTimeUs - input.lastAutoTimeUs >= intervalUs;
  }
  return policy.everyEvents > 0 && input.eventsProcessed > 0 && input.eventsProcessed - input.lastAutoEvents >= policy.everyEvents;
}

/**
 * Manages immutable SimulationSnapshotV2 checkpoints, retention policies, and atomic restorations.
 */
export class CheckpointManager {
  private readonly checkpoints = new Map<string, CheckpointRecord>();
  private readonly traceLineage: TraceLineageStore;
  private readonly maxCheckpointsPerExperiment: number;
  private readonly maxAutoCheckpointsPerBranch: number;
  private readonly maxSnapshotBytes: number;
  private nextCheckpointSeq = 1;

  public constructor(traceLineage: TraceLineageStore, options: CheckpointManagerOptions = {}) {
    this.traceLineage = traceLineage;
    const maxTotal = options.maxCheckpointsPerExperiment ?? BRANCHING_LIMITS.maxCheckpointsPerExperiment;
    if (
      !Number.isSafeInteger(maxTotal) ||
      maxTotal < 1 ||
      maxTotal > BRANCHING_LIMITS.hardMaxCheckpointsPerExperiment
    ) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `maxCheckpointsPerExperiment (${String(maxTotal)}) must be in [1, ${String(BRANCHING_LIMITS.hardMaxCheckpointsPerExperiment)}]`
      );
    }
    const maxAuto = options.maxAutoCheckpointsPerBranch ?? BRANCHING_LIMITS.maxAutoCheckpointsPerBranch;
    if (!Number.isSafeInteger(maxAuto) || maxAuto < 1 || maxAuto > maxTotal) {
      throw new ParadoxError(
        "INVALID_EXPERIMENT_SCHEMA",
        `maxAutoCheckpointsPerBranch (${String(maxAuto)}) must be in [1, ${String(maxTotal)}]`
      );
    }
    this.maxCheckpointsPerExperiment = maxTotal;
    this.maxAutoCheckpointsPerBranch = maxAuto;
    this.maxSnapshotBytes = options.maxSnapshotBytes ?? BRANCHING_LIMITS.maxSnapshotJsonBytes;
  }

  public loadCheckpoints(records: readonly CheckpointRecord[]): void {
    for (const raw of records) {
      const cloned = deepCloneJson(raw);
      verifyAndRestoreSnapshotV2(cloned.snapshot);
      if (cloned.snapshotDigest !== cloned.snapshot.integrity.snapshotDigest) {
        throw new ParadoxError(
          "SNAPSHOT_INTEGRITY_FAILED",
          `Checkpoint "${cloned.checkpointId}" header digest mismatch`
        );
      }
      this.checkpoints.set(cloned.checkpointId, deepFreeze(cloned));
    }
  }

  public getCheckpoint(checkpointId: string): CheckpointRecord | undefined {
    return this.checkpoints.get(checkpointId);
  }

  public listCheckpoints(experimentId?: string, branchId?: string): readonly CheckpointRecord[] {
    return [...this.checkpoints.values()]
      .filter((c) => (experimentId === undefined || c.experimentId === experimentId) && (branchId === undefined || c.branchId === branchId))
      .sort((a, b) => a.virtualTimeUs - b.virtualTimeUs || a.lastProcessedSeq - b.lastProcessedSeq || a.checkpointId.localeCompare(b.checkpointId));
  }

  public captureCheckpoint(input: CaptureCheckpointInput): CaptureCheckpointResult {
    const referencedForkIds = input.referencedForkCheckpointIds ?? new Set<string>();
    const captured = captureSnapshotV2({
      sim: input.sim,
      effectiveConfig: input.effectiveConfig,
      experimentId: input.experimentId,
      branchId: input.branchId,
      parentCheckpointId: input.parentCheckpointId,
      branchMutationsApplied: input.branchMutationsApplied,
      maxSnapshotBytes: this.maxSnapshotBytes
    });

    const evictedCheckpointIds: string[] = [];

    if (input.kind === "AUTO") {
      this.evictAutoOverflowForBranch(
        input.experimentId,
        input.branchId,
        this.maxAutoCheckpointsPerBranch,
        referencedForkIds,
        evictedCheckpointIds
      );
    }

    const expTotal = this.listCheckpoints(input.experimentId).length;
    if (expTotal >= this.maxCheckpointsPerExperiment) {
      const freed = this.evictOneOldestUnpinnedAuto(input.experimentId, referencedForkIds);
      if (!freed) {
        throw new ParadoxError(
          "CHECKPOINT_LIMIT_EXCEEDED",
          `Reached maxCheckpointsPerExperiment (${String(this.maxCheckpointsPerExperiment)}). Delete or unpin existing checkpoints to continue.`,
          { experimentId: input.experimentId, maxCheckpointsPerExperiment: this.maxCheckpointsPerExperiment }
        );
      }
      evictedCheckpointIds.push(freed);
    }

    const traceCutoffSeq = captured.snapshot.kernelSnapshot.traceAnchor.nextTraceSeq - 1;
    const baseSegments = [...(input.baseTraceSegmentIds ?? [])];
    const highestCoveredSeq = this.findHighestCoveredSeq(baseSegments);
    const sealStartSeq = Math.max(input.traceStartSeq ?? 1, highestCoveredSeq + 1);

    let newlySealedSegmentId: string | null = null;
    if (traceCutoffSeq >= sealStartSeq) {
      const sealed = this.traceLineage.sealSegmentFromStore({
        experimentId: input.experimentId,
        branchId: input.branchId,
        traceStore: input.sim.trace,
        fromSeqInclusive: sealStartSeq,
        toSeqInclusive: traceCutoffSeq
      });
      if (sealed) {
        baseSegments.push(sealed.segmentId);
        newlySealedSegmentId = sealed.segmentId;
      }
    }

    let checkpointId = input.checkpointId ?? `ckpt-${input.branchId}-${String(this.nextCheckpointSeq++)}`;
    while (this.checkpoints.has(checkpointId)) {
      if (input.checkpointId !== undefined) {
        throw new ParadoxError("INVALID_STATE", `Duplicate checkpointId "${checkpointId}"`);
      }
      checkpointId = `ckpt-${input.branchId}-${String(this.nextCheckpointSeq++)}`;
    }

    const k = captured.snapshot.kernelSnapshot;
    const label =
      input.label?.trim() ||
      (input.kind === "BRANCH_BASE"
        ? `Branch Base @ ${String(Math.round(k.virtualTimeUs / 1000))}ms`
        : `${input.kind === "AUTO" ? "Auto" : "Manual"} @ ${String(Math.round(k.virtualTimeUs / 1000))}ms`);

    const record: CheckpointRecord = deepFreeze({
      checkpointId,
      experimentId: input.experimentId,
      branchId: input.branchId,
      parentCheckpointId: input.parentCheckpointId,
      kind: input.kind,
      label,
      createdAtIso: input.createdAtIso ?? "1970-01-01T00:00:00.000Z",
      pinned: input.pinned ?? (input.kind === "MANUAL" || input.kind === "BRANCH_BASE"),
      virtualTimeUs: k.virtualTimeUs,
      lastProcessedSeq: k.lastProcessedSeq,
      eventsProcessed: k.eventsProcessed,
      atTimestampBoundary: k.atTimestampBoundary,
      canonicalStateHash: captured.canonicalStateHash,
      snapshotDigest: captured.snapshot.integrity.snapshotDigest,
      traceCutoffSeq,
      traceSegmentIds: baseSegments,
      snapshotByteSize: captured.byteSize,
      metricsSummary: deepCloneJson(input.sim.metrics.getSummary(k.virtualTimeUs)),
      snapshot: captured.snapshot
    });

    this.checkpoints.set(checkpointId, record);

    return {
      checkpoint: record,
      newlySealedSegmentId,
      evictedCheckpointIds,
      sizeWarning: captured.sizeWarning
    };
  }

  public setPinned(checkpointId: string, pinned: boolean): CheckpointRecord {
    const existing = this.checkpoints.get(checkpointId);
    if (!existing) {
      throw new ParadoxError("INVALID_STATE", `Checkpoint "${checkpointId}" not found`);
    }
    const updated: CheckpointRecord = deepFreeze({
      ...existing,
      pinned
    });
    this.checkpoints.set(checkpointId, updated);
    return updated;
  }

  public restoreCheckpoint(
    checkpointId: string,
    hydrateOptions: HydrateOptions = {}
  ): { readonly checkpoint: CheckpointRecord; readonly sim: HydratedSimulation } {
    const ckpt = this.checkpoints.get(checkpointId);
    if (!ckpt) {
      throw new ParadoxError("INVALID_STATE", `Checkpoint "${checkpointId}" not found`);
    }
    const sim = verifyAndRestoreSnapshotV2(ckpt.snapshot, hydrateOptions);
    return { checkpoint: ckpt, sim };
  }

  public deleteCheckpoint(
    checkpointId: string,
    referencedForkCheckpointIds: ReadonlySet<string> = new Set()
  ): CheckpointRecord {
    const existing = this.checkpoints.get(checkpointId);
    if (!existing) {
      throw new ParadoxError("INVALID_STATE", `Checkpoint "${checkpointId}" not found`);
    }
    if (referencedForkCheckpointIds.has(checkpointId)) {
      throw new ParadoxError(
        "CHECKPOINT_HAS_CHILDREN",
        `Checkpoint "${checkpointId}" is the fork parent of active branches and cannot be deleted without cascade confirmation`
      );
    }
    this.checkpoints.delete(checkpointId);
    return existing;
  }

  public forceDeleteByIds(checkpointIds: readonly string[]): void {
    for (const id of checkpointIds) {
      this.checkpoints.delete(id);
    }
  }

  public clear(): void {
    this.checkpoints.clear();
    this.nextCheckpointSeq = 1;
  }

  private findHighestCoveredSeq(segmentIds: readonly string[]): number {
    let maxSeq = 0;
    for (const id of segmentIds) {
      const seg = this.traceLineage.getSegment(id);
      if (seg && seg.endSeq > maxSeq) {
        maxSeq = seg.endSeq;
      }
    }
    return maxSeq;
  }

  private evictAutoOverflowForBranch(
    experimentId: string,
    branchId: string,
    maxAutoPerBranch: number,
    referencedForkIds: ReadonlySet<string>,
    evictedOut: string[]
  ): void {
    const allAuto = this.listCheckpoints(experimentId, branchId).filter((c) => c.kind === "AUTO");
    let excess = allAuto.length + 1 - maxAutoPerBranch;
    if (excess <= 0) {
      return;
    }
    const eligible = allAuto.filter((c) => !c.pinned && !referencedForkIds.has(c.checkpointId));
    while (excess > 0 && eligible.length > 0) {
      const victim = eligible.shift()!;
      this.checkpoints.delete(victim.checkpointId);
      evictedOut.push(victim.checkpointId);
      excess -= 1;
    }
  }

  private evictOneOldestUnpinnedAuto(
    experimentId: string,
    referencedForkIds: ReadonlySet<string>
  ): string | null {
    const candidate = this.listCheckpoints(experimentId).find(
      (c) => c.kind === "AUTO" && !c.pinned && !referencedForkIds.has(c.checkpointId)
    );
    if (!candidate) {
      return null;
    }
    this.checkpoints.delete(candidate.checkpointId);
    return candidate.checkpointId;
  }
}
