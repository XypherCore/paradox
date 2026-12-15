#!/usr/bin/env node
// Inside the PARADOX monorepo this imports the built @paradox/sdk entrypoint.
// In an isolated consumer project with packed tarballs, import from "@xyphercore/paradox" and "@xyphercore/paradox/labs".
import assert from "node:assert/strict";
import { stdout } from "node:process";
import { SDK_VERSION } from "../packages/sdk/dist/index.js";
import { getLab, listLabs, runLab, runLabAsync } from "../packages/sdk/dist/labs.js";

const catalog = listLabs();
const consensusLabs = listLabs({ schemaVersion: "1.3.0" });
assert.equal(catalog.length, 29);
assert.equal(consensusLabs.length, 10);

const targetLab = getLab("lab-01-healthy-three-tier");
assert.ok(targetLab, "Expected Lab 01 descriptor and definition");

const syncResult = runLab(targetLab.descriptor.id);
const asyncResult = await runLabAsync(targetLab.descriptor.id, {
  maxSliceEvents: 250,
  maxSliceWallMs: 8
});

assert.equal(syncResult.termination.status, "COMPLETED_BY_CONDITION");
assert.equal(asyncResult.canonicalStateHash, syncResult.canonicalStateHash);
assert.equal(asyncResult.traceDigest.digest, syncResult.traceDigest.digest);

stdout.write(
  `${JSON.stringify(
    {
      example: "01-headless-lab",
      sdkVersion: SDK_VERSION,
      catalogCount: catalog.length,
      consensusLabCount: consensusLabs.length,
      labId: targetLab.descriptor.id,
      status: syncResult.termination.status,
      eventsProcessed: syncResult.termination.eventsProcessed,
      completedRequests: syncResult.metrics.completedRequests,
      canonicalStateHash: syncResult.canonicalStateHash,
      syncAsyncParity: asyncResult.canonicalStateHash === syncResult.canonicalStateHash,
      asyncSlicesExecuted: asyncResult.executionTelemetry.slicesExecuted
    },
    null,
    2
  )}\n`
);
