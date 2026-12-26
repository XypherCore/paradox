import { randomBytes } from "node:crypto";
import {
  closeSync,
  createReadStream,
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

  let stream: AsyncIterable<Buffer | string> & { destroy?: () => void };
  if (source === "-") {
    stream = options.stdinStream ?? process.stdin;
  } else {
    try {
      const st = statSync(source);
      if (st.isDirectory()) {
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "PATH_IS_DIRECTORY",
          `${label} path "${source}" is a directory`,
          { category: "VALIDATION", path: source }
        );
      }
    } catch (err) {
      if (err instanceof CliFailureError) {
        throw err;
      }
      throw mapFsError(err, source, `Reading ${label}`);
    }
    stream = createReadStream(source, { highWaterMark: 64 * 1024 });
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

  return Buffer.concat(chunks, totalBytes).toString("utf8");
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
      try {
        const real = realpathSync(abs);
        const targetStat = statSync(real);
        if (targetStat.isDirectory()) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "OUTPUT_IS_DIRECTORY",
            `Output symlink "${rawPath}" resolves to a directory`,
            { category: "VALIDATION", path: rawPath }
          );
        }
        if (!targetStat.isFile()) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "OUTPUT_NOT_REGULAR_FILE",
            `Output symlink "${rawPath}" resolves to a non-regular file`,
            { category: "VALIDATION", path: rawPath }
          );
        }
        return { canonicalPath: real, parentRealPath: dirname(real), targetName: basename(real) };
      } catch (innerErr) {
        if (innerErr instanceof CliFailureError) {
          throw innerErr;
        }
        const code = (innerErr as { readonly code?: string })?.code;
        if (code === "ENOENT") {
          return { canonicalPath: join(parentReal, name), parentRealPath: parentReal, targetName: name };
        }
        throw mapFsError(innerErr, rawPath, "Inspecting symlink output target");
      }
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
export function preflightOutputPaths(
  inputPaths: readonly string[],
  outputEntries: readonly OutputPathEntry[]
): ReadonlyMap<string, string> {
  const inputCanonicals = new Set<string>();
  for (const inp of inputPaths) {
    const resolved = resolveCanonicalInputPath(inp);
    if (resolved !== null) {
      inputCanonicals.add(resolved);
    }
  }

  const seenOutputs = new Map<string, string>();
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
    if (inputCanonicals.has(info.canonicalPath)) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_OVERWRITES_INPUT",
        `Refusing to overwrite input path "${entry.path}" via --${entry.flagName}`,
        { category: "VALIDATION", path: entry.path }
      );
    }
    const priorFlag = seenOutputs.get(info.canonicalPath);
    if (priorFlag !== undefined) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "OUTPUT_PATH_COLLISION",
        `Output collision between --${priorFlag} and --${entry.flagName} targeting "${info.canonicalPath}"`,
        { category: "VALIDATION", path: entry.path }
      );
    }
    seenOutputs.set(info.canonicalPath, entry.flagName);
    resolvedMap.set(entry.flagName, info.canonicalPath);
  }

  return resolvedMap;
}

/**
 * Writes UTF-8 file contents atomically via a unique temporary sibling file + rename.
 * Preserves existing files cleanly if any write or close step fails.
 */
export function writeFileAtomicSync(destPath: string, content: string): void {
  const info = resolveCanonicalTargetPath(destPath);
  tempCounter += 1;
  const nonce = randomBytes(6).toString("hex");
  const tmpName = `.${info.targetName}.paradox-tmp-${String(process.pid)}-${String(tempCounter)}-${nonce}`;
  const tmpPath = join(info.parentRealPath, tmpName);

  let fd: number | null = null;
  try {
    fd = openSync(tmpPath, "wx", 0o644);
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
