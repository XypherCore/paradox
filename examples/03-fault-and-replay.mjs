#!/usr/bin/env node
// Interactive live fault injection + deterministic SdkReproducibilityArtifactV1 export and replay.
import assert from "node:assert/strict";
import { stdout } from "node:process";
import {
  createSimulationSession,
  reproduceFromArtifactAsync
} from "../packages/sdk/dist/index.js";
import { getLab } from "../packages/sdk/dist/labs.js";

const lab = getLab("lab-01-healthy-three-tier");
assert.ok(lab);

const session = createSimulationSession(lab.definition);
let recordedResult;
let artifact;

try {
  // Advance past initial warm-up, then inject a live asymmetric directional partition
  session.step(45);
  session.injectFault({
    type: "LINK_DISCONNECT",
    targetId: "link-lb-app1",
    direction: "FORWARD"
  });
  session.step(20);
  session.injectFault({
    type: "LINK_RECONNECT",
    targetId: "link-lb-app1",
    direction: "BOTH"
  });

  recordedResult = session.runToCompletion();
  artifact = session.exportReproducibilityArtifact();
} finally {
  session.dispose();
}

assert.equal(recordedResult.termination.status, "COMPLETED_BY_CONDITION");
assert.equal(artifact.experiment.recordedCommands.length, 2);

const replayedResult = await reproduceFromArtifactAsync(artifact, {
  maxSliceEvents: 250,
  maxSliceWallMs: 8
});

assert.equal(replayedResult.canonicalStateHash, recordedResult.canonicalStateHash);
assert.equal(replayedResult.traceDigest.digest, recordedResult.traceDigest.digest);
assert.equal(
  replayedResult.reproducibility.recordedCommandsDigest,
  recordedResult.reproducibility.recordedCommandsDigest
);

stdout.write(
  `${JSON.stringify(
    {
      example: "03-fault-and-replay",
      recordedCommands: artifact.experiment.recordedCommands.length,
      failedRequestsUnderFault: recordedResult.metrics.failedRequests,
      canonicalStateHash: recordedResult.canonicalStateHash,
      replayHashMatched: replayedResult.canonicalStateHash === recordedResult.canonicalStateHash,
      replayTraceDigestMatched: replayedResult.traceDigest.digest === recordedResult.traceDigest.digest
    },
    null,
    2
  )}\n`
);
