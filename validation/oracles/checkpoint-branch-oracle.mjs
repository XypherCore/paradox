import { independentCanonicalStringify, independentSha256Hex } from "./digest-oracle.mjs";
import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "checkpoint-branch-oracle";

const FORBIDDEN_CHECKPOINT_STATUSES = new Set([
  "ABORTED_SAFETY_TIMEOUT",
  "ABORTED_USER_CANCEL",
  "FAILED_INTERNAL"
]);

function buildSnapshotBodyWithoutIntegrity(snapshot) {
  const { integrity: _ignored, ...rest } = snapshot;
  return rest;
}

/**
 * Independently verifies SimulationSnapshotV2 integrity digest (distinct from canonicalStateHash),
 * format/engine compatibility, abort checkpoint gating, and branch ancestry/mutation lineage.
 */
export function verifyCheckpointAndBranchInvariants(payload) {
  return safeExecuteCheck(ORACLE_ID, "checkpoint-and-branch-invariants", true, () => {
    if (!payload || typeof payload !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "checkpoint-and-branch-invariants",
        outcome: OUTCOME.ERROR,
        summary: "Missing checkpoint/branch payload",
        findings: [makeFinding("INVALID_INPUT", "Expected object payload")]
      });
    }

    const {
      expectedEngineVersion,
      checkpoints = [],
      branches = [],
      parentImmutabilityChecks = [],
      canonicalStateHash = null
    } = payload;

    if (checkpoints.length === 0 && branches.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "checkpoint-and-branch-invariants",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "No checkpoints or branches supplied",
        findings: [makeFinding("EMPTY_WORKSPACE", "Supply at least one checkpoint or branch")]
      });
    }

    const findings = [];
    const branchMap = new Map(branches.map((b) => [b.branchId, b]));
    const ckptMap = new Map(checkpoints.map((c) => [c.checkpointId, c]));

    for (const ckpt of checkpoints) {
      const snap = ckpt.snapshot;
      if (!snap || typeof snap !== "object") {
        findings.push(makeFinding("MISSING_SNAPSHOT", `Checkpoint "${ckpt.checkpointId}" lacks snapshot`));
        continue;
      }
      if (snap.snapshotFormatVersion !== 2) {
        findings.push(
          makeFinding("INVALID_SNAPSHOT_FORMAT_VERSION", `Checkpoint "${ckpt.checkpointId}" format=${String(snap.snapshotFormatVersion)} (expected 2)`)
        );
      }
      if (typeof expectedEngineVersion === "string" && snap.engineVersion !== expectedEngineVersion) {
        findings.push(
          makeFinding("SNAPSHOT_ENGINE_VERSION_MISMATCH", `Checkpoint "${ckpt.checkpointId}" engineVersion="${String(snap.engineVersion)}" != "${expectedEngineVersion}"`)
        );
      }
      const status = snap.kernelSnapshot?.runStatus;
      if (FORBIDDEN_CHECKPOINT_STATUSES.has(status)) {
        findings.push(
          makeFinding("FORBIDDEN_ABORTED_CHECKPOINT", `Checkpoint "${ckpt.checkpointId}" captured from forbidden runStatus="${status}"`)
        );
      }

      const body = buildSnapshotBodyWithoutIntegrity(snap);
      const expectedDigest = independentSha256Hex(independentCanonicalStringify(body));
      const actualDigest = snap.integrity?.snapshotDigest;
      if (snap.integrity?.algorithm !== "SHA-256" || actualDigest !== expectedDigest) {
        findings.push(
          makeFinding("SNAPSHOT_INTEGRITY_MISMATCH", `Checkpoint "${ckpt.checkpointId}" snapshotDigest mismatch`, {
            checkpointId: ckpt.checkpointId,
            actual: actualDigest,
            expected: expectedDigest
          })
        );
      }
      // Explicitly guard against conflating snapshot integrity digest with simulation canonicalStateHash!
      if (typeof canonicalStateHash === "string" && actualDigest === canonicalStateHash) {
        findings.push(
          makeFinding("DIGEST_CONFLATION", `Checkpoint "${ckpt.checkpointId}" conflates snapshotDigest with canonicalStateHash`)
        );
      }
    }

    // Check parent checkpoint immutability checks (before vs after child mutations/runs)
    for (const chk of parentImmutabilityChecks) {
      if (chk.digestBefore !== chk.digestAfter) {
        findings.push(
          makeFinding("PARENT_CHECKPOINT_MUTATED", `Parent checkpoint "${chk.checkpointId}" changed digest across child operations`)
        );
      }
    }

    // Branch DAG acyclicity + cumulative ancestry mutation verification
    for (const branch of branches) {
      const seen = new Set();
      const chain = [];
      let cursor = branch;
      let cycleFound = false;
      while (cursor) {
        if (seen.has(cursor.branchId)) {
          findings.push(makeFinding("BRANCH_ANCESTRY_CYCLE", `Cycle detected in branch ancestry at "${cursor.branchId}"`));
          cycleFound = true;
          break;
        }
        seen.add(cursor.branchId);
        chain.push(cursor);
        if (cursor.parentBranchId === null) {
          cursor = null;
        } else {
          const parent = branchMap.get(cursor.parentBranchId);
          if (!parent) {
            findings.push(
              makeFinding("MISSING_PARENT_BRANCH", `Branch "${cursor.branchId}" references missing parent "${cursor.parentBranchId}"`)
            );
            cursor = null;
          } else {
            cursor = parent;
          }
        }
      }

      if (branch.forkCheckpointId !== null && !ckptMap.has(branch.forkCheckpointId)) {
        findings.push(
          makeFinding("MISSING_FORK_CHECKPOINT", `Branch "${branch.branchId}" references missing forkCheckpointId "${branch.forkCheckpointId}"`)
        );
      }

      if (!cycleFound && branch.headCheckpointId && ckptMap.has(branch.headCheckpointId)) {
        const headCkpt = ckptMap.get(branch.headCheckpointId);
        chain.reverse();
        const expectedMutations = chain.flatMap((node) => node.appliedMutations ?? []);
        const actualMutations = headCkpt.snapshot?.branchMutationsApplied ?? [];
        if (
          independentCanonicalStringify(actualMutations) !==
          independentCanonicalStringify(expectedMutations)
        ) {
          findings.push(
            makeFinding(
              "ANCESTRY_MUTATIONS_MISMATCH",
              `Branch "${branch.branchId}" head checkpoint records ${String(actualMutations.length)} cumulative mutation(s), expected ${String(expectedMutations.length)}`,
              { branchId: branch.branchId, actualCount: actualMutations.length, expectedCount: expectedMutations.length }
            )
          );
        }
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "checkpoint-and-branch-invariants",
        outcome: OUTCOME.FAIL,
        summary: `Checkpoint/branch check failed with ${String(findings.length)} finding(s)`,
        findings,
        metrics: { checkpointsChecked: checkpoints.length, branchesChecked: branches.length }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "checkpoint-and-branch-invariants",
      outcome: OUTCOME.PASS,
      summary: `Verified ${String(checkpoints.length)} checkpoint(s) and ${String(branches.length)} branch(es) with independent digest, immutability, and ancestry checks`,
      metrics: { checkpointsChecked: checkpoints.length, branchesChecked: branches.length }
    });
  });
}
