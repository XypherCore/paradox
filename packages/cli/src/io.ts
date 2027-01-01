import { randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  createReadStream,
  fstatSync,
  fsyncSync,
  lstatSync,
  openSync,
  realpathSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync
} from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { createMacrotaskYieldScheduler, type CooperativeYieldScheduler } from "@paradox/sdk";
import { CliFailureError, EXIT_CODES } from "./exit-codes.js";

let tempCounter = 0;

function mapFsError(err: unknown, contextPath: string, operation: string): CliFailureError {
  const nodeErr = err as { readonly code?: string; readonly message?: string };
  const errCode = nodeErr?.code ?? "FS_ERROR";
  const msg = nodeErr?.message ?? String(err);
  if (errCode === "EISDIR") {
    return new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "PATH_IS_DIRECTORY",
      `${operation} failed: "${contextPath}" is a directory`,
      { category: "VALIDATION", causeCode: errCode, path: contextPath }
    );
  }
  return new CliFailureError(
    EXIT_CODES.RUNTIME_IO_ERROR,
    "IO_ERROR",
    `${operation} failed for "${contextPath}": ${msg}`,
    { category: "IO", causeCode: errCode, path: contextPath }
  );
}

/**
 * Reads UTF-8 text from a file path or stdin (`"-"`), enforcing `maxBytes` incrementally
 * per chunk rather than relying on `stat.size`.
 */
export async function readInputWithByteLimit(options: {
  readonly source: string;
  readonly maxBytes: number;
  readonly label: string;
  readonly stdinStream?: AsyncIterable<Buffer | string> & { destroy?: () => void };
}): Promise<string> {
  const { source, maxBytes, label } = options;
  if (typeof source !== "string" || source.length === 0) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "MISSING_INPUT",
      `${label} path must be non-empty`
    );
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      `${label} byte limit must be a safe integer >= 1`
    );
  }

  let stream: AsyncIterable<Buffer | string> & { destroy?: () => void };
  if (source === "-") {
    stream = options.stdinStream ?? process.stdin;
  } else {
    let fd: number | null = null;
    try {
      // H-09: Open non-blocking and inspect the opened FD (fstatSync) so FIFOs/devices cannot hang or race path checks.
      const nonBlockFlag = typeof constants.O_NONBLOCK === "number" ? constants.O_NONBLOCK : 0;
      fd = openSync(source, constants.O_RDONLY | nonBlockFlag);
      const st = fstatSync(fd);
      if (st.isDirectory()) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "PATH_IS_DIRECTORY",
          `${label} path "${source}" is a directory`,
          { category: "VALIDATION", path: source }
        );
      }
      if (!st.isFile()) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "INPUT_NOT_REGULAR_FILE",
          `${label} path "${source}" is not a regular file`,
          { category: "VALIDATION", path: source }
        );
      }
      stream = createReadStream("", { fd, autoClose: true, highWaterMark: 64 * 1024 });
      fd = null;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // ignore close cleanup failure
        }
      }
      if (err instanceof CliFailureError) {
        throw err;
      }
      throw mapFsError(err, source, `Reading ${label}`);
    }
  }

  const chunks: Buffer[] = [];
  let totalBytes = 0;
  try {
    for await (const chunk of stream) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        if (typeof stream.destroy === "function" && source !== "-") {
          stream.destroy();
        }
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "INPUT_TOO_LARGE",
          `${label} exceeded ${String(maxBytes)} byte limit`,
          { category: "VALIDATION", causeCode: "IMPORT_TOO_LARGE", path: source }
        );
      }
      chunks.push(buf);
    }
  } catch (err) {
    if (err instanceof CliFailureError) {
      throw err;
    }
    throw mapFsError(err, source, `Reading ${label}`);
  }

  // UQ-042: Strict UTF-8 decoding; malformed byte sequences return INVALID_INPUT_OR_COMPATIBILITY (exit code 5).
  const combined = Buffer.concat(chunks, totalBytes);
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(combined);
  } catch {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_UTF8",
      `${label} contains invalid UTF-8 byte sequence`,
      { category: "VALIDATION", path: source }
    );
  }
}

