import { mkdtempSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { resolveCanonicalTargetPath } from "../src/io.js";
import { runCli } from "../src/cli.js";

const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

describe("v0.7.0 P7.5 / v0.8.0 P8.4 CLI symlink safety & flag scanning (D-14d, UQ-041, M-01)", () => {
  it("explicitly rejects symlink output targets including symlinks to directories and files (UQ-041)", () => {
    const root = mkdtempSync(join(tmpdir(), "paradox-p75-sym-"));
    tempDirs.push(root);
    const targetDir = join(root, "real-dir");
    mkdirSync(targetDir);
    const linkToDir = join(root, "link-to-dir");
    symlinkSync(targetDir, linkToDir);

    expect(() => resolveCanonicalTargetPath(linkToDir)).toThrow(/symlink/i);

    const regularFile = join(root, "out.json");
    writeFileSync(regularFile, "{}");
    const linkToFile = join(root, "link-to-file.json");
    symlinkSync(regularFile, linkToFile);
    expect(() => resolveCanonicalTargetPath(linkToFile)).toThrow(/symlink/i);

    const danglingLink = join(root, "dangling-link.json");
    symlinkSync(join(root, "does-not-exist.json"), danglingLink);
    expect(() => resolveCanonicalTargetPath(danglingLink)).toThrow(/symlink/i);
  });

  it("treats --max-runs value position cleanly in root error mode detection (M-01)", async () => {
    let stdout = "";
    let stderr = "";
    const code = await runCli(["batch", "missing-file.json", "--max-runs", "--json"], {
      writeStdout: (t) => {
        stdout += t;
      },
      writeStderr: (t) => {
        stderr += t;
      }
    });
    // "--json" is consumed as the string value of "--max-runs", so JSON mode is NOT enabled
    expect(code).not.toBe(0);
    expect(stdout).toBe("");
    expect(stderr.length).toBeGreaterThan(0);
  });
});
