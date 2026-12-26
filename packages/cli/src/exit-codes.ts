import {
  ParadoxSdkError,
  errorToSdkDiagnostic,
  type ParadoxSdkDiagnostic,
  type SdkRunStatus
} from "@paradox/sdk";
import {
  CliFailureError,
  EXIT_CODES,
  resolvePrecedentExitCode,
  type CliStructuredErrorPayload,
  type ExitCode
} from "./exit-codes-core.js";

export {
  CliFailureError,
  EXIT_CODES,
  resolvePrecedentExitCode,
  type CliStructuredErrorPayload,
  type ExitCode
};

export function exitCodeForRunStatus(status: SdkRunStatus): ExitCode {
  switch (status) {
    case "COMPLETED_BY_CONDITION":
      return EXIT_CODES.SUCCESS;
    case "ABORTED_LIMIT_EXCEEDED":
      return EXIT_CODES.RESOURCE_LIMIT_TERMINATED;
    case "ABORTED_SAFETY_TIMEOUT":
    case "ABORTED_USER_CANCEL":
      return EXIT_CODES.CANCELLED_OR_TIMEOUT;
    case "FAILED_INTERNAL":
    case "IDLE":
    case "RUNNING":
    case "PAUSED":
      return EXIT_CODES.RUNTIME_IO_ERROR;
  }
}

export function exitCodeForSdkError(error: unknown): {
  readonly exitCode: ExitCode;
  readonly diagnostic: ParadoxSdkDiagnostic;
} {
  if (error instanceof CliFailureError) {
    return {
      exitCode: error.exitCode,
      diagnostic: {
        code: "INTERNAL_ERROR",
        category:
          error.category === "IO" || error.category === "VERIFICATION"
            ? "INTERNAL"
            : error.category,
        message: error.message,
        retryable: false,
        causeCode: error.causeCode ?? error.code,
        ...(error.path !== undefined ? { path: error.path } : {})
      }
    };
  }

  if (error instanceof ParadoxSdkError) {
    const diag = error.diagnostic;
    let code: ExitCode;
    switch (error.code) {
      case "INVALID_EXPERIMENT":
      case "INVALID_ARGUMENT":
      case "INCOMPATIBLE_SCHEMA":
      case "INCOMPATIBLE_SNAPSHOT":
      case "SNAPSHOT_INTEGRITY_FAILED":
        code = EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY;
        break;
      case "RESOURCE_LIMIT_EXCEEDED":
      case "ZERO_TIME_CYCLE_LIMIT_EXCEEDED":
        code = EXIT_CODES.RESOURCE_LIMIT_TERMINATED;
        break;
      case "CANCELLED":
        code = EXIT_CODES.CANCELLED_OR_TIMEOUT;
        break;
      case "INVALID_STATE":
      case "OPERATION_IN_PROGRESS":
      case "UNSUPPORTED_METRIC":
      case "INTERNAL_ERROR":
        code = EXIT_CODES.RUNTIME_IO_ERROR;
        break;
    }
    return { exitCode: code, diagnostic: diag };
  }

  const diag = errorToSdkDiagnostic(error);
  return { exitCode: EXIT_CODES.RUNTIME_IO_ERROR, diagnostic: diag };
}

export function toCliErrorPayload(error: unknown): {
  readonly exitCode: ExitCode;
  readonly payload: CliStructuredErrorPayload;
} {
  if (error instanceof CliFailureError) {
    return {
      exitCode: error.exitCode,
      payload: {
        ok: false,
        exitCode: error.exitCode,
        code: error.code,
        category: error.category,
        message: error.message,
        ...(error.causeCode !== undefined ? { causeCode: error.causeCode } : {}),
        ...(error.path !== undefined ? { path: error.path } : {})
      }
    };
  }
  const { exitCode, diagnostic } = exitCodeForSdkError(error);
  return {
    exitCode,
    payload: {
      ok: false,
      exitCode,
      code: diagnostic.code,
      category: diagnostic.category,
      message: diagnostic.message,
      ...(diagnostic.causeCode !== undefined ? { causeCode: diagnostic.causeCode } : {}),
      ...(diagnostic.path !== undefined ? { path: diagnostic.path } : {})
    }
  };
}