export function resolveCanonicalTargetPath(rawPath: string): {
  readonly canonicalPath: string;
  readonly parentRealPath: string;
  readonly targetName: string;
} {
  const abs = resolve(rawPath);
  const parent = dirname(abs);
  const name = basename(abs);

  let parentReal: string;
  try {
    const parentStat = statSync(parent);
    if (!parentStat.isDirectory()) {
      throw new CliFailureError(
        EXIT_CODES.RUNTIME_IO_ERROR,
        "IO_ERROR",
        `Output parent directory "${parent}" is not a directory`,
        { category: "IO", path: rawPath }
      );
    }
    parentReal = realpathSync(parent);
  } catch (err) {
    if (err instanceof CliFailureError) {
      throw err;
    }
    throw mapFsError(err, parent, "Inspecting output directory");
  }

  try {
    const existingLstat = lstatSync(abs);
    if (existingLstat.isDirectory()) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_IS_DIRECTORY",
        `Output path "${rawPath}" resolves to an existing directory`,
        { category: "VALIDATION", path: rawPath }
      );
    }
    if (!existingLstat.isFile() && !existingLstat.isSymbolicLink()) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_NOT_REGULAR_FILE",
        `Output path "${rawPath}" resolves to a non-regular file (atomic writes require a regular file target)`,
        { category: "VALIDATION", path: rawPath }
      );
    }
    if (existingLstat.isSymbolicLink()) {
      // UQ-041 Option B: Explicitly reject symlink output targets (both live and dangling).
      // Residual POSIX TOCTOU limitations (R-04) without portable openat(O_NOFOLLOW) are documented in THREAT_MODEL.md.
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_IS_SYMLINK",
        `Refusing to write to symlink output target "${rawPath}"`,
        { category: "VALIDATION", path: rawPath }
      );
    }
  } catch (err) {
    if (err instanceof CliFailureError) {
      throw err;
    }
    const code = (err as { readonly code?: string })?.code;
    if (code && code !== "ENOENT") {
      throw mapFsError(err, rawPath, "Inspecting output target");
    }
  }

  return { canonicalPath: join(parentReal, name), parentRealPath: parentReal, targetName: name };
}

function resolveCanonicalInputPath(rawPath: string): string | null {
  if (rawPath === "-") {
    return null;
  }
  const abs = resolve(rawPath);
  try {
    return realpathSync(abs);
  } catch {
    const parent = dirname(abs);
    try {
      return join(realpathSync(parent), basename(abs));
    } catch {
      return abs;
    }
  }
}

export interface OutputPathEntry {
  readonly flagName: string;
  readonly path: string;
}

/**
 * Validates that output targets exist in valid parent directories, are non-directories,
 * do not overwrite any non-stdin input files, and do not collide with one another.
 */
function getDevInoKey(rawPath: string): string | null {
  try {
    const st = statSync(rawPath, { bigint: true });
    if (st.ino === 0n) return null;
    return `${String(st.dev)}:${String(st.ino)}`;
  } catch {
    return null;
  }
}

export function preflightOutputPaths(
  inputPaths: readonly string[],
  outputEntries: readonly OutputPathEntry[]
): ReadonlyMap<string, string> {
  const inputCanonicals = new Set<string>();
  const inputInodes = new Set<string>();
  for (const inp of inputPaths) {
    const resolved = resolveCanonicalInputPath(inp);
    if (resolved !== null) {
      inputCanonicals.add(resolved);
      const devIno = getDevInoKey(inp);
      if (devIno !== null) inputInodes.add(devIno);
    }
  }

  const seenOutputs = new Map<string, string>();
  const seenOutputInodes = new Map<string, string>();
  const resolvedMap = new Map<string, string>();

  for (const entry of outputEntries) {
    if (entry.path.trim().length === 0) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        `Flag --${entry.flagName} must be a non-empty file path`
      );
    }
    const info = resolveCanonicalTargetPath(entry.path);
    const outInode = getDevInoKey(info.canonicalPath);
    if (inputCanonicals.has(info.canonicalPath) || (outInode !== null && inputInodes.has(outInode))) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_OVERWRITES_INPUT",
        `Refusing to overwrite input path "${entry.path}" via --${entry.flagName}`,
        { category: "VALIDATION", path: entry.path }
      );
    }
    const priorFlag =
      seenOutputs.get(info.canonicalPath) ??
      (outInode !== null ? seenOutputInodes.get(outInode) : undefined);
    if (priorFlag !== undefined) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_PATH_COLLISION",
        `Output collision between --${priorFlag} and --${entry.flagName} targeting "${info.canonicalPath}"`,
        { category: "VALIDATION", path: entry.path }
      );
    }
    seenOutputs.set(info.canonicalPath, entry.flagName);
    if (outInode !== null) seenOutputInodes.set(outInode, entry.flagName);
    resolvedMap.set(entry.flagName, info.canonicalPath);
  }

  return resolvedMap;
}

