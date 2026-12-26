import {
  PARADOX_CORE_VERSION,
  assertSafeJsonStructure,
  canonicalStringify,
  deepCloneJson,
  sha256Hex
} from "@paradox/core";
import { ParadoxSdkError, normalizeToSdkError } from "./errors.js";
import { createSimulationSession, runExperiment, runExperimentAsync } from "./session.js";
import {
  REPRODUCIBILITY_FORMAT_VERSION,
  type CooperativeSignal,
  type CooperativeYieldScheduler,
  type SdkReproducibilityArtifactV1,
  type SdkRunResultV1,
  type SdkWorkspaceBundleV2,
  type SessionProgressEvent
} from "./types.js";
import { SDK_BYTE_LIMITS, validateExperimentSpec } from "./validation.js";

export interface ReproduceFromArtifactOptions {
  readonly workspaceBundle?: SdkWorkspaceBundleV2 | undefined;
  readonly signal?: CooperativeSignal | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly maxSliceWallMs?: number | undefined;
  readonly maxSliceEvents?: number | undefined;
  readonly scheduler?: CooperativeYieldScheduler | undefined;
  readonly nowMs?: (() => number) | undefined;
  readonly onProgress?: ((progress: SessionProgressEvent) => void | Promise<void>) | undefined;
}

function validateAndVerifyArtifact(rawArtifact: unknown): SdkReproducibilityArtifactV1 {
  if (!rawArtifact || typeof rawArtifact !== "object" || Array.isArray(rawArtifact)) {
    throw new ParadoxSdkError("INVALID_ARGUMENT", "Reproducibility artifact must be a non-null JSON object");
  }
  let serializedBytes = 0;
  try {
    const serialized = JSON.stringify(rawArtifact);
    for (let i = 0; i < serialized.length; i += 1) {
      const code = serialized.charCodeAt(i);
      if (code <= 0x7f) {
        serializedBytes += 1;
      } else if (code <= 0x7ff) {
        serializedBytes += 2;
      } else if (code >= 0xd800 && code <= 0xdbff && i + 1 < serialized.length) {
        const next = serialized.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          serializedBytes += 4;
          i += 1;
        } else {
          serializedBytes += 3;
        }
      } else {
        serializedBytes += 3;
      }
    }
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }
  if (serializedBytes > SDK_BYTE_LIMITS.maxArtifactBytes) {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Reproducibility artifact (${String(serializedBytes)} bytes) exceeds maxArtifactBytes (${String(SDK_BYTE_LIMITS.maxArtifactBytes)})`
    );
  }
  try {
    assertSafeJsonStructure(rawArtifact);
  } catch (err) {
    throw normalizeToSdkError(err, "INVALID_ARGUMENT");
  }

  const art = deepCloneJson(rawArtifact) as Partial<SdkReproducibilityArtifactV1>;
  if (art.reproducibilityFormatVersion !== REPRODUCIBILITY_FORMAT_VERSION) {
    throw new ParadoxSdkError(
      "INCOMPATIBLE_SCHEMA",
      `Unsupported reproducibilityFormatVersion: ${String(art.reproducibilityFormatVersion)}`
    );
  }
  if (art.engineVersion !== PARADOX_CORE_VERSION) {
    throw new ParadoxSdkError(
      "INCOMPATIBLE_SNAPSHOT",
      `Artifact targets engine ${String(art.engineVersion)}, incompatible with current engine ${PARADOX_CORE_VERSION}`
    );
  }
  if (art.traceOverflowPolicy !== "RING_BUFFER" && art.traceOverflowPolicy !== "HALT_ON_LIMIT") {
    throw new ParadoxSdkError(
      "INVALID_ARGUMENT",
      `Invalid artifact traceOverflowPolicy: ${String(art.traceOverflowPolicy)}`
    );
  }

  const expCheck = validateExperimentSpec(art.experiment);
  if (!expCheck.valid || !expCheck.normalizedExperiment) {
    throw new ParadoxSdkError("INVALID_EXPERIMENT", "Reproducibility artifact contains invalid experiment definition");
  }

  const actualConfigDigest = sha256Hex(canonicalStringify(expCheck.normalizedExperiment));
  const actualCommandsDigest = sha256Hex(canonicalStringify(expCheck.normalizedExperiment.recordedCommands));
  if (art.configDigest !== actualConfigDigest || art.recordedCommandsDigest !== actualCommandsDigest) {
    throw new ParadoxSdkError(
      "SNAPSHOT_INTEGRITY_FAILED",
      "Reproducibility artifact SHA-256 configDigest or recordedCommandsDigest mismatch"
    );
  }

  return art as SdkReproducibilityArtifactV1;
}

function verifyReproducedDigests(
  expected: SdkReproducibilityArtifactV1,
  actual: SdkRunResultV1
): SdkRunResultV1 {
  if (
    expected.expectedCanonicalStateHash !== null &&
    actual.canonicalStateHash !== expected.expectedCanonicalStateHash
  ) {
    throw new ParadoxSdkError(
      "SNAPSHOT_INTEGRITY_FAILED",
      `Reproduced canonicalStateHash (${actual.canonicalStateHash}) mismatched artifact expectation (${expected.expectedCanonicalStateHash})`
    );
  }
  if (
    expected.expectedTraceDigest !== null &&
    actual.traceDigest.digest !== expected.expectedTraceDigest
  ) {
    throw new ParadoxSdkError(
      "SNAPSHOT_INTEGRITY_FAILED",
      `Reproduced traceDigest (${actual.traceDigest.digest}) mismatched artifact expectation (${expected.expectedTraceDigest})`
    );
  }
  return actual;
}

/**
 * Deterministically re-executes a verified SdkReproducibilityArtifactV1 synchronously.
 * Branched artifacts with forkAfterSeq > 0 require their companion WorkspaceBundleV2 so pre-fork history is preserved.
 */
export function reproduceFromArtifact(
  artifact: unknown,
  options: Omit<ReproduceFromArtifactOptions, "scheduler" | "maxSliceWallMs" | "maxSliceEvents"> = {}
): SdkRunResultV1 {
  const verified = validateAndVerifyArtifact(artifact);
  if (verified.branchAncestry && verified.branchAncestry.forkAfterSeq > 0) {
    if (!options.workspaceBundle) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Branched reproducibility artifact on "${verified.branchAncestry.branchId}" (forkAfterSeq=${String(verified.branchAncestry.forkAfterSeq)}) requires workspaceBundle to restore pre-fork lineage`
      );
    }
    const session = createSimulationSession(verified.experiment, {
      traceOverflowPolicy: verified.traceOverflowPolicy
    });
    try {
      session.loadWorkspaceBundle(options.workspaceBundle, verified.branchAncestry.branchId);
      const res = session.runToCompletion({
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.maxWallClockMs !== undefined ? { maxWallClockMs: options.maxWallClockMs } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {})
      });
      return verifyReproducedDigests(verified, res);
    } finally {
      session.dispose();
    }
  }

  const res = runExperiment(verified.experiment, {
    traceOverflowPolicy: verified.traceOverflowPolicy,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.maxWallClockMs !== undefined ? { maxWallClockMs: options.maxWallClockMs } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {})
  });
  return verifyReproducedDigests(verified, res);
}

