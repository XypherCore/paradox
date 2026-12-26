import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { extname, dirname, join, resolve } from "node:path";
import process, { stderr, stdout } from "node:process";
import { fileURLToPath } from "node:url";
import { chromium } from "@playwright/test";
import { REFERENCE_LABS } from "../packages/labs/dist/index.js";
import { hydrateExperiment } from "../packages/schema/dist/index.js";
import { computeTraceDigest, computeTraceEventsDigest } from "../packages/trace/dist/index.js";
import { getLab, runLab, runLabAsync } from "../packages/sdk/dist/labs.js";

const here = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(here, "..");
const cliBinPath = join(repoRoot, "packages/cli/dist/bin.js");
const studioDistDir = join(repoRoot, "packages/studio/dist");

const MIME_BY_EXT = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml"
};

function startStaticCspServer(rootDir, htmlContent) {
  return new Promise((resolvePromise, reject) => {
    const server = createServer((req, res) => {
      const urlPath = (req.url ?? "/").split("?")[0] ?? "/";
      res.setHeader(
        "Content-Security-Policy",
        "default-src 'self'; script-src 'self'; style-src 'self'; connect-src 'none'; worker-src 'self' blob:; object-src 'none'; base-uri 'none'; form-action 'none';"
      );
      res.setHeader("X-Content-Type-Options", "nosniff");

      if (urlPath === "/" || urlPath === "/index.html") {
        const body = htmlContent ?? readFileSync(join(rootDir, "index.html"), "utf8");
        res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
        res.end(body);
        return;
      }

      const relPath = urlPath.replace(/^\/+/, "");
      const target = resolve(rootDir, relPath);
      if (!target.startsWith(resolve(rootDir)) || !existsSync(target)) {
        res.writeHead(404);
        res.end("Not found");
        return;
      }

      const ext = extname(target);
      res.writeHead(200, { "Content-Type": MIME_BY_EXT[ext] ?? "application/octet-stream" });
      res.end(readFileSync(target));
    });

    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("Failed to bind static test server"));
        return;
      }
      resolvePromise({ server, baseUrl: `http://127.0.0.1:${String(addr.port)}` });
    });
  });
}

