import { ParadoxError, deepCloneJson } from "@paradox/core";
import type {
  ParadoxSdkDiagnostic,
  ParadoxSdkErrorCategory,
  ParadoxSdkErrorCode
} from "./types.js";

function categoryForCode(code: ParadoxSdkErrorCode): ParadoxSdkErrorCategory {
  switch (code) {
    case "INVALID_EXPERIMENT":
    case "INVALID_ARGUMENT":
      return "VALIDATION";
    case "INCOMPATIBLE_SCHEMA":
    case "INCOMPATIBLE_SNAPSHOT":
    case "SNAPSHOT_INTEGRITY_FAILED":
      return "COMPATIBILITY";
    case "RESOURCE_LIMIT_EXCEEDED":
    case "ZERO_TIME_CYCLE_LIMIT_EXCEEDED":
      return "RESOURCE_LIMIT";
    case "CANCELLED":
      return "CANCELLATION";
    case "INVALID_STATE":
    case "OPERATION_IN_PROGRESS":
      return "STATE";
    case "UNSUPPORTED_METRIC":
    case "INTERNAL_ERROR":
      return "INTERNAL";
  }
}

export function mapParadoxErrorCode(rawCode: string, message?: string): ParadoxSdkErrorCode {
  switch (rawCode) {
    case "INVALID_EXPERIMENT_SCHEMA":
      if (
        message &&
        (message.includes("UNSUPPORTED_SCHEMA") ||
          message.includes("Unsupported schemaVersion") ||
          message.includes("engineCompatibility"))
      ) {
        return "INCOMPATIBLE_SCHEMA";
      }
      return "INVALID_EXPERIMENT";
    case "INVALID_TOPOLOGY":
    case "IMPORT_TOO_LARGE":
    case "INVALID_JSON_STRUCTURE":
      return "INVALID_EXPERIMENT";
    case "INVALID_BRANCH_MUTATION":
    case "PAST_MUTATION_REJECTED":
      return "INVALID_ARGUMENT";
    case "INCOMPATIBLE_SNAPSHOT_VERSION":
      return "INCOMPATIBLE_SNAPSHOT";
    case "SNAPSHOT_INTEGRITY_FAILED":
      return "SNAPSHOT_INTEGRITY_FAILED";
    case "RESOURCE_LIMIT_EXCEEDED":
    case "CHECKPOINT_LIMIT_EXCEEDED":
      return "RESOURCE_LIMIT_EXCEEDED";
    case "ZERO_TIME_CYCLE_LIMIT_EXCEEDED":
      return "ZERO_TIME_CYCLE_LIMIT_EXCEEDED";
    case "WORKER_SAFETY_ABORT":
      return "CANCELLED";
    case "INVALID_STATE":
    case "CHECKPOINT_HAS_CHILDREN":
      return "INVALID_STATE";
    case "UNKNOWN_COMPONENT":
    case "UNKNOWN_LINK":
    case "CAUSAL_TIME_VIOLATION":
    default:
      return "INTERNAL_ERROR";
  }
}

/**
 * Structured public SDK error carrying a sanitized JSON-safe ParadoxSdkDiagnostic payload.
 */
export class ParadoxSdkError extends Error {
  public readonly code: ParadoxSdkErrorCode;
  public readonly diagnostic: ParadoxSdkDiagnostic;

  public constructor(
    code: ParadoxSdkErrorCode,
    message: string,
    options?: {
      readonly causeCode?: string | undefined;
      readonly path?: string | undefined;
      readonly details?: Readonly<Record<string, unknown>> | undefined;
    }
  ) {
    super(message);
    this.name = "ParadoxSdkError";
    this.code = code;
    this.diagnostic = {
      code,
      category: categoryForCode(code),
      message,
      retryable: false,
      ...(options?.causeCode !== undefined ? { causeCode: options.causeCode } : {}),
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.details !== undefined ? { details: deepCloneJson(options.details) } : {})
    };
  }
}

export function normalizeToSdkError(
  error: unknown,
  fallbackCode: ParadoxSdkErrorCode = "INTERNAL_ERROR"
): ParadoxSdkError {
  if (error instanceof ParadoxSdkError) {
    return error;
  }
  if (error instanceof ParadoxError) {
    const mapped = mapParadoxErrorCode(error.code, error.message);
    const detailsObj: Readonly<Record<string, unknown>> | undefined =
      error.details && typeof error.details === "object" && !Array.isArray(error.details)
        ? error.details
        : undefined;
    return new ParadoxSdkError(mapped, error.message, {
      causeCode: error.code,
      ...(detailsObj !== undefined ? { details: detailsObj } : {})
    });
  }
  if (error instanceof Error) {
    return new ParadoxSdkError(fallbackCode, error.message, { causeCode: error.name });
  }
  return new ParadoxSdkError(fallbackCode, String(error));
}

export function errorToSdkDiagnostic(
  error: unknown,
  fallbackCode: ParadoxSdkErrorCode = "INTERNAL_ERROR"
): ParadoxSdkDiagnostic {
  return deepCloneJson(normalizeToSdkError(error, fallbackCode).diagnostic);
}
