import {
  ParadoxSdkError,
  errorToSdkDiagnostic,
  type ParadoxSdkDiagnostic,
  type SdkRunStatus
} from "@paradox/sdk";

export const EXIT_CODES = {
  SUCCESS: 0,
  RUNTIME_IO_ERROR: 1,
  ASSERTION_OR_VERIFICATION_FAILED: 2,
  RESOURCE_LIMIT_TERMINATED: 3,
  CANCELLED_OR_TIMEOUT: 4,
  INVALID_INPUT_OR_COMPATIBILITY: 5
} as const;

export type ExitCode = (typeof EXIT_CODES)[keyof typeof EXIT_CODES];

const EXIT_CODE_PRECEDENCE: readonly ExitCode[] = [
  EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY,
  EXIT_CODES.RUNTIME_IO_ERROR,
  EXIT_CODES.CANCELLED_OR_TIMEOUT,
  EXIT_CODES.RESOURCE_LIMIT_TERMINATED,
  EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED,
  EXIT_CODES.SUCCESS
];

/**
 * Resolves multiple exit codes according to authoritative precedence: 5 > 1 > 4 > 3 > 2 > 0.
 */
export function resolvePrecedentExitCode(codes: readonly ExitCode[]): ExitCode {
  for (const candidate of EXIT_CODE_PRECEDENCE) {
    if (codes.includes(candidate)) {
      return candidate;
    }
  }
  return EXIT_CODES.SUCCESS;
}

export class CliFailureError extends Error {
  public readonly exitCode: ExitCode;
  public readonly code: string;
  public readonly category: "VALIDATION" | "IO" | "VERIFICATION" | "RESOURCE_LIMIT" | "CANCELLATION" | "INTERNAL";
  public readonly causeCode?: string | undefined;
  public readonly path?: string | undefined;

  public constructor(
    exitCode: ExitCode,
    code: string,
    message: string,
    options?: {
      readonly category?: CliFailureError["category"] | undefined;
      readonly causeCode?: string | undefined;
      readonly path?: string | undefined;
    }
  ) {
    super(message);
    this.name = "CliFailureError";
    this.exitCode = exitCode;
    this.code = code;
    this.category =
      options?.category ??
      (exitCode === EXIT_CODES.INVALID_INPUT_OR_COMPATIBILITY
        ? "VALIDATION"
        : exitCode === EXIT_CODES.ASSERTION_OR_VERIFICATION_FAILED
          ? "VERIFICATION"
          : exitCode === EXIT_CODES.RESOURCE_LIMIT_TERMINATED
            ? "RESOURCE_LIMIT"
            : exitCode === EXIT_CODES.CANCELLED_OR_TIMEOUT
              ? "CANCELLATION"
              : exitCode === EXIT_CODES.RUNTIME_IO_ERROR
                ? "IO"
                : "INTERNAL");
    if (options?.causeCode !== undefined) {
      this.causeCode = options.causeCode;
    }
    if (options?.path !== undefined) {
      this.path = options.path;
    }
  }
}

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

export interface CliStructuredErrorPayload {
  readonly ok: false;
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly category: string;
  readonly message: string;
  readonly causeCode?: string | undefined;
  readonly path?: string | undefined;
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