/**
 * Writes UTF-8 file contents atomically via a unique 0o600 temporary sibling file + rename.
 * Preserves existing files cleanly if any write or close step fails.
 * Note: fsyncSync(fd) flushes file contents; parent directory fsync is not guaranteed portably across all platforms/filesystems,
 * and path-based symlink checks retain residual POSIX TOCTOU limitations (R-04).
 */
export function writeFileAtomicSync(destPath: string, content: string): void {
  const info = resolveCanonicalTargetPath(destPath);
  tempCounter += 1;
  const nonce = randomBytes(6).toString("hex");
  const tmpName = `.${info.targetName}.paradox-tmp-${String(process.pid)}-${String(tempCounter)}-${nonce}`;
  const tmpPath = join(info.parentRealPath, tmpName);

  let fd: number | null = null;
  try {
    // H-09: Restrictive default temp-file mode (0o600) + O_EXCL creation + opened-FD regular-file assertion.
    fd = openSync(tmpPath, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL, 0o600);
    if (!fstatSync(fd).isFile()) {
      throw new CliFailureError(
        EXIT_CODES.RUNTIME_IO_ERROR,
        "IO_ERROR",
        `Temporary output "${tmpPath}" is not a regular file`,
        { category: "IO", path: destPath }
      );
    }
    const buf = Buffer.from(content, "utf8");
    let offset = 0;
    while (offset < buf.byteLength) {
      offset += writeSync(fd, buf, offset, buf.byteLength - offset);
    }
    try {
      fsyncSync(fd);
    } catch (syncErr) {
      const code = (syncErr as { readonly code?: string })?.code;
      if (code !== "EINVAL" && code !== "ENOSYS" && code !== "ENOTSUP") {
        throw syncErr;
      }
    }
    closeSync(fd);
    fd = null;
    // Re-check target immediately prior to atomic rename (best-effort defense; R-04 remains documented).
    try {
      const preRename = lstatSync(info.canonicalPath);
      if (preRename.isSymbolicLink()) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "OUTPUT_IS_SYMLINK",
          `Refusing to write to symlink output target "${destPath}"`,
          { category: "VALIDATION", path: destPath }
        );
      }
    } catch (checkErr) {
      if (checkErr instanceof CliFailureError) throw checkErr;
      const code = (checkErr as { readonly code?: string })?.code;
      if (code && code !== "ENOENT") throw checkErr;
    }
    renameSync(tmpPath, info.canonicalPath);
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close cleanup failure
      }
    }
    try {
      unlinkSync(tmpPath);
    } catch {
      // ignore temp cleanup failure
    }
    if (err instanceof CliFailureError) {
      throw err;
    }
    throw mapFsError(err, destPath, "Writing output");
  }
}

export function createNodeYieldScheduler(): CooperativeYieldScheduler {
  const fallback = createMacrotaskYieldScheduler();
  return {
    yieldSlice(signal) {
      if (signal?.aborted) {
        return Promise.resolve();
      }
      if (typeof setImmediate === "function") {
        return new Promise<void>((resolveImmediate) => {
          setImmediate(() => {
            resolveImmediate();
          });
        });
      }
      return fallback.yieldSlice(signal);
    }
  };
}

export function installSignalCancellation(onCancel: (signalName: string) => void): {
  readonly signal: AbortSignal;
  dispose(): void;
} {
  const controller = new AbortController();
  let triggered = false;

  const handler = (sigName: NodeJS.Signals) => {
    if (triggered) {
      return;
    }
    triggered = true;
    controller.abort(sigName);
    onCancel(sigName);
  };

  const onSigInt = () => handler("SIGINT");
  const onSigTerm = () => handler("SIGTERM");
  process.on("SIGINT", onSigInt);
  process.on("SIGTERM", onSigTerm);

  return {
    signal: controller.signal,
    dispose() {
      process.off("SIGINT", onSigInt);
      process.off("SIGTERM", onSigTerm);
    }
  };
}
