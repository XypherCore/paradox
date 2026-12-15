import { getLab, listLabs, type SdkReferenceLabDescriptor } from "@paradox/sdk/labs";
import {
  getBooleanFlag,
  getStringFlag,
  parseCommandArgs,
  parseEnumFlag,
  resolveOutputFormat,
  type FlagSpec
} from "../args.js";
import { loadRunAssertionsFromCli } from "../assertions.js";
import {
  RUN_FLAG_SPECS,
  buildOutputPreflightEntries,
  createConfiguredSession,
  extractCommonRunFlags,
  runSessionAndFinalize,
  writePrimaryOutput
} from "../execution.js";
import { CliFailureError, EXIT_CODES, type ExitCode } from "../exit-codes.js";
import {
  formatCommandHelpText,
  formatJson,
  formatLabsListText,
  type CliIoStreams
} from "../format.js";
import { preflightOutputPaths } from "../io.js";

const LABS_LIST_FLAG_SPECS: readonly FlagSpec[] = [
  { name: "difficulty", kind: "string" },
  { name: "schema", kind: "string" },
  { name: "out", kind: "string" },
  { name: "format", kind: "string" },
  { name: "json", kind: "boolean" },
  { name: "quiet", kind: "boolean", short: "q" },
  { name: "help", kind: "boolean", short: "h" }
] as const;

export async function runLabsCommand(argv: readonly string[], io: CliIoStreams): Promise<ExitCode> {
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h") {
    io.writeStdout(formatCommandHelpText("labs")!);
    return EXIT_CODES.SUCCESS;
  }

  const subcommand = argv[0]!;
  const rest = argv.slice(1);

  if (subcommand === "list") {
    const parsed = parseCommandArgs(rest, LABS_LIST_FLAG_SPECS);
    if (getBooleanFlag(parsed.flags, "help")) {
      io.writeStdout(formatCommandHelpText("labs")!);
      return EXIT_CODES.SUCCESS;
    }
    if (parsed.positionals.length > 0) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "UNEXPECTED_ARGUMENTS",
        `Unexpected positional argument for "labs list": "${parsed.positionals[0]}"`
      );
    }

    const format = resolveOutputFormat(parsed.flags);
    const quiet = getBooleanFlag(parsed.flags, "quiet");
    const outPath = getStringFlag(parsed.flags, "out");
    const difficultyRaw = getStringFlag(parsed.flags, "difficulty");
    const schemaRaw = getStringFlag(parsed.flags, "schema");

    const difficulty =
      difficultyRaw !== undefined
        ? parseEnumFlag<SdkReferenceLabDescriptor["difficulty"]>(difficultyRaw, "difficulty", [
            "Baseline",
            "Intermediate",
            "Failure Analysis"
          ])
        : undefined;
    const schemaVersion =
      schemaRaw !== undefined
        ? parseEnumFlag(schemaRaw, "schema", ["1.0.0", "1.1.0", "1.2.0", "1.3.0"])
        : undefined;

    if (outPath !== undefined) {
      preflightOutputPaths([], buildOutputPreflightEntries({ outPath }));
    }

    const labs = listLabs({
      ...(difficulty !== undefined ? { difficulty } : {}),
      ...(schemaVersion !== undefined ? { schemaVersion } : {})
    });

    writePrimaryOutput({
      formattedText: format === "json" ? formatJson(labs) : formatLabsListText(labs),
      outPath,
      format,
      quiet,
      io
    });
    return EXIT_CODES.SUCCESS;
  }

  if (subcommand === "run") {
    const parsed = parseCommandArgs(rest, RUN_FLAG_SPECS);
    if (getBooleanFlag(parsed.flags, "help")) {
      io.writeStdout(formatCommandHelpText("labs")!);
      return EXIT_CODES.SUCCESS;
    }
    if (parsed.positionals.length !== 1) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "INVALID_ARGUMENT",
        `Usage: paradox labs run <id-or-slug>`
      );
    }

    const flags = extractCommonRunFlags(parsed.flags);
    const idOrSlug = parsed.positionals[0]!;
    const lab = getLab(idOrSlug);
    if (!lab) {
      throw new CliFailureError(
        EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
        "UNKNOWN_LAB",
        `Unknown reference laboratory: "${idOrSlug}". Run \`paradox labs list\` to view available labs.`
      );
    }

    const loadedAssertions = await loadRunAssertionsFromCli({
      parsedFlags: flags.assertionFlags,
      existingStdinUsed: false,
      stdinStream: io.stdinStream
    });

    const session = createConfiguredSession(lab.definition, flags);
    try {
      return await runSessionAndFinalize({
        session,
        flags,
        inputPaths: [],
        io,
        ...(loadedAssertions !== undefined ? { loadedAssertions } : {})
      });
    } finally {
      session.dispose();
    }
  }

  throw new CliFailureError(
    EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
    "UNKNOWN_SUBCOMMAND",
    `Unknown labs subcommand: "${subcommand}". Expected "list" or "run".`
  );
}
