import { getBooleanFlag, getStringFlag, parseCommandArgs, resolveOutputFormat, type FlagSpec } from "./args.js";
import { CliFailureError, EXIT_CODES, type ExitCode } from "./exit-codes-core.js";
import {
  createDefaultCliIo,
  formatCommandHelpText,
  formatDiagnosticLine,
  formatGlobalHelpText,
  formatJson,
  formatVersionText,
  getVersionJsonPayload,
  type CliIoStreams
} from "./format.js";

const ROOT_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "version", kind: "boolean", short: "V" },
  { name: "help", kind: "boolean", short: "h" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" }
] as const;

const STRING_VALUE_FLAGS = new Set([
  "--format",
  "--seed",
  "--seed-a",
  "--seed-b",
  "--difficulty",
  "--schema",
  "--max-runs",
  "--max-time-ms",
  "--max-events",
  "--wall-timeout-ms",
  "--slice-events",
  "--slice-wall-ms",
  "--trace-policy",
  "--trace-overflow",
  "--out",
  "--trace-out",
  "--bundle-out",
  "--artifact-out",
  "--repro-out",
  "--verify-hash",
  "--assert",
  "--branch",
  "--branch-a",
  "--branch-b",
  "--checkpoint",
  "--fork-from",
  "--mutations",
  "--window",
  "--name",
  "--kind",
  "--bundle"
]);

function detectRawJsonMode(argv: readonly string[]): boolean {
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--") {
      return false;
    }
    if (arg === "--json" || arg === "--format=json") {
      return true;
    }
    if (arg === "--format" && argv[i + 1] === "json") {
      return true;
    }
    if (STRING_VALUE_FLAGS.has(arg)) {
      i += 1;
    }
  }
  return false;
}

export async function runCli(argv: readonly string[], io: CliIoStreams = createDefaultCliIo()): Promise<ExitCode> {
  const rawJsonMode = detectRawJsonMode(argv);

  try {
    if (argv.length === 0) {
      io.writeStdout(formatGlobalHelpText());
      return EXIT_CODES.SUCCESS;
    }

    const first = argv[0]!;
    if (first === "-v") {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "UNKNOWN_FLAG",
        'Unknown short option: -v (use "--version" or "-V")'
      );
    }

    if (first.startsWith("-")) {
      const parsed = parseCommandArgs(argv, ROOT_FLAG_SPECS);
      if (getBooleanFlag(parsed.flags, "version")) {
        if (parsed.positionals.length > 0 || getBooleanFlag(parsed.flags, "help")) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "INVALID_ARGUMENT",
            "Cannot combine --version with positional arguments or --help"
          );
        }
        const fmt = resolveOutputFormat(parsed.flags);
        io.writeStdout(fmt === "json" ? formatJson(getVersionJsonPayload()) : formatVersionText());
        return EXIT_CODES.SUCCESS;
      }

      if (getBooleanFlag(parsed.flags, "help")) {
        if (parsed.positionals.length === 0) {
          io.writeStdout(formatGlobalHelpText());
          return EXIT_CODES.SUCCESS;
        }
        if (parsed.positionals.length === 1) {
          const cmdHelp = formatCommandHelpText(parsed.positionals[0]!);
          if (cmdHelp) {
            io.writeStdout(cmdHelp);
            return EXIT_CODES.SUCCESS;
          }
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "UNKNOWN_COMMAND",
            `Unknown command: "${parsed.positionals[0]}"`
          );
        }
      }

      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        "Expected a command or --help / --version"
      );
    }

    const subArgv = argv.slice(1);
    switch (first) {
      case "labs": {
        const { runLabsCommand } = await import("./commands/labs.js");
        return await runLabsCommand(subArgv, io);
      }
      case "validate": {
        const { runValidateCommand } = await import("./commands/validate.js");
        return await runValidateCommand(subArgv, io);
      }
      case "run": {
        const { runRunCommand } = await import("./commands/run.js");
        return await runRunCommand(subArgv, io);
      }
      case "replay": {
        const { runReplayCommand } = await import("./commands/replay.js");
        return await runReplayCommand(subArgv, io);
      }
      case "compare": {
        const { runCompareCommand } = await import("./commands/compare.js");
        return await runCompareCommand(subArgv, io);
      }
      case "batch": {
        const { runBatchCommand } = await import("./commands/batch.js");
        return await runBatchCommand(subArgv, io);
      }
      case "help": {
        const parsedHelp = parseCommandArgs(subArgv, [{ name: "format", kind: "string" }]);
        if (getStringFlag(parsedHelp.flags, "format") !== undefined) {
          throw new CliFailureError(
            EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
            "INVALID_ARGUMENT",
            "help does not accept --format"
          );
        }
        if (parsedHelp.positionals.length === 0) {
          io.writeStdout(formatGlobalHelpText());
          return EXIT_CODES.SUCCESS;
        }
        if (parsedHelp.positionals.length === 1) {
          const cmdHelp = formatCommandHelpText(parsedHelp.positionals[0]!);
          if (cmdHelp) {
            io.writeStdout(cmdHelp);
            return EXIT_CODES.SUCCESS;
          }
        }
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "UNKNOWN_COMMAND",
          `Unknown help topic: "${parsedHelp.positionals[0] ?? ""}"`
        );
      }
      default:
        throw new CliFailureError(
          EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
          "UNKNOWN_COMMAND",
          `Unknown command: "${first}". Run \`paradox --help\` for supported commands.`
        );
    }
  } catch (err) {
    const { toCliErrorPayload } = await import("./exit-codes.js");
    const { exitCode, payload } = toCliErrorPayload(err);
    io.writeStderr(rawJsonMode ? `${JSON.stringify(payload)}\n` : formatDiagnosticLine(payload));
    return exitCode;
  }
}