/**
 * Cooperatively re-executes a verified SdkReproducibilityArtifactV1 across bounded async slices.
 */
export async function reproduceFromArtifactAsync(
  artifact: unknown,
  options: ReproduceFromArtifactOptions = {}
): Promise<SdkRunResultV1> {
  const verified = validateAndVerifyArtifact(artifact);
  if (verified.branchAncestry && verified.branchAncestry.forkAfterSeq > 0) {
    if (!options.workspaceBundle) {
      throw new ParadoxSdkError(
        "INVALID_ARGUMENT",
        `Branched reproducibility artifact on "${verified.branchAncestry.branchId}" (forkAfterSeq=${String(verified.branchAncestry.forkAfterSeq)}) requires workspaceBundle to restore pre-fork lineage`
      );
    }
    const session = createSimulationSession(verified.experiment, {
      traceOverflowPolicy: verified.traceOverflowPolicy
    });
    try {
      session.loadWorkspaceBundle(options.workspaceBundle, verified.branchAncestry.branchId);
      const res = await session.runToCompletionAsync({
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        ...(options.maxWallClockMs !== undefined ? { maxWallClockMs: options.maxWallClockMs } : {}),
        ...(options.maxSliceWallMs !== undefined ? { maxSliceWallMs: options.maxSliceWallMs } : {}),
        ...(options.maxSliceEvents !== undefined ? { maxSliceEvents: options.maxSliceEvents } : {}),
        ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
        ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
        ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {})
      });
      return verifyReproducedDigests(verified, res);
    } finally {
      session.dispose();
    }
  }

  const res = await runExperimentAsync(verified.experiment, {
    traceOverflowPolicy: verified.traceOverflowPolicy,
    ...(options.signal !== undefined ? { signal: options.signal } : {}),
    ...(options.maxWallClockMs !== undefined ? { maxWallClockMs: options.maxWallClockMs } : {}),
    ...(options.maxSliceWallMs !== undefined ? { maxSliceWallMs: options.maxSliceWallMs } : {}),
    ...(options.maxSliceEvents !== undefined ? { maxSliceEvents: options.maxSliceEvents } : {}),
    ...(options.scheduler !== undefined ? { scheduler: options.scheduler } : {}),
    ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {})
  });
  return verifyReproducedDigests(verified, res);
}
