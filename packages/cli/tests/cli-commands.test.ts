import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseWorkspaceBundleJson } from "@paradox/sdk";
import { getLab, runLab } from "@paradox/sdk/labs";
import { CLI_PACKAGE_INFO, CLI_VERSION, EXIT_CODES, resolvePrecedentExitCode, runCli, type CliIoStreams } from "../src/index.js";

function createMemoryIo(stdinChunks: readonly string[] = []): {
  readonly io: CliIoStreams;
  readonly getStdout: () => string;
  readonly getStderr: () => string;
} {
  let out = "";
  let err = "";
  return {
    io: {
      writeStdout(text) {
        out += text;
      },
      writeStderr(text) {
        err += text;
      },
      stdinStream: Readable.from(stdinChunks.map((chunk) => Buffer.from(chunk, "utf8")))
    },
    getStdout: () => out,
    getStderr: () => err
  };
}

describe("@paradox/cli boundary, arguments, exit codes & SDK command parity", () => {
  it("enforces exclusive @paradox/sdk boundary and Apache-2.0 private manifest constraints", () => {
    expect(CLI_PACKAGE_INFO).toEqual({ packageName: "@paradox/cli", version: "0.6.0" });
    expect(CLI_VERSION).toBe("0.6.0");

    const pkgJson = JSON.parse(
      readFileSync(new URL("../package.json", import.meta.url), "utf8")
    ) as {
      readonly license: string;
      readonly private: boolean;
      readonly dependencies: Record<string, string>;
    };
    expect(pkgJson.license).toBe("Apache-2.0");
    expect(pkgJson.private).toBe(true);
    expect(Object.keys(pkgJson.dependencies)).toEqual(["@paradox/sdk"]);

    const srcRoot = new URL("../src/", import.meta.url).pathname;
    const stack = [srcRoot];
    while (stack.length > 0) {
      const dir = stack.pop()!;
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          stack.push(full);
        } else if (entry.name.endsWith(".ts")) {
          const text = readFileSync(full, "utf8");
          expect(text).not.toMatch(/from\s+["']@paradox\/(?!sdk(?:\/labs)?["'])/);
        }
      }
    }
  });

  it("handles --version, --help, command help, and rejects malformed arguments with Exit 5 without stdout noise in JSON mode", async () => {
    const vText = createMemoryIo();
    expect(await runCli(["--version"], vText.io)).toBe(EXIT_CODES.SUCCESS);
    expect(vText.getStdout()).toContain("paradox-cli v0.6.0");

    const vJson = createMemoryIo();
    expect(await runCli(["-V", "--json"], vJson.io)).toBe(EXIT_CODES.SUCCESS);
    const vParsed = JSON.parse(vJson.getStdout()) as { readonly version: string; readonly sdkVersion: string };
    expect(vParsed.version).toBe("0.6.0");
    expect(vParsed.sdkVersion).toBe("0.6.0");

    const helpRoot = createMemoryIo();
    expect(await runCli(["--help"], helpRoot.io)).toBe(EXIT_CODES.SUCCESS);
    expect(helpRoot.getStdout()).toContain("Exit Codes");

    for (const topic of ["labs", "validate", "run", "replay", "compare"]) {
      const h = createMemoryIo();
      expect(await runCli([topic, "--help"], h.io)).toBe(EXIT_CODES.SUCCESS);
      expect(h.getStdout()).toContain(`paradox ${topic}`);
    }

    const badCmd = createMemoryIo();
    expect(await runCli(["not-a-command", "--json"], badCmd.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
    expect(badCmd.getStdout()).toBe("");
    expect((JSON.parse(badCmd.getStderr()) as { readonly exitCode: number }).exitCode).toBe(5);

    const badFlag = createMemoryIo();
    expect(await runCli(["run", "exp.json", "--bogus", "--json"], badFlag.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
    expect(badFlag.getStdout()).toBe("");

    const conflictFmt = createMemoryIo();
    expect(await runCli(["labs", "list", "--json", "--format", "text"], conflictFmt.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);

    const badHash = createMemoryIo();
    expect(await runCli(["labs", "run", "01-healthy-three-tier", "--verify-hash", "short"], badHash.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
  });

  it("enforces authoritative exit-code precedence 5 > 1 > 4 > 3 > 2 > 0", () => {
    expect(resolvePrecedentExitCode([0])).toBe(0);
    expect(resolvePrecedentExitCode([0, 2])).toBe(2);
    expect(resolvePrecedentExitCode([2, 3])).toBe(3);
    expect(resolvePrecedentExitCode([3, 2, 4])).toBe(4);
    expect(resolvePrecedentExitCode([4, 3, 1])).toBe(1);
    expect(resolvePrecedentExitCode([1, 4, 3, 2, 5])).toBe(5);
  });

  it("discovers labs and matches SDK canonical state hash across labs, fault scenarios, limits, and hash checks", async () => {
    const listMem = createMemoryIo();
    expect(await runCli(["labs", "list", "--schema", "1.3.0", "--json"], listMem.io)).toBe(EXIT_CODES.SUCCESS);
    const listed = JSON.parse(listMem.getStdout()) as readonly { readonly id: string }[];
    expect(listed).toHaveLength(10);

    // Simulated infrastructure failures (Retry storm lab 13) MUST still exit 0
    const resilMem = createMemoryIo();
    expect(await runCli(["labs", "run", "13-resil-retry-storm-backoff", "--json"], resilMem.io)).toBe(EXIT_CODES.SUCCESS);
    const resilOut = JSON.parse(resilMem.getStdout()) as {
      readonly complete: boolean;
      readonly canonicalStateHash: string;
      readonly metrics: { readonly failedRequests: number };
    };
    const sdkDirect = runLab("13-resil-retry-storm-backoff");
    expect(resilOut.complete).toBe(true);
    expect(resilOut.metrics.failedRequests).toBeGreaterThan(0);
    expect(resilOut.canonicalStateHash).toBe(sdkDirect.canonicalStateHash);

    // --verify-hash pass (0) & mismatch (2)
    const verifyOk = createMemoryIo();
    expect(
      await runCli(
        ["labs", "run", "01-healthy-three-tier", "--verify-hash", runLab("01-healthy-three-tier").canonicalStateHash, "--json"],
        verifyOk.io
      )
    ).toBe(EXIT_CODES.SUCCESS);

    const verifyFail = createMemoryIo();
    expect(
      await runCli(["labs", "run", "01-healthy-three-tier", "--verify-hash", "0".repeat(64), "--json"], verifyFail.io)
    ).toBe(EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED);

    // Deterministic event limit -> Exit 3
    const limitMem = createMemoryIo();
    expect(
      await runCli(["labs", "run", "01-healthy-three-tier", "--max-events", "5", "--json"], limitMem.io)
    ).toBe(EXIT_CODES.RESOURCE_LIMIT_TERMINATED);
    expect((JSON.parse(limitMem.getStdout()) as { readonly termination: { readonly status: string } }).termination.status).toBe(
      "ABORTED_LIMIT_EXCEEDED"
    );

    // Validate strict warning detection on legacy v0.5.0 range
    const legacyLab = JSON.parse(JSON.stringify(getLab("01-healthy-three-tier")!.definition)) as {
      engineCompatibility: string;
    };
    legacyLab.engineCompatibility = ">=0.5.0 <0.6.0";
    const strictMem = createMemoryIo([JSON.stringify(legacyLab)]);
    expect(await runCli(["validate", "-", "--strict", "--json"], strictMem.io)).toBe(EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY);
    const nonStrictMem = createMemoryIo([JSON.stringify(legacyLab)]);
    expect(await runCli(["validate", "-", "--json"], nonStrictMem.io)).toBe(EXIT_CODES.SUCCESS);
    expect(parseWorkspaceBundleJson("{}").valid).toBe(false);
  });
});
