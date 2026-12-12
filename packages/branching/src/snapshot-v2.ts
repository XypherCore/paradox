import {
  PARADOX_CORE_VERSION,
  PARADOX_SNAPSHOT_FORMAT_VERSION,
  ParadoxError,
  assertSafeJsonStructure,
  canonicalStringify,
  computeCanonicalStateHashFromSnapshot,
  deepCloneJson,
  sha256Hex
} from "@paradox/core";
import type { ConsensusSummaryView } from "@paradox/metrics";
import {
  CONSENSUS_INVARIANT_MONITOR_ID,
  RAFT_RESOURCE_CEILINGS,
  RaftNodeComponent,
  ReplicatedPrimaryComponent,
  extractConsensusSummaryView,
  type ReplicationConsistencySummary
} from "@paradox/protocols";
import {
  EXPERIMENT_SCHEMA_VERSIONS,
  hydrateExperiment,
  utf8ByteLength,
  validateExperiment,
  type ExperimentDefinitionV1,
  type HydrateOptions,
  type HydratedSimulation
} from "@paradox/schema";
import {
  BRANCHING_LIMITS,
  type BranchMutationRecord,
  type SimulationSnapshotV2
} from "./types.js";

/**
 * Recursively freezes a JSON-compatible object graph in memory to uphold parent checkpoint immutability.
 */
export function deepFreeze<T>(value: T): T {
  if (value === null || typeof value !== "object") {
    return value;
  }
  Object.freeze(value);
  if (Array.isArray(value)) {
    for (const item of value as readonly unknown[]) {
      deepFreeze(item);
    }
  } else {
    const rec = value as Record<string, unknown>;
    for (const key of Object.keys(rec)) {
      deepFreeze(rec[key]);
    }
  }
  return value;
}

export function computeSnapshotV2Digest(
  bodyWithoutIntegrity: Omit<SimulationSnapshotV2, "integrity">
): string {
  return sha256Hex(canonicalStringify(bodyWithoutIntegrity));
}

export interface CaptureSnapshotV2Input {
  readonly sim: HydratedSimulation;
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly experimentId: string;
  readonly branchId: string;
  readonly parentCheckpointId: string | null;
  readonly branchMutationsApplied: readonly BranchMutationRecord[];
  readonly maxSnapshotBytes?: number;
}

export interface CapturedSnapshotResult {
  readonly snapshot: SimulationSnapshotV2;
  readonly byteSize: number;
  readonly canonicalStateHash: string;
  readonly sizeWarning: boolean;
}

/**
 * Captures a deep-cloned, self-contained, SHA-256 verified SimulationSnapshotV2 decoupled from bulk trace logs.
 */
