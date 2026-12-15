export { runCli } from "./cli.js";
export {
  CliFailureError,
  EXIT_CODES,
  exitCodeForRunStatus,
  exitCodeForSdkError,
  resolvePrecedentExitCode,
  type CliStructuredErrorPayload,
  type ExitCode
} from "./exit-codes.js";
export { CLI_VERSION, type CliIoStreams } from "./format.js";

export const CLI_PACKAGE_INFO = {
  packageName: "@paradox/cli",
  version: "0.6.0"
} as const;