function buildBrowserSdkWorkerBundle(tmpRoot) {
  const sdkWorkerSrc = join(tmpRoot, "sdk-worker-entry.js");
  const viteCfgPath = join(tmpRoot, "vite.sdk-worker.config.mjs");
  const outDir = join(tmpRoot, "sdk-worker-dist");

  writeFileSync(
    sdkWorkerSrc,
    `import { runLab, runLabAsync } from "@paradox/sdk/labs";
self.addEventListener("message", async (event) => {
  try {
    const { reqId, labId, mode } = event.data;
    const result = mode === "async"
      ? await runLabAsync(labId, { maxSliceEvents: 400, maxSliceWallMs: 8 })
      : runLab(labId);
    self.postMessage({
      reqId,
      ok: true,
      result: {
        status: result.termination.status,
        virtualTimeUs: result.termination.virtualTimeUs,
        eventsProcessed: result.termination.eventsProcessed,
        canonicalStateHash: result.canonicalStateHash,
        traceDigest: result.traceDigest.digest,
        generatedRequests: result.metrics.generatedRequests,
        completedRequests: result.metrics.completedRequests,
        failedRequests: result.metrics.failedRequests,
        consensusSummary: result.metrics.consensus
          ? {
              invariantViolationsTotal: result.metrics.consensus.invariantViolationsTotal,
              maxCommitIndex: result.metrics.consensus.maxCommitIndex,
              maxLastApplied: result.metrics.consensus.maxLastApplied
            }
          : null
      }
    });
  } catch (err) {
    self.postMessage({
      reqId: event.data?.reqId ?? -1,
      ok: false,
      error: err instanceof Error ? err.message : String(err)
    });
  }
});
`,
    "utf8"
  );

  writeFileSync(
    join(tmpRoot, "harness.js"),
    `window.runSdkWorkerCase = function (workerPath, payload) {
  return new Promise((resolve, reject) => {
    const worker = new Worker(workerPath, { type: "module" });
    worker.onmessage = (ev) => {
      worker.terminate();
      if (!ev.data?.ok) {
        reject(new Error(ev.data?.error ?? "SDK worker failed"));
        return;
      }
      resolve(ev.data.result);
    };
    worker.onerror = (ev) => {
      worker.terminate();
      reject(new Error(ev.message || "SDK worker runtime error"));
    };
    worker.postMessage(payload);
  });
};
`,
    "utf8"
  );

  writeFileSync(
    viteCfgPath,
    `export default {
  build: {
    outDir: ${JSON.stringify(outDir)},
    emptyOutDir: true,
    sourcemap: false,
    minify: false,
    lib: {
      entry: ${JSON.stringify(sdkWorkerSrc)},
      formats: ["es"],
      fileName: () => "sdk-runner.worker.js"
    }
  },
  resolve: {
    alias: {
      "@paradox/core": ${JSON.stringify(join(repoRoot, "packages/core/dist/index.js"))},
      "@paradox/trace": ${JSON.stringify(join(repoRoot, "packages/trace/dist/index.js"))},
      "@paradox/metrics": ${JSON.stringify(join(repoRoot, "packages/metrics/dist/index.js"))},
      "@paradox/faults": ${JSON.stringify(join(repoRoot, "packages/faults/dist/index.js"))},
      "@paradox/resilience": ${JSON.stringify(join(repoRoot, "packages/resilience/dist/index.js"))},
      "@paradox/components": ${JSON.stringify(join(repoRoot, "packages/components/dist/index.js"))},
      "@paradox/protocols": ${JSON.stringify(join(repoRoot, "packages/protocols/dist/index.js"))},
      "@paradox/schema": ${JSON.stringify(join(repoRoot, "packages/schema/dist/index.js"))},
      "@paradox/branching": ${JSON.stringify(join(repoRoot, "packages/branching/dist/index.js"))},
      "@paradox/labs": ${JSON.stringify(join(repoRoot, "packages/labs/dist/index.js"))},
      "@paradox/sdk/labs": ${JSON.stringify(join(repoRoot, "packages/sdk/dist/labs.js"))},
      "@paradox/sdk": ${JSON.stringify(join(repoRoot, "packages/sdk/dist/index.js"))}
    }
  }
};
`,
    "utf8"
  );

  execFileSync(join(repoRoot, "node_modules/.bin/vite"), ["build", "--config", viteCfgPath], {
    cwd: repoRoot,
    stdio: "pipe"
  });
  writeFileSync(join(outDir, "harness.js"), readFileSync(join(tmpRoot, "harness.js"), "utf8"), "utf8");
  return outDir;
}

function findStudioWorkerRelativePath() {
  const assetsDir = join(studioDistDir, "assets");
  const files = readdirSync(assetsDir);
  const match = files.find((f) => /^simulation\.worker-.*\.js$/.test(f));
  if (!match) {
    throw new Error(`Unable to locate compiled simulation.worker-*.js in ${assetsDir}`);
  }
  return `/assets/${match}`;
}

function extractConsensusTuple(metricsConsensus) {
  if (!metricsConsensus) return null;
  return {
    invariantViolationsTotal: metricsConsensus.invariantViolationsTotal,
    maxCommitIndex: metricsConsensus.maxCommitIndex,
    maxLastApplied: metricsConsensus.maxLastApplied
  };
}

function assertParityFields(pathLabel, labId, actual, baseline) {
  const fields = [
    ["status", actual.status, baseline.status],
    ["virtualTimeUs", actual.virtualTimeUs, baseline.virtualTimeUs],
    ["eventsProcessed", actual.eventsProcessed, baseline.eventsProcessed],
    ["canonicalStateHash", actual.canonicalStateHash, baseline.canonicalStateHash],
    ["traceDigest", actual.traceDigest, baseline.traceDigest],
    ["generatedRequests", actual.generatedRequests, baseline.generatedRequests],
    ["completedRequests", actual.completedRequests, baseline.completedRequests],
    ["failedRequests", actual.failedRequests, baseline.failedRequests]
  ];
  for (const [fieldName, gotVal, expVal] of fields) {
    if (gotVal !== expVal) {
      throw new Error(`[${labId}] ${pathLabel} mismatch on ${fieldName}: got ${String(gotVal)}, expected ${String(expVal)}`);
    }
  }
  const expCons = JSON.stringify(baseline.consensusSummary);
  const gotCons = JSON.stringify(actual.consensusSummary);
  if (gotCons !== expCons) {
    throw new Error(`[${labId}] ${pathLabel} consensus summary mismatch: got ${gotCons}, expected ${expCons}`);
  }
}