export function captureSnapshotV2(input: CaptureSnapshotV2Input): CapturedSnapshotResult {
  const { sim } = input;
  const status = sim.engine.getRunStatus();
  if (status === "ABORTED_SAFETY_TIMEOUT" || status === "ABORTED_USER_CANCEL" || status === "FAILED_INTERNAL") {
    throw new ParadoxError(
      "INVALID_STATE",
      `Cannot capture resumable checkpoint from aborted or failed status (${status})`
    );
  }

  const kernelSnapshot = sim.engine.snapshot();
  const canonicalStateHash = computeCanonicalStateHashFromSnapshot(kernelSnapshot);

  const body: Omit<SimulationSnapshotV2, "integrity"> = {
    snapshotFormatVersion: PARADOX_SNAPSHOT_FORMAT_VERSION,
    engineVersion: sim.engine.engineVersion,
    experimentSchemaVersion: input.effectiveConfig.schemaVersion,
    identity: {
      experimentId: input.experimentId,
      masterSeed: kernelSnapshot.masterSeed,
      branchId: input.branchId,
      parentCheckpointId: input.parentCheckpointId
    },
    effectiveConfig: deepCloneJson(input.effectiveConfig),
    branchMutationsApplied: input.branchMutationsApplied.map((m) => deepCloneJson(m)),
    kernelSnapshot
  };

  const snapshotDigest = computeSnapshotV2Digest(body);
  const fullSnapshot: SimulationSnapshotV2 = {
    ...body,
    integrity: {
      algorithm: "SHA-256",
      snapshotDigest
    }
  };

  const serialized = canonicalStringify(fullSnapshot);
  const consensusStateEntries: Record<string, unknown> = {};
  let hasConsensusComponentState = false;
  for (const [compId, state] of Object.entries(kernelSnapshot.componentsState)) {
    const node = input.sim.nodes.get(compId);
    if (node instanceof RaftNodeComponent || compId === CONSENSUS_INVARIANT_MONITOR_ID) {
      consensusStateEntries[compId] = state;
      hasConsensusComponentState = true;
    }
  }
  if (hasConsensusComponentState) {
    const consensusBytes = utf8ByteLength(canonicalStringify(consensusStateEntries));
    if (consensusBytes > RAFT_RESOURCE_CEILINGS.maxConsensusSnapshotBytes) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Consensus snapshot state size (${String(consensusBytes)} B) exceeds maxConsensusSnapshotBytes (${String(RAFT_RESOURCE_CEILINGS.maxConsensusSnapshotBytes)} B)`,
        { consensusBytes, limit: RAFT_RESOURCE_CEILINGS.maxConsensusSnapshotBytes }
      );
    }
  }
  const byteSize = utf8ByteLength(serialized);
  const hardLimit = input.maxSnapshotBytes ?? BRANCHING_LIMITS.maxSnapshotJsonBytes;
  if (byteSize > hardLimit) {
    throw new ParadoxError(
      "RESOURCE_LIMIT_EXCEEDED",
      `Snapshot byte size (${String(byteSize)} B) exceeds hard limit (${String(hardLimit)} B)`,
      { byteSize, hardLimit }
    );
  }

  return {
    snapshot: deepFreeze(fullSnapshot),
    byteSize,
    canonicalStateHash,
    sizeWarning: byteSize > BRANCHING_LIMITS.warnSnapshotJsonBytes
  };
}

/**
 * Strictly validates integrity, engine version compatibility, and schema before hydrating and restoring state.
 */
export function verifyAndRestoreSnapshotV2(
  snapshot: SimulationSnapshotV2,
  options: HydrateOptions = {}
): HydratedSimulation {
  if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
    throw new ParadoxError("INVALID_STATE", "SnapshotV2 payload must be an object");
  }
  assertSafeJsonStructure(snapshot);

  const expectedEngineVersion = options.engineVersion ?? PARADOX_CORE_VERSION;
  const validSchemaVersion = (EXPERIMENT_SCHEMA_VERSIONS as readonly string[]).includes(
    snapshot.experimentSchemaVersion
  );
  if (
    snapshot.snapshotFormatVersion !== PARADOX_SNAPSHOT_FORMAT_VERSION ||
    snapshot.engineVersion !== expectedEngineVersion ||
    !validSchemaVersion ||
    snapshot.effectiveConfig.schemaVersion !== snapshot.experimentSchemaVersion
  ) {
    throw new ParadoxError(
      "INCOMPATIBLE_SNAPSHOT_VERSION",
      `SnapshotV2 format=${String((snapshot as { snapshotFormatVersion?: unknown }).snapshotFormatVersion)} engine=${String(snapshot.engineVersion)} is incompatible with current engine=${expectedEngineVersion}`,
      {
        snapshotFormatVersion: (snapshot as { snapshotFormatVersion?: unknown }).snapshotFormatVersion,
        snapshotEngineVersion: snapshot.engineVersion,
        currentEngineVersion: expectedEngineVersion
      }
    );
  }

  if (
    !snapshot.integrity ||
    snapshot.integrity.algorithm !== "SHA-256" ||
    typeof snapshot.integrity.snapshotDigest !== "string" ||
    !/^[0-9a-f]{64}$/.test(snapshot.integrity.snapshotDigest)
  ) {
    throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "SnapshotV2 is missing valid SHA-256 integrity header");
  }

  const { integrity, ...body } = snapshot;
  const expectedDigest = computeSnapshotV2Digest(body);
  if (expectedDigest !== integrity.snapshotDigest) {
    throw new ParadoxError(
      "SNAPSHOT_INTEGRITY_FAILED",
      "SnapshotV2 SHA-256 integrity verification failed",
      { expectedDigest, actualDigest: integrity.snapshotDigest }
    );
  }

  const clonedConfig = deepCloneJson(snapshot.effectiveConfig);
  const validation = validateExperiment(clonedConfig);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `SnapshotV2 effectiveConfig invalid: ${first?.message ?? "schema check failed"}`,
      { issues: validation.issues }
    );
  }

  const hydrated = hydrateExperiment(validation.experiment, options);
  hydrated.engine.restore(deepCloneJson(snapshot.kernelSnapshot));
  return hydrated;
}

export interface ExtractedReplicationStats {
  readonly summary: ReplicationConsistencySummary;
  readonly maxReplicaLagEntries: number;
}

/**
 * Extracts deterministic replication consistency stats and max replica lag from a hydrated simulation.
 */
export function extractReplicationStats(sim: HydratedSimulation): ExtractedReplicationStats | undefined {
  if (!sim.replicationMonitor) {
    return undefined;
  }
  let maxReplicaLagEntries = 0;
  for (const comp of sim.nodes.values()) {
    if (comp instanceof ReplicatedPrimaryComponent) {
      for (const prog of comp.getReplicaProgress()) {
        maxReplicaLagEntries = Math.max(maxReplicaLagEntries, prog.lagEntries);
      }
    }
  }
  return {
    summary: deepCloneJson(sim.replicationMonitor.getSummary()),
    maxReplicaLagEntries
  };
}

/**
 * Extracts deterministic cross-component resilience metrics summary from a hydrated simulation when active.
 */
export function extractResilienceStats(
  sim: HydratedSimulation
): ReturnType<NonNullable<HydratedSimulation["resilienceMonitor"]>["getSummary"]> | undefined {
  if (!sim.resilienceMonitor) {
    return undefined;
  }
  return deepCloneJson(sim.resilienceMonitor.getSummary());
}

export function extractConsensusStats(sim: HydratedSimulation): ConsensusSummaryView | undefined {
  if (!sim.consensusMonitor) {
    return undefined;
  }
  const raftNodes: RaftNodeComponent[] = [];
  for (const node of sim.nodes.values()) {
    if (node instanceof RaftNodeComponent) {
      raftNodes.push(node);
    }
  }
  return deepCloneJson(extractConsensusSummaryView(raftNodes, sim.consensusMonitor));
}
