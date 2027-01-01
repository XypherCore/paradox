import { execFileSync } from "node:child_process";
import {
  linkSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { EXIT_CODES } from "../src/exit-codes.js";
import { preflightOutputPaths, readInputWithByteLimit, writeFileAtomicSync } from "../src/io.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "paradox-p84-io-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe("v0.8.0 P8.4 CLI IO security (H-09, UQ-041, UQ-042)", () => {
  it("rejects malformed UTF-8 byte sequences with exit code 5 (UQ-042) on files and stdin", async () => {
    const dir = makeTempDir();
    const badUtf8Path = join(dir, "bad.json");
    writeFileSync(badUtf8Path, Buffer.from([0x7b, 0xff, 0xfe, 0x7d]));

    await expect(
      readInputWithByteLimit({ source: badUtf8Path, maxBytes: 1024, label: "experiment" })
    ).rejects.toMatchObject({
      exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      code: "INVALID_UTF8"
    });

    await expect(
      readInputWithByteLimit({
        source: "-",
        maxBytes: 1024,
        label: "stdin",
        stdinStream: (async function* () {
          await Promise.resolve();
          yield Buffer.from([0xc3, 0x28]); // invalid 2-byte UTF-8
        })()
      })
    ).rejects.toMatchObject({
      exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      code: "INVALID_UTF8"
    });
  });

  it("rejects non-safe/non-positive byte limits with exit code 5", async () => {
    await expect(
      readInputWithByteLimit({ source: "-", maxBytes: 0, label: "stdin" })
    ).rejects.toMatchObject({
      exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      code: "INVALID_ARGUMENT"
    });
    await expect(
      readInputWithByteLimit({ source: "-", maxBytes: Number.NaN, label: "stdin" })
    ).rejects.toMatchObject({
      exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      code: "INVALID_ARGUMENT"
    });
  });

  it("rejects FIFO non-regular file inputs without blocking (H-09)", async () => {
    if (process.platform === "win32") return;
    const dir = makeTempDir();
    const fifoPath = join(dir, "pipe.json");
    execFileSync("mkfifo", [fifoPath]);

    await expect(
      readInputWithByteLimit({ source: fifoPath, maxBytes: 1024, label: "experiment" })
    ).rejects.toMatchObject({
      exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      code: "INPUT_NOT_REGULAR_FILE"
    });
  });

  it("rejects symlink output targets and hardlink/inode input-output & output-output collisions (UQ-041)", () => {
    const dir = makeTempDir();
    const inputPath = join(dir, "input.json");
    const hardlinkInputAlias = join(dir, "input-hard.json");
    writeFileSync(inputPath, "{}");
    linkSync(inputPath, hardlinkInputAlias);

    expect(() =>
      preflightOutputPaths([inputPath], [{ flagName: "out", path: hardlinkInputAlias }])
    ).toThrowError(/overwrite input/i);

    const outA = join(dir, "out-a.json");
    const outB = join(dir, "out-b.json");
    writeFileSync(outA, "{}");
    linkSync(outA, outB);
    expect(() =>
      preflightOutputPaths([], [
        { flagName: "out", path: outA },
        { flagName: "bundle-out", path: outB }
      ])
    ).toThrowError(/collision/i);

    const realTarget = join(dir, "real.json");
    writeFileSync(realTarget, "{}");
    const symTarget = join(dir, "sym.json");
    symlinkSync(realTarget, symTarget);
    expect(() => writeFileAtomicSync(symTarget, '{"ok":true}')).toThrowError(/symlink/i);
  });

  it("creates atomic output files with restrictive 0o600 permissions and leaves zero temp files", () => {
    const dir = makeTempDir();
    const target = join(dir, "secret-out.json");
    writeFileAtomicSync(target, '{"ok":true}\n');
    expect(readFileSync(target, "utf8")).toBe('{"ok":true}\n');
    if (process.platform !== "win32") {
      expect(statSync(target).mode & 0o777).toBe(0o600);
    }
    expect(readdirSync(dir)).toEqual(["secret-out.json"]);
  });
});
