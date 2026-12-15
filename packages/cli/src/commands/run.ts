import { SDK_BYTE_LIMITS, parseExperimentJson } from "@paradox/sdk";
import { getBooleanFlag, parseCommandArgs } from "../args.js";
import { loadRunAssertionsFromCli } from "../assertions.js";
import {
  RUN_FLAG_SPECS,
  buildOutputPreflightEntries,
  createConfiguredSession,
  extractCommonRunFlags,
  runSessionAndFinalize
} from "../execution.js";
import { CliFailureError, EXIT_CODES, type ExitCode } from "../exit-codes.js";
import { formatCommandHelpText, type CliIoStreams } from "../format.js";
import { preflightOutputPaths, readInputWithByteLimit } from "../io.js";

export async function runRunCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  const parsed = parseCommandArgs(argv, RUN_FLAG_SPECS);
  if (getBooleanFlag(parsed.flags, "help")) {
    io.writeStdout(formatCommandHelpText("run")!);
    return EXIT_CODES.SUCCESS;
  }
  if (parsed.positionals.length !== 1) {
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      "INVALID_ARGUMENT",
      "Usage: paradox run <file|->"
    );
  }

  const flags = extractCommonRunFlags(parsed.flags);
  const source = parsed.positionals[0]!;
  const loadedAssertions = await loadRunAssertionsFromCli({
    parsedFlags: flags.assertionFlags,
    existingStdinUsed: source === "-",
    stdinStream: io.stdinStream
  });
  const inputPaths = loadedAssertions ? [source, loadedAssertions.assertPath] : [source];
  preflightOutputPaths(inputPaths, buildOutputPreflightEntries(flags));

  const rawText = await readInputWithByteLimit({
    source,
    maxBytes: SDK_BYTE_LIMITS.maxExperimentJsonBytes,
    label: "Experiment JSON",
    ...(io.stdinStream !== undefined ? { stdinStream: io.stdinStream } : {})
  });

  const validation = parseExperimentJson(rawText, SDK_BYTE_LIMITS.maxExperimentJsonBytes);
  if (!validation.valid || !validation.compatible || !validation.normalizedExperiment) {
    const firstErr = validation.issues.find((i) => i.severity === "error");
    throw new CliFailureError(
      EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
      !validation.compatible ? "INCOMPATIBLE_SCHEMA" : firstErr?.code ?? "INVALID_EXPERIMENT",
      !validation.compatible
        ? `Incompatible engine range "${validation.compatibility.declaredRange}" for engine ${validation.engineVersion}`
        : firstErr?.message ?? "Experiment failed schema validation",
      {
        category: "VALIDATION",
        ...(firstErr?.fieldPath !== undefined ? { path: firstErr.fieldPath } : {})
      }
    );
  }

  const session = createConfiguredSession(validation.normalizedExperiment, flags);
  try {
    return await runSessionAndFinalize({
      session,
      flags,
      inputPaths: [source],
      io,
      ...(loadedAssertions !== undefined ? { loadedAssertions } : {})
    });
  } finally {
    session.dispose();
  }
}