async function main() {
  const tmpRoot = mkdtempSync(join(tmpdir(), "paradox-cross-runtime-"));
  let sdkServer = null;
  let studioServer = null;
  let browser = null;

  try {
    const sdkWorkerOutDir = buildBrowserSdkWorkerBundle(tmpRoot);
    sdkServer = await startStaticCspServer(
      sdkWorkerOutDir,
      `<!doctype html><html><head><title>SDK Worker Parity</title></head><body><script src="/harness.js"></script></body></html>`
    );

    const studioWorkerUrlPath = findStudioWorkerRelativePath();
    studioServer = await startStaticCspServer(studioDistDir);

    browser = await chromium.launch({ headless: true });
    const sdkContext = await browser.newContext();
    const sdkPage = await sdkContext.newPage();
    const sdkNetworkErrors = [];
    sdkPage.on("pageerror", (e) => sdkNetworkErrors.push(`pageerror: ${e.message}`));
    sdkPage.on("console", (msg) => {
      if (msg.type() === "error") sdkNetworkErrors.push(`console.error: ${msg.text()}`);
    });
    sdkPage.on("request", (req) => {
      if (!req.url().startsWith(sdkServer.baseUrl)) {
        sdkNetworkErrors.push(`outbound request: ${req.url()}`);
      }
    });
    await sdkPage.goto(sdkServer.baseUrl);

    const studioContext = await browser.newContext();
    const studioPage = await studioContext.newPage();
    const studioNetworkErrors = [];
    studioPage.on("pageerror", (e) => studioNetworkErrors.push(`pageerror: ${e.message}`));
    studioPage.on("console", (msg) => {
      if (msg.type() === "error") studioNetworkErrors.push(`console.error: ${msg.text()}`);
    });
    studioPage.on("request", (req) => {
      if (!req.url().startsWith(studioServer.baseUrl)) {
        studioNetworkErrors.push(`outbound request: ${req.url()}`);
      }
    });
    await studioPage.goto(studioServer.baseUrl);

    const perLabResults = [];
    for (const lab of REFERENCE_LABS) {
      // 1. Direct Node engine baseline
      const nodeSim = hydrateExperiment(lab.definition);
      const nodeOut = nodeSim.engine.runToCompletion();
      const nodeTraceDigest = computeTraceDigest(nodeSim.trace);
      const nodeMetrics = nodeSim.metrics.getSummary(nodeOut.virtualTimeUs);
      const baseline = {
        status: nodeOut.status,
        virtualTimeUs: nodeOut.virtualTimeUs,
        eventsProcessed: nodeOut.eventsProcessed,
        canonicalStateHash: nodeOut.canonicalStateHash,
        traceDigest: nodeTraceDigest,
        generatedRequests: nodeMetrics.generatedRequests,
        completedRequests: nodeMetrics.completedRequests,
        failedRequests: nodeMetrics.failedRequests,
        consensusSummary: extractConsensusTuple(nodeMetrics.consensus)
      };

      // 2. SDK Sync
      const sdkSyncRes = runLab(lab.id);
      assertParityFields(
        "SDK Sync",
        lab.id,
        {
          status: sdkSyncRes.termination.status,
          virtualTimeUs: sdkSyncRes.termination.virtualTimeUs,
          eventsProcessed: sdkSyncRes.termination.eventsProcessed,
          canonicalStateHash: sdkSyncRes.canonicalStateHash,
          traceDigest: sdkSyncRes.traceDigest.digest,
          generatedRequests: sdkSyncRes.metrics.generatedRequests,
          completedRequests: sdkSyncRes.metrics.completedRequests,
          failedRequests: sdkSyncRes.metrics.failedRequests,
          consensusSummary: extractConsensusTuple(sdkSyncRes.metrics.consensus)
        },
        baseline
      );

      // 3. SDK Async (tiny slice budget maxSliceEvents=7 & default 2000)
      for (const [sliceName, sliceOpts] of [
        ["SDK Async (slice=7)", { maxSliceEvents: 7, maxSliceWallMs: 1 }],
        ["SDK Async (slice=2000)", { maxSliceEvents: 2_000, maxSliceWallMs: 8 }]
      ]) {
        const sdkAsyncRes = await runLabAsync(lab.id, sliceOpts);
        assertParityFields(
          sliceName,
          lab.id,
          {
            status: sdkAsyncRes.termination.status,
            virtualTimeUs: sdkAsyncRes.termination.virtualTimeUs,
            eventsProcessed: sdkAsyncRes.termination.eventsProcessed,
            canonicalStateHash: sdkAsyncRes.canonicalStateHash,
            traceDigest: sdkAsyncRes.traceDigest.digest,
            generatedRequests: sdkAsyncRes.metrics.generatedRequests,
            completedRequests: sdkAsyncRes.metrics.completedRequests,
            failedRequests: sdkAsyncRes.metrics.failedRequests,
            consensusSummary: extractConsensusTuple(sdkAsyncRes.metrics.consensus)
          },
          baseline
        );
      }

      // 4. SDK inside Real Chromium Web Worker under strict CSP connect-src 'none'
      const sdkWorkerRes = await sdkPage.evaluate(
        async ({ id }) => {
          return await globalThis.window.runSdkWorkerCase("/sdk-runner.worker.js", {
            reqId: id,
            labId: id,
            mode: "async"
          });
        },
        { id: lab.id }
      );
      assertParityFields("SDK Chromium Web Worker", lab.id, sdkWorkerRes, baseline);

      // 5. Studio built simulation.worker inside Real Chromium Web Worker under strict CSP
      const studioWorkerRaw = await studioPage.evaluate(
        async ({ workerPath, definition }) => {
          return await new Promise((resolve, reject) => {
            const WorkerCtor = globalThis.Worker;
            const worker = new WorkerCtor(workerPath, { type: "module" });
            const collectedTrace = [];
            let traceTruncated = false;
            let traceEvictedCount = 0;
            let initAcked = false;
            let reqSeq = 0;

            const isTerminal = (s) =>
              s === "COMPLETED_BY_CONDITION" ||
              s === "ABORTED_LIMIT_EXCEEDED" ||
              s === "ABORTED_SAFETY_TIMEOUT" ||
              s === "ABORTED_USER_CANCEL" ||
              s === "FAILED_INTERNAL";

            worker.onerror = (ev) => {
              worker.terminate();
              reject(new Error(ev.message || "Studio worker error"));
            };

            worker.onmessage = (ev) => {
              const msg = ev.data;
              if (msg.type === "ERROR") {
                worker.terminate();
                reject(new Error(`${msg.error.code}: ${msg.error.message}`));
                return;
              }
              if (msg.type === "ACK" && !initAcked) {
                initAcked = true;
                reqSeq += 1;
                worker.postMessage({ type: "RUN", requestId: `r-${reqSeq}`, speed: "MAX" });
                return;
              }
              if (msg.type === "TELEMETRY") {
                const snap = msg.snapshot;
                if (snap.traceReset) {
                  collectedTrace.length = 0;
                }
                for (const t of snap.traceDelta) {
                  collectedTrace.push(t);
                }
                traceTruncated = snap.traceTruncated;
                traceEvictedCount = snap.traceEvictedCount;
                if (isTerminal(snap.runStatus)) {
                  worker.terminate();
                  resolve({
                    status: snap.runStatus,
                    virtualTimeUs: snap.virtualTimeUs,
                    eventsProcessed: snap.eventsProcessed,
                    canonicalStateHash: snap.canonicalStateHash,
                    generatedRequests: snap.metrics.generatedRequests,
                    completedRequests: snap.metrics.completedRequests,
                    failedRequests: snap.metrics.failedRequests,
                    traceEvents: collectedTrace,
                    traceTruncated,
                    traceEvictedCount,
                    consensusSummary: snap.metrics.consensus
                      ? {
                          invariantViolationsTotal: snap.metrics.consensus.invariantViolationsTotal,
                          maxCommitIndex: snap.metrics.consensus.maxCommitIndex,
                          maxLastApplied: snap.metrics.consensus.maxLastApplied
                        }
                      : null
                  });
                }
              }
            };

            reqSeq += 1;
            worker.postMessage({
              type: "INIT",
              requestId: `r-${reqSeq}`,
              experiment: definition
            });
          });
        },
        { workerPath: studioWorkerUrlPath, definition: getLab(lab.id).definition }
      );

      const studioTraceDigest = computeTraceEventsDigest(
        studioWorkerRaw.traceEvents,
        "RING_BUFFER",
        studioWorkerRaw.traceTruncated,
        studioWorkerRaw.traceEvictedCount
      );
      assertParityFields(
        "Studio Chromium Web Worker",
        lab.id,
        {
          ...studioWorkerRaw,
          traceDigest: studioTraceDigest
        },
        baseline
      );

      // 6. CLI subprocess execution
      const cliProc = spawnSync(process.execPath, [cliBinPath, "labs", "run", lab.id, "--json", "--quiet"], {
        cwd: repoRoot,
        encoding: "utf8",
        maxBuffer: 16 * 1024 * 1024
      });
      if (cliProc.status !== 0) {
        throw new Error(`[${lab.id}] CLI failed (${String(cliProc.status)}): ${cliProc.stderr}`);
      }
      const cliOut = JSON.parse(cliProc.stdout);
      assertParityFields(
        "CLI Subprocess",
        lab.id,
        {
          status: cliOut.termination.status,
          virtualTimeUs: cliOut.termination.virtualTimeUs,
          eventsProcessed: cliOut.termination.eventsProcessed,
          canonicalStateHash: cliOut.canonicalStateHash,
          traceDigest: cliOut.traceDigest.digest,
          generatedRequests: cliOut.metrics.generatedRequests,
          completedRequests: cliOut.metrics.completedRequests,
          failedRequests: cliOut.metrics.failedRequests,
          consensusSummary: extractConsensusTuple(cliOut.metrics.consensus)
        },
        baseline
      );

      perLabResults.push({
        id: lab.id,
        schemaVersion: lab.definition.schemaVersion,
        eventsProcessed: baseline.eventsProcessed,
        hashPrefix: baseline.canonicalStateHash.slice(0, 12)
      });
    }

    if (sdkNetworkErrors.length > 0 || studioNetworkErrors.length > 0) {
      throw new Error(
        `CSP/Runtime violations detected: sdk=${JSON.stringify(sdkNetworkErrors)} studio=${JSON.stringify(studioNetworkErrors)}`
      );
    }

    stdout.write(
      `${JSON.stringify(
        {
          verifyCrossRuntimeParity: "PASS",
          labsVerified: perLabResults.length,
          pathsVerifiedPerLab: [
            "Direct Engine (Node)",
            "SDK Sync (Node)",
            "SDK Async (maxSliceEvents=7 & 2000)",
            "SDK Bundled Web Worker (Chromium CSP)",
            "Studio simulation.worker (Chromium CSP)",
            "CLI Subprocess (paradox labs run)"
          ],
          sampleChecksums: [perLabResults[0], perLabResults[5], perLabResults[11], perLabResults[19], perLabResults[28]]
        },
        null,
        2
      )}\n`
    );
  } finally {
    if (browser) {
      await browser.close();
    }
    await new Promise((resolveClose) => (sdkServer ? sdkServer.server.close(resolveClose) : resolveClose()));
    await new Promise((resolveClose) => (studioServer ? studioServer.server.close(resolveClose) : resolveClose()));
    rmSync(tmpRoot, { recursive: true, force: true });
  }
}

main().catch((err) => {
  stderr.write(`${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
  process.exitCode = 1;
});
