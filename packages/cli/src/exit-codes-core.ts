/**
 * Zero-import exit-code primitives enabling sub-80ms CLI cold starts
 * on --version, --help, and fast-path validation errors.
 */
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

export interface CliStructuredErrorPayload {
  readonly ok: false;
  readonly exitCode: ExitCode;
  readonly code: string;
  readonly category: string;
  readonly message: string;
  readonly causeCode?: string | undefined;
  readonly path?: string | undefined;
}
