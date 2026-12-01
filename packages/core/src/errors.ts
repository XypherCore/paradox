export type ParadoxErrorCode =
  | "INVALID_EXPERIMENT_SCHEMA"
  | "INVALID_TOPOLOGY"
  | "CAUSAL_TIME_VIOLATION"
  | "ZERO_TIME_CYCLE_LIMIT_EXCEEDED"
  | "RESOURCE_LIMIT_EXCEEDED"
  | "INCOMPATIBLE_SNAPSHOT_VERSION"
  | "SNAPSHOT_INTEGRITY_FAILED"
  | "CHECKPOINT_LIMIT_EXCEEDED"
  | "CHECKPOINT_HAS_CHILDREN"
  | "INVALID_BRANCH_MUTATION"
  | "PAST_MUTATION_REJECTED"
  | "UNKNOWN_COMPONENT"
  | "UNKNOWN_LINK"
  | "WORKER_SAFETY_ABORT"
  | "INVALID_STATE";

/**
 * Structured error thrown or recorded across the PARADOX simulation engine and schema layers.
 */
export class ParadoxError extends Error {
  public readonly code: ParadoxErrorCode;
  public readonly details: Readonly<Record<string, unknown>> | undefined;

  public constructor(
    code: ParadoxErrorCode,
    message: string,
    details?: Readonly<Record<string, unknown>>
  ) {
    super(message);
    this.name = "ParadoxError";
    this.code = code;
    this.details = details;
  }
}
