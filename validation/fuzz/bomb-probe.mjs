import { Buffer } from "node:buffer";
import { performance } from "node:perf_hooks";
import process, { stdout } from "node:process";
import { safeParseExperimentJson } from "../../packages/schema/dist/index.js";

function probe(label, raw, maxBytes) {
  const t0 = performance.now();
  const h0 = process.memoryUsage();
  let outcome = "ACCEPTED";
  let errMessage = null;
  try {
    safeParseExperimentJson(raw, maxBytes);
  } catch (err) {
    outcome = `REJECTED:${err && typeof err === "object" && "code" in err ? String(err.code) : "ERR"}`;
    errMessage = err instanceof Error ? err.message : String(err);
  }
  const h1 = process.memoryUsage();
  return {
    label,
    bytes: Buffer.byteLength(raw),
    ms: Number((performance.now() - t0).toFixed(2)),
    heapDeltaMiB: Number(((h1.heapUsed - h0.heapUsed) / 1048576).toFixed(2)),
    rssDeltaMiB: Number(((h1.rss - h0.rss) / 1048576).toFixed(2)),
    outcome,
    errMessage
  };
}

const results = [
  probe("2MiB_array_empty_obj_699k", `[${"{},".repeat(699_000)}{}]`, 2_097_152),
  probe("16MiB_array_empty_obj_5.59M", `[${"{},".repeat(5_590_000)}{}]`, 16_777_216),
  probe("depth32_valid_json", `${"[".repeat(32)}1${"]".repeat(32)}`, 2_097_152),
  probe("depth33_rejected_json", `${"[".repeat(33)}1${"]".repeat(33)}`, 2_097_152),
  probe("string_with_fake_braces", JSON.stringify({ note: "{[".repeat(60_000) }), 2_097_152)
];

stdout.write(`${JSON.stringify({ probe: "R-01-post-fix", results }, null, 2)}\n`);
