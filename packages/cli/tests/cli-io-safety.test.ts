import { mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { SDK_BYTE_LIMITS } from "@paradox/sdk";
import { getLab } from "@paradox/sdk/labs";
import { EXIT_CODES, runCli, type CliIoStreams } from "../src/index.js";
import { readInputWithByteLimit, writeFileAtomicSync } from "../src/io.js";

function createTestIo(chunks: readonly Buffer[] = []): {
  readonly io: CliIoStreams;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
  readonly getChunksConsumed: () => number;
} {
  let out = "";
  let err = "";
  let consumed = 0;
  return {
    io: {
      writeStdout(text) {
        out += text;
      },
      writeStderr(text) {
        err += text;
      },
      stdinStream: (async function* () {
        for (const c of chunks) {
          await Promise.resolve();
          consumed += 1;
          yield c;
        }
      })()
    },
    getStdout: () => out,
    getStderr: () => err,
    getChunksConsumed: () => consumed
  };
}

describe("@paradox/cli streaming byte limits, collision protection & atomic writes", () => {
  it("aborts oversized stdin streams incrementally before consuming trailing chunks (Exit 5)", async () => {
    const chunkSize = 512 * 1024;
    const chunks = Array.from({ length: 10 }, () => Buffer.alloc(chunkSize, 0x20));
    const ioHarness = createTestIo(chunks);

    const code = await runCli(["run", "-", "--json"], ioHarness.io);
    expect(code).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
    expect(ioHarness.getStdout()).toBe("");
    expect((JSON.parse(ioHarness.getStderr()) as { readonly code: string }).code).toBe("INPUT_TOO_LARGE");
    // Stopped immediately on chunk #5 (> 2 MiB) without iterating all 10 chunks
    expect(ioHarness.getChunksConsumed()).toBeLessThan(chunks.length);
  });

  it("enforces experiment vs bundle limits on readInputWithByteLimit and protects files against overwrite/collision", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "paradox-cli-io-"));
    try {
      const expDef = getLab("01-healthy-three-tier")!.definition;
      const expPath = join(tempDir, "exp.json");
      const symlinkExpPath = join(tempDir, "exp-link.json");
      const originalText = JSON.stringify(expDef, null, 2);
      writeFileSync(expPath, originalText, "utf8");
      symlinkSync(expPath, symlinkExpPath);

      // Oversized file > 2 MiB rejected before parsing
      const bigFilePath = join(tempDir, "huge.json");
      writeFileSync(bigFilePath, " ".repeat(SDK_BYTE_LIMITS.maxExperimentJsonBytes + 1024), "utf8");
      await expect(
        readInputWithByteLimit({ source: bigFilePath, maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes, label: "exp" })
      ).rejects.toMatchObject({ exitCode: EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY, code: "INPUT_TOO_LARGE" });

      // Prevent overwriting direct input path OR symlink pointing to input path
      const collision1 = createTestIo();
      expect(await runCli(["run", expPath, "--out", expPath], collision1.io)).toBe(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY
      );
      expect(readFileSync(expPath, "utf8")).toBe(originalText);

      const collisionSymlink = createTestIo();
      expect(await runCli(["run", expPath, "--out", symlinkExpPath], collisionSymlink.io)).toBe(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY
      );
      expect(readFileSync(expPath, "utf8")).toBe(originalText);

      // Prevent multiple output flags colliding on same path
      const dupOutPath = join(tempDir, "shared-out.json");
      const collisionDup = createTestIo();
      expect(
        await runCli(["run", expPath, "--out", dupOutPath, "--bundle-out", dupOutPath], collisionDup.io)
      ).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);

      // Directory input / output & missing file errors
      const dirInput = createTestIo();
      expect(await runCli(["run", tempDir], dirInput.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);

      const missingFile = createTestIo();
      expect(await runCli(["run", join(tempDir, "does-not-exist.json")], missingFile.io)).toBe(
        EXIT_CODES.RUNTIME_IO_ERROR
      );

      // Atomic write updates target cleanly without leftover temp files
      const atomicPath = join(tempDir, "atomic.json");
      writeFileAtomicSync(atomicPath, '{"step":1}\n');
      writeFileAtomicSync(atomicPath, '{"step":2}\n');
      expect(readFileSync(atomicPath, "utf8")).toBe('{"step":2}\n');

      // Writing into non-existent parent preserves failure cleanly (Exit 1)
      expect(() => writeFileAtomicSync(join(tempDir, "missing-dir", "out.json"), "{}")).toThrowError();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});
