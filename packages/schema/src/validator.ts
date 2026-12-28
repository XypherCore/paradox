import {
  DEFAULT_RESOURCE_LIMITS,
  HARD_RESOURCE_CEILINGS,
  PARADOX_CORE_VERSION,
  ParadoxError,
  deepCloneJson,
  msToUs,
  type ResourceLimits
} from "@paradox/core";
import {
  RAFT_RESOURCE_CEILINGS,
  assessAggregateConsensusBudget,
  validateConsensusConfig,
  validateReplicationPolicyConfig
} from "@paradox/protocols";
import {
  assessAggregateResilienceBudget,
  validateClockSkewParams,
  validateRetryPolicyConfig,
  type CircuitBreakerConfig,
  type IdempotencyCacheConfig,
  type RetryPolicyConfig,
  type TokenBucketConfig
} from "@paradox/resilience";
import { classifyFaultTargetScope } from "@paradox/faults";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  EXPERIMENT_SCHEMA_VERSIONS,
  ExperimentDefinitionV1Schema,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode,
  type RaftNode
} from "./experiment-schema.js";
import { safeParseExperimentJson } from "./security.js";

export type ValidationSeverity = "error" | "warning";

export interface EngineCompatibilityAssessment {
  readonly compatible: boolean;
  readonly legacyGenesisRange: boolean;
  readonly exactRuntimeMatch: boolean;
  readonly declaredRange: string;
  readonly currentEngineVersion: string;
  readonly advisoryNotice?: string;
}

export interface ParsedSemver {
  readonly major: number;
  readonly minor: number;
  readonly patch: number;
  readonly prerelease: readonly (number | string)[];
  readonly buildMetadata: readonly string[];
  readonly raw: string;
}

const STRICT_SEMVER_REGEX =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

/**
 * Parses a strict SemVer 2.0.0 version string without implicitly equating syntax validity with compatibility.
 */
export function parseSemver(raw: string): ParsedSemver | null {
  const trimmed = raw.trim();
  const m = STRICT_SEMVER_REGEX.exec(trimmed);
  if (!m) {
    return null;
  }
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const preRaw = m[4];
  const buildRaw = m[5];
  const prerelease: (number | string)[] = preRaw
    ? preRaw.split(".").map((id) => (/^(?:0|[1-9]\d*)$/.test(id) ? Number(id) : id))
    : [];
  const buildMetadata: string[] = buildRaw ? buildRaw.split(".") : [];
  return {
    major,
    minor,
    patch,
    prerelease,
    buildMetadata,
    raw: trimmed
  };
}

/**
 * Compares two SemVer 2.0.0 versions per specification precedence (ignoring build metadata).
 */
export function compareSemver(a: ParsedSemver, b: ParsedSemver): number {
  if (a.major !== b.major) return a.major - b.major;
  if (a.minor !== b.minor) return a.minor - b.minor;
  if (a.patch !== b.patch) return a.patch - b.patch;

  const aPre = a.prerelease;
  const bPre = b.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.min(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    const idA = aPre[i]!;
    const idB = bPre[i]!;
    if (idA === idB) continue;
    if (typeof idA === "number" && typeof idB === "number") return idA - idB;
    if (typeof idA === "number") return -1;
    if (typeof idB === "number") return 1;
    return idA < idB ? -1 : 1;
  }
  return aPre.length - bPre.length;
}

function stableSemver(major: number, minor: number, patch: number): ParsedSemver {
  return {
    major,
    minor,
    patch,
    prerelease: [],
    buildMetadata: [],
    raw: `${String(major)}.${String(minor)}.${String(patch)}`
  };
}

function satisfiesRange(version: ParsedSemver, rangeExpr: string): boolean | null {
  const tokens = rangeExpr
    .trim()
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return null;

  const comparators: { readonly op: string; readonly target: ParsedSemver }[] = [];
  for (const token of tokens) {
    const m = /^(>=|<=|>|<|=)?(.+)$/.exec(token);
    if (!m) return null;
    const op = m[1] ?? "=";
    const target = parseSemver(m[2]!);
    if (!target) return null;
    comparators.push({ op, target });
  }

  for (const { op, target } of comparators) {
    const cmp = compareSemver(version, target);
    if (op === "=" && cmp !== 0) return false;
    if (op === ">=" && cmp < 0) return false;
    if (op === ">" && cmp <= 0) return false;
    if (op === "<=" && cmp > 0) return false;
    if (op === "<" && cmp >= 0) return false;
  }

  // SemVer range rule: prereleases only satisfy a comparator set that explicitly targets a prerelease on the same [major, minor, patch].
  if (version.prerelease.length > 0) {
    const hasMatchingPrereleaseComparator = comparators.some(
      ({ target }) =>
        target.prerelease.length > 0 &&
        target.major === version.major &&
        target.minor === version.minor &&
        target.patch === version.patch
    );
    if (!hasMatchingPrereleaseComparator) {
      return false;
    }
  }

  return true;
}

/**
 * Evaluates declared engineCompatibility cleanly, distinguishing Genesis v0.1.x imports from native v0.2.x definitions.
 */
export function assessExperimentEngineCompatibility(
  def: Pick<ExperimentDefinitionV1, "engineCompatibility">,
  currentEngineVersion: string = PARADOX_CORE_VERSION
): EngineCompatibilityAssessment {
  const declared = def.engineCompatibility.trim();
  const engineSemver = parseSemver(currentEngineVersion);
  if (!engineSemver) {
    return {
      compatible: false,
      legacyGenesisRange: false,
      exactRuntimeMatch: false,
      declaredRange: declared,
      currentEngineVersion
    };
  }

  const nativeMatch = satisfiesRange(engineSemver, declared);
  if (nativeMatch === true) {
    return {
      compatible: true,
      legacyGenesisRange: false,
      exactRuntimeMatch: true,
      declaredRange: declared,
      currentEngineVersion
    };
  }

  const legacyRungs: readonly {
    readonly label: string;
    readonly probeVersion: ParsedSemver;
    readonly minEngine: ParsedSemver;
    readonly maxBoundToken: string;
  }[] = [
    { label: "v0.7.0", probeVersion: stableSemver(0, 7, 0), minEngine: stableSemver(0, 8, 0), maxBoundToken: "<0.8.0" },
    { label: "v0.6.0", probeVersion: stableSemver(0, 6, 0), minEngine: stableSemver(0, 7, 0), maxBoundToken: "<0.7.0" },
    { label: "v0.5.0", probeVersion: stableSemver(0, 5, 0), minEngine: stableSemver(0, 6, 0), maxBoundToken: "<0.6.0" },
    { label: "v0.4.0", probeVersion: stableSemver(0, 4, 0), minEngine: stableSemver(0, 5, 0), maxBoundToken: "<0.5.0" },
    { label: "v0.3.0", probeVersion: stableSemver(0, 3, 0), minEngine: stableSemver(0, 4, 0), maxBoundToken: "<0.4.0" },
    { label: "v0.2.0", probeVersion: stableSemver(0, 2, 0), minEngine: stableSemver(0, 3, 0), maxBoundToken: "<0.3.0" },
    { label: "v0.1.0", probeVersion: stableSemver(0, 1, 0), minEngine: stableSemver(0, 2, 0), maxBoundToken: "<0.2.0" }
  ];

  if (nativeMatch === false) {
    for (const rung of legacyRungs) {
      const tokens = declared.trim().split(/\s+/);
      if (
        compareSemver(engineSemver, rung.minEngine) >= 0 &&
        satisfiesRange(rung.probeVersion, declared) === true &&
        tokens.includes(rung.maxBoundToken)
      ) {
        return {
          compatible: true,
          legacyGenesisRange: true,
          exactRuntimeMatch: false,
          declaredRange: declared,
          currentEngineVersion,
          advisoryNotice: `Experiment declares ${rung.label} compatibility (${declared}). Declarative definition imports cleanly on engine ${currentEngineVersion}, without guaranteeing identical cross-version digests to ${rung.label}.`
        };
      }
    }
  }

  return {
    compatible: false,
    legacyGenesisRange: false,
    exactRuntimeMatch: false,
    declaredRange: declared,
    currentEngineVersion
  };
}

/**
 * Deterministically upgrades a validated legacy ExperimentDefinitionV1 compatibility range to current bounds
 * while preserving schema capability floor (1.0.0 generic vs 1.1.0 replication).
 */
export function migrateLegacyExperimentToCurrentEngine(def: ExperimentDefinitionV1): ExperimentDefinitionV1 {
  const cloned = deepCloneJson(def);
  const compat = assessExperimentEngineCompatibility(cloned);
  if (!compat.compatible) {
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      `Cannot migrate experiment with incompatible engineCompatibility "${cloned.engineCompatibility}"`
    );
  }
  const targetCompat =
    cloned.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 || hasConsensusFeatures(cloned)
      ? CONSENSUS_ENGINE_COMPATIBILITY
      : cloned.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_2 || hasResilienceFeatures(cloned)
        ? RESILIENCE_ENGINE_COMPATIBILITY
        : cloned.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_1 || hasReplicationFeatures(cloned)
          ? REPLICATION_ENGINE_COMPATIBILITY
          : SUPPORTED_ENGINE_COMPATIBILITY;
  return {
    ...cloned,
    engineCompatibility: targetCompat
  };
}

export interface ValidationIssue {
  readonly code: string;
  readonly severity: ValidationSeverity;
  readonly message: string;
  readonly entityId?: string;
  readonly fieldPath?: string;
}

export interface ValidationResult {
  readonly valid: boolean;
  readonly issues: readonly ValidationIssue[];
  readonly experiment?: ExperimentDefinitionV1;
}

function undirectedPairKey(a: string, b: string): string {
  return a < b ? `${a}\u0000${b}` : `${b}\u0000${a}`;
}

function resolveEffectiveLimits(def: ExperimentDefinitionV1): ResourceLimits {
  const maxVirtualTimeUs =
    def.limits?.maxVirtualTimeMs !== undefined
      ? msToUs(def.limits.maxVirtualTimeMs)
      : DEFAULT_RESOURCE_LIMITS.maxVirtualTimeUs;

  return {
    maxNodes: def.limits?.maxNodes ?? DEFAULT_RESOURCE_LIMITS.maxNodes,
    maxLinks: def.limits?.maxLinks ?? DEFAULT_RESOURCE_LIMITS.maxLinks,
    maxVirtualTimeUs,
    maxPendingEvents: def.limits?.maxPendingEvents ?? DEFAULT_RESOURCE_LIMITS.maxPendingEvents,
    maxSimulationEvents: def.limits?.maxSimulationEvents ?? DEFAULT_RESOURCE_LIMITS.maxSimulationEvents,
    maxSameTimestampEvents:
      def.limits?.maxSameTimestampEvents ?? DEFAULT_RESOURCE_LIMITS.maxSameTimestampEvents,
    maxQueueDepthPerComponent:
      def.limits?.maxQueueDepthPerComponent ?? DEFAULT_RESOURCE_LIMITS.maxQueueDepthPerComponent,
    maxTraceEvents: def.limits?.maxTraceEvents ?? DEFAULT_RESOURCE_LIMITS.maxTraceEvents,
    maxTrackedRequestLatencies:
      def.limits?.maxTrackedRequestLatencies ?? DEFAULT_RESOURCE_LIMITS.maxTrackedRequestLatencies
  };
}

function checkQuantizableMs(
  ms: number | undefined,
  maxUs: number,
  fieldPath: string,
  entityId: string | undefined,
  issues: ValidationIssue[]
): void {
  if (ms === undefined) return;
  try {
    const us = msToUs(ms);
    if (us > maxUs) {
      issues.push({
        code: "TIME_EXCEEDS_LIMIT",
        severity: "error",
        message: `${fieldPath} (${String(ms)} ms) exceeds configured maxVirtualTimeUs (${String(maxUs / 1000)} ms)`,
        ...(entityId !== undefined ? { entityId } : {}),
        fieldPath
      });
    }
  } catch (error) {
    issues.push({
      code: "INVALID_TIME_VALUE",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      ...(entityId !== undefined ? { entityId } : {}),
      fieldPath
    });
  }
}

/**
 * Determines whether an experiment defines replication nodes, session consistency, or read/write split routes.
 */
export function hasReplicationFeatures(def: Pick<ExperimentDefinitionV1, "nodes">): boolean {
  for (const node of def.nodes) {
    if (node.kind === "replicated_primary" || node.kind === "replicated_replica") {
      return true;
    }
    if (
      node.kind === "client" &&
      (node.config.keySpaceSize !== undefined ||
        node.config.sessionCount !== undefined ||
        node.config.operationConsistency !== undefined)
    ) {
      return true;
    }
    if (
      node.kind === "app_server" &&
      (node.config.downstreamWriteTargetId !== undefined ||
        node.config.downstreamReadTargets !== undefined ||
        node.config.readRoutingPolicy !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

const RESILIENCE_FAULT_TYPES = new Set<string>([
  "CLOCK_SKEW",
  "CLOCK_SKEW_RESET",
  "DISK_SLOW_IO",
  "DISK_SLOW_IO_RESTORE",
  "DISK_FAILURE",
  "DISK_RECOVER"
]);

const DISK_FAULT_TYPES = new Set<string>([
  "DISK_SLOW_IO",
  "DISK_SLOW_IO_RESTORE",
  "DISK_FAILURE",
  "DISK_RECOVER"
]);

const CLOCK_FAULT_TYPES = new Set<string>(["CLOCK_SKEW", "CLOCK_SKEW_RESET"]);

const DISK_SUPPORTED_NODE_KINDS = new Set<ExperimentNode["kind"]>([
  "database",
  "replicated_primary",
  "replicated_replica",
  "message_queue",
  "raft_node"
]);

/**
 * Determines whether an experiment defines message queues, resilience policies, or clock/disk faults.
 */
export function hasResilienceFeatures(
  def: Pick<ExperimentDefinitionV1, "nodes" | "faults" | "recordedCommands">
): boolean {
  for (const node of def.nodes) {
    if (node.kind === "message_queue") {
      return true;
    }
    if (
      node.kind === "client" &&
      (node.config.retryPolicy !== undefined ||
        node.config.circuitBreaker !== undefined ||
        node.config.attachIdempotencyKey !== undefined)
    ) {
      return true;
    }
    if (
      node.kind === "app_server" &&
      (node.config.rateLimiter !== undefined ||
        node.config.downstreamCircuitBreaker !== undefined ||
        node.config.downstreamRetryPolicy !== undefined ||
        node.config.attachIdempotencyKey !== undefined ||
        node.config.downstreamQueueTarget !== undefined)
    ) {
      return true;
    }
    if (
      (node.kind === "database" || node.kind === "replicated_primary") &&
      (node.config.rateLimiter !== undefined || node.config.idempotency !== undefined)
    ) {
      return true;
    }
  }
  for (const fault of def.faults) {
    if (RESILIENCE_FAULT_TYPES.has(fault.type)) {
      return true;
    }
  }
  for (const cmd of def.recordedCommands) {
    if (RESILIENCE_FAULT_TYPES.has(cmd.action.kind)) {
      return true;
    }
  }
  return false;
}

/**
 * Determines whether an experiment defines Raft consensus nodes or consensus-specific routing policies.
 */
export function hasConsensusFeatures(def: Pick<ExperimentDefinitionV1, "nodes">): boolean {
  for (const node of def.nodes) {
    if (node.kind === "raft_node") {
      return true;
    }
    if (
      node.kind === "client" &&
      (node.config.consensusPeerIds !== undefined || node.config.raftReadConsistency !== undefined)
    ) {
      return true;
    }
    if (
      node.kind === "app_server" &&
      (node.config.downstreamConsensusTargets !== undefined || node.config.raftReadConsistency !== undefined)
    ) {
      return true;
    }
  }
  return false;
}

function validateRetryPolicySemantic(
  policy: RetryPolicyConfig | undefined,
  fieldPath: string,
  entityId: string,
  issues: ValidationIssue[]
): void {
  if (!policy) return;
  try {
    validateRetryPolicyConfig(policy);
  } catch (error) {
    issues.push({
      code: "INVALID_RETRY_POLICY",
      severity: "error",
      message: error instanceof Error ? error.message : String(error),
      entityId,
      fieldPath
    });
  }
  checkQuantizableMs(
    policy.perAttemptTimeoutMs,
    HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
    `${fieldPath}.perAttemptTimeoutMs`,
    entityId,
    issues
  );
  checkQuantizableMs(
    policy.baseBackoffMs,
    HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
    `${fieldPath}.baseBackoffMs`,
    entityId,
    issues
  );
  checkQuantizableMs(
    policy.maxBackoffMs,
    HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
    `${fieldPath}.maxBackoffMs`,
    entityId,
    issues
  );
  if (policy.retryBudget) {
    checkQuantizableMs(
      policy.retryBudget.windowMs,
      HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
      `${fieldPath}.retryBudget.windowMs`,
      entityId,
      issues
    );
  }
}

function validateCircuitBreakerSemantic(
  cfg: CircuitBreakerConfig | undefined,
  fieldPath: string,
  entityId: string,
  issues: ValidationIssue[]
): void {
  if (!cfg) return;
  if (
    cfg.halfOpenSuccessThreshold !== undefined &&
    cfg.halfOpenSuccessThreshold > cfg.halfOpenMaxCalls
  ) {
    issues.push({
      code: "INVALID_CIRCUIT_BREAKER_CONFIG",
      severity: "error",
      message: `CircuitBreaker halfOpenSuccessThreshold (${String(cfg.halfOpenSuccessThreshold)}) cannot exceed halfOpenMaxCalls (${String(cfg.halfOpenMaxCalls)})`,
      entityId,
      fieldPath: `${fieldPath}.halfOpenSuccessThreshold`
    });
  }
  checkQuantizableMs(
    cfg.openDurationMs,
    HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
    `${fieldPath}.openDurationMs`,
    entityId,
    issues
  );
}

function validateTokenBucketSemantic(
  cfg: TokenBucketConfig | undefined,
  fieldPath: string,
  entityId: string,
  issues: ValidationIssue[]
): void {
  if (!cfg) return;
  if (cfg.tokensPerRequest !== undefined && cfg.tokensPerRequest > cfg.bucketCapacity) {
    issues.push({
      code: "INVALID_RATE_LIMITER_CONFIG",
      severity: "error",
      message: `TokenBucket tokensPerRequest (${String(cfg.tokensPerRequest)}) cannot exceed bucketCapacity (${String(cfg.bucketCapacity)})`,
      entityId,
      fieldPath: `${fieldPath}.tokensPerRequest`
    });
  }
}

function validateIdempotencySemantic(
  cfg: IdempotencyCacheConfig | undefined,
  fieldPath: string,
  entityId: string,
  issues: ValidationIssue[]
): void {
  if (!cfg) return;
  checkQuantizableMs(
    cfg.ttlMs,
    HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
    `${fieldPath}.ttlMs`,
    entityId,
    issues
  );
}

/**
 * Performs structural Zod validation plus semantic distributed-topology verification.
 */
export function validateExperiment(input: unknown): ValidationResult {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return {
      valid: false,
      issues: [
        {
          code: "INVALID_EXPERIMENT_SCHEMA",
          severity: "error",
          message: "Experiment payload must be a JSON object"
        }
      ]
    };
  }

  const maybeRecord = input as Record<string, unknown>;
  if (
    typeof maybeRecord.schemaVersion !== "string" ||
    !(EXPERIMENT_SCHEMA_VERSIONS as readonly string[]).includes(maybeRecord.schemaVersion)
  ) {
    return {
      valid: false,
      issues: [
        {
          code: "UNSUPPORTED_SCHEMA_VERSION",
          severity: "error",
          message: `Unsupported schemaVersion "${String(maybeRecord.schemaVersion)}". Expected one of ${EXPERIMENT_SCHEMA_VERSIONS.join(", ")}.`,
          fieldPath: "schemaVersion"
        }
      ]
    };
  }

  const parsed = ExperimentDefinitionV1Schema.safeParse(input);
  if (!parsed.success) {
    const issues: ValidationIssue[] = parsed.error.issues.map((issue) => ({
      code: "INVALID_EXPERIMENT_SCHEMA",
      severity: "error",
      message: issue.message,
      fieldPath: issue.path.join(".")
    }));
    return { valid: false, issues };
  }

  const def = parsed.data;
  const issues: ValidationIssue[] = [];
  const limits = resolveEffectiveLimits(def);

  const engineCompat = assessExperimentEngineCompatibility(def);
  if (!engineCompat.compatible) {
    issues.push({
      code: "UNSUPPORTED_ENGINE_COMPATIBILITY",
      severity: "error",
      message: `Experiment engineCompatibility "${def.engineCompatibility}" does not support current engine (${engineCompat.currentEngineVersion})`,
      fieldPath: "engineCompatibility"
    });
  }

  const usesReplication = hasReplicationFeatures(def);
  if (usesReplication) {
    if (
      def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_1 &&
      def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 &&
      def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3
    ) {
      issues.push({
        code: "REPLICATION_REQUIRES_SCHEMA_1_1",
        severity: "error",
        message: `Replication nodes and consistency policies require schemaVersion "${EXPERIMENT_SCHEMA_VERSION_1_1}", "${EXPERIMENT_SCHEMA_VERSION_1_2}", or "${EXPERIMENT_SCHEMA_VERSION_1_3}" (got "${def.schemaVersion}")`,
        fieldPath: "schemaVersion"
      });
    }
    if (satisfiesRange(stableSemver(0, 2, 0), def.engineCompatibility) === true) {
      issues.push({
        code: "INCOMPATIBLE_REPLICATION_ENGINE_METADATA",
        severity: "error",
        message: `Replication schema requires engineCompatibility excluding pre-v0.3.0 engines (e.g. "${REPLICATION_ENGINE_COMPATIBILITY}")`,
        fieldPath: "engineCompatibility"
      });
    }
  }

  const usesResilience = hasResilienceFeatures(def);
  if (usesResilience) {
    if (
      def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_2 &&
      def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3
    ) {
      issues.push({
        code: "RESILIENCE_REQUIRES_SCHEMA_1_2",
        severity: "error",
        message: `Message queues, resilience policies, and clock/disk faults require schemaVersion "${EXPERIMENT_SCHEMA_VERSION_1_2}" or "${EXPERIMENT_SCHEMA_VERSION_1_3}" (got "${def.schemaVersion}")`,
        fieldPath: "schemaVersion"
      });
    }
    if (
      satisfiesRange(stableSemver(0, 3, 0), def.engineCompatibility) === true ||
      satisfiesRange(stableSemver(0, 2, 0), def.engineCompatibility) === true ||
      satisfiesRange(stableSemver(0, 1, 0), def.engineCompatibility) === true
    ) {
      issues.push({
        code: "INCOMPATIBLE_RESILIENCE_ENGINE_METADATA",
        severity: "error",
        message: `Resilience schema "${EXPERIMENT_SCHEMA_VERSION_1_2}" requires engineCompatibility excluding pre-v0.4.0 engines (e.g. "${RESILIENCE_ENGINE_COMPATIBILITY}")`,
        fieldPath: "engineCompatibility"
      });
    }
  }

  const usesConsensus = hasConsensusFeatures(def);
  if (usesConsensus) {
    if (def.schemaVersion !== EXPERIMENT_SCHEMA_VERSION_1_3) {
      issues.push({
        code: "CONSENSUS_REQUIRES_SCHEMA_1_3",
        severity: "error",
        message: `Raft consensus nodes and routing options require schemaVersion "${EXPERIMENT_SCHEMA_VERSION_1_3}" (got "${def.schemaVersion}")`,
        fieldPath: "schemaVersion"
      });
    }
    if (
      satisfiesRange(stableSemver(0, 4, 0), def.engineCompatibility) === true ||
      satisfiesRange(stableSemver(0, 3, 0), def.engineCompatibility) === true ||
      satisfiesRange(stableSemver(0, 2, 0), def.engineCompatibility) === true ||
      satisfiesRange(stableSemver(0, 1, 0), def.engineCompatibility) === true
    ) {
      issues.push({
        code: "INCOMPATIBLE_CONSENSUS_ENGINE_METADATA",
        severity: "error",
        message: `Consensus schema "${EXPERIMENT_SCHEMA_VERSION_1_3}" requires engineCompatibility excluding pre-v0.5.0 engines (e.g. "${CONSENSUS_ENGINE_COMPATIBILITY}")`,
        fieldPath: "engineCompatibility"
      });
    }
  }

  if ((usesConsensus || def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3) && def.termination.maxVirtualTimeMs === undefined) {
    issues.push({
      code: "CONSENSUS_REQUIRES_BOUNDED_VIRTUAL_TIME",
      severity: "error",
      message: "Consensus experiments schedule recurring election/heartbeat timers and require a bounded termination.maxVirtualTimeMs",
      fieldPath: "termination.maxVirtualTimeMs"
    });
  }

  if (
    def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_2 ||
    def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 ||
    usesResilience
  ) {
    let totalMaxQueueDepth = 0;
    let totalMaxDlqDepth = 0;
    let totalMaxRateLimiterQueueDepth = 0;
    let totalMaxIdempotencyEntries = 0;

    for (let i = 0; i < def.nodes.length; i++) {
      const node = def.nodes[i]!;
      if (node.kind === "client") {
        validateRetryPolicySemantic(node.config.retryPolicy, `nodes.${String(i)}.config.retryPolicy`, node.id, issues);
        validateCircuitBreakerSemantic(
          node.config.circuitBreaker,
          `nodes.${String(i)}.config.circuitBreaker`,
          node.id,
          issues
        );
      } else if (node.kind === "app_server") {
        validateTokenBucketSemantic(node.config.rateLimiter, `nodes.${String(i)}.config.rateLimiter`, node.id, issues);
        validateCircuitBreakerSemantic(
          node.config.downstreamCircuitBreaker,
          `nodes.${String(i)}.config.downstreamCircuitBreaker`,
          node.id,
          issues
        );
        validateRetryPolicySemantic(
          node.config.downstreamRetryPolicy,
          `nodes.${String(i)}.config.downstreamRetryPolicy`,
          node.id,
          issues
        );
        if (node.config.rateLimiter?.enabled) {
          totalMaxRateLimiterQueueDepth += node.config.rateLimiter.maxQueueDepth ?? 128;
        }
      } else if (node.kind === "database" || node.kind === "replicated_primary") {
        validateTokenBucketSemantic(node.config.rateLimiter, `nodes.${String(i)}.config.rateLimiter`, node.id, issues);
        validateIdempotencySemantic(node.config.idempotency, `nodes.${String(i)}.config.idempotency`, node.id, issues);
        if (node.config.rateLimiter?.enabled) {
          totalMaxRateLimiterQueueDepth += node.config.rateLimiter.maxQueueDepth ?? 128;
        }
        if (node.config.idempotency?.enabled) {
          totalMaxIdempotencyEntries += node.config.idempotency.maxEntries;
        }
      } else if (node.kind === "message_queue") {
        if (node.config.deliveryGuarantee === "EXACTLY_ONCE") {
          issues.push({
            code: "UNVERIFIED_EXACTLY_ONCE_REJECTED",
            severity: "error",
            message: `MessageQueue "${node.id}" rejects EXACTLY_ONCE delivery: PARADOX v0.4.0 explicitly models AT_MOST_ONCE and AT_LEAST_ONCE only`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.deliveryGuarantee`
          });
        }
        checkQuantizableMs(
          node.config.ackTimeoutMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `nodes.${String(i)}.config.ackTimeoutMs`,
          node.id,
          issues
        );
        checkQuantizableMs(
          node.config.redeliveryDelayMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `nodes.${String(i)}.config.redeliveryDelayMs`,
          node.id,
          issues
        );
        checkQuantizableMs(
          node.config.messageTtlMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `nodes.${String(i)}.config.messageTtlMs`,
          node.id,
          issues
        );
        validateTokenBucketSemantic(node.config.rateLimiter, `nodes.${String(i)}.config.rateLimiter`, node.id, issues);
        validateIdempotencySemantic(node.config.idempotency, `nodes.${String(i)}.config.idempotency`, node.id, issues);
        totalMaxQueueDepth += node.config.maxQueueDepth;
        totalMaxDlqDepth += node.config.maxDlqDepth;
        if (node.config.rateLimiter?.enabled) {
          totalMaxRateLimiterQueueDepth += node.config.rateLimiter.maxQueueDepth ?? 128;
        }
        if (node.config.idempotency?.enabled) {
          totalMaxIdempotencyEntries += node.config.idempotency.maxEntries;
        }
      }
    }

    const budget = assessAggregateResilienceBudget({
      totalMaxQueueDepth,
      totalMaxDlqDepth,
      totalMaxRateLimiterQueueDepth,
      totalMaxIdempotencyEntries
    });
    if (!budget.withinBudget) {
      issues.push({
        code: "RESOURCE_LIMIT_EXCEEDED",
        severity: "error",
        message: budget.violations.join("; "),
        fieldPath: "nodes"
      });
    }
  }

  if (
    def.termination.maxVirtualTimeMs === undefined &&
    def.termination.maxEventsProcessed === undefined &&
    def.termination.maxGeneratedRequests === undefined &&
    def.termination.stopWhenIdle !== true
  ) {
    issues.push({
      code: "MISSING_TERMINATION_CONDITION",
      severity: "error",
      message: "Experiment must specify at least one termination condition",
      fieldPath: "termination"
    });
  }

  checkQuantizableMs(
    def.termination.maxVirtualTimeMs,
    limits.maxVirtualTimeUs,
    "termination.maxVirtualTimeMs",
    undefined,
    issues
  );

  if (def.nodes.length > limits.maxNodes) {
    issues.push({
      code: "NODE_LIMIT_EXCEEDED",
      severity: "error",
      message: `Node count (${String(def.nodes.length)}) exceeds limit (${String(limits.maxNodes)})`,
      fieldPath: "nodes"
    });
  }
  if (def.links.length > limits.maxLinks) {
    issues.push({
      code: "LINK_LIMIT_EXCEEDED",
      severity: "error",
      message: `Link count (${String(def.links.length)}) exceeds limit (${String(limits.maxLinks)})`,
      fieldPath: "links"
    });
  }

  const nodeMap = new Map<string, ExperimentNode>();
  const allEntityIds = new Set<string>();
  let clientCount = 0;

  for (let i = 0; i < def.nodes.length; i++) {
    const node = def.nodes[i]!;
    if (allEntityIds.has(node.id)) {
      issues.push({
        code: "DUPLICATE_ID",
        severity: "error",
        message: `Duplicate node/entity id "${node.id}"`,
        entityId: node.id,
        fieldPath: `nodes.${String(i)}.id`
      });
      continue;
    }
    allEntityIds.add(node.id);
    nodeMap.set(node.id, node);
    if (node.kind === "client") {
      clientCount += 1;
    }
  }

  if (clientCount === 0) {
    issues.push({
      code: "NO_CLIENT_NODE",
      severity: "error",
      message: "Topology must contain at least one Client workload generator node",
      fieldPath: "nodes"
    });
  }

  const linkMap = new Map<string, ExperimentLink>();
  const pairSet = new Set<string>();

  for (let i = 0; i < def.links.length; i++) {
    const link = def.links[i]!;
    if (allEntityIds.has(link.id)) {
      issues.push({
        code: "DUPLICATE_ID",
        severity: "error",
        message: `Link id "${link.id}" collides with an existing node or link id`,
        entityId: link.id,
        fieldPath: `links.${String(i)}.id`
      });
    } else {
      allEntityIds.add(link.id);
      linkMap.set(link.id, link);
    }

    if (link.sourceId === link.targetId) {
      issues.push({
        code: "SELF_LOOP_LINK",
        severity: "error",
        message: `Link "${link.id}" cannot connect node "${link.sourceId}" to itself`,
        entityId: link.id,
        fieldPath: `links.${String(i)}`
      });
    }
    if (!nodeMap.has(link.sourceId)) {
      issues.push({
        code: "DANGLING_LINK_ENDPOINT",
        severity: "error",
        message: `Link "${link.id}" references missing sourceId "${link.sourceId}"`,
        entityId: link.id,
        fieldPath: `links.${String(i)}.sourceId`
      });
    }
    if (!nodeMap.has(link.targetId)) {
      issues.push({
        code: "DANGLING_LINK_ENDPOINT",
        severity: "error",
        message: `Link "${link.id}" references missing targetId "${link.targetId}"`,
        entityId: link.id,
        fieldPath: `links.${String(i)}.targetId`
      });
    }

    const pair = undirectedPairKey(link.sourceId, link.targetId);
    if (pairSet.has(pair)) {
      issues.push({
        code: "DUPLICATE_LINK_PAIR",
        severity: "error",
        message: `Multiple links connect "${link.sourceId}" and "${link.targetId}". Use one bidirectional link per node pair.`,
        entityId: link.id,
        fieldPath: `links.${String(i)}`
      });
    } else {
      pairSet.add(pair);
    }

    checkQuantizableMs(
      link.forward.baseLatencyMs,
      limits.maxVirtualTimeUs,
      `links.${String(i)}.forward.baseLatencyMs`,
      link.id,
      issues
    );
    checkQuantizableMs(
      link.forward.jitterMs,
      limits.maxVirtualTimeUs,
      `links.${String(i)}.forward.jitterMs`,
      link.id,
      issues
    );
    checkQuantizableMs(
      link.reverse.baseLatencyMs,
      limits.maxVirtualTimeUs,
      `links.${String(i)}.reverse.baseLatencyMs`,
      link.id,
      issues
    );
    checkQuantizableMs(
      link.reverse.jitterMs,
      limits.maxVirtualTimeUs,
      `links.${String(i)}.reverse.jitterMs`,
      link.id,
      issues
    );
  }

  for (let i = 0; i < def.nodes.length; i++) {
    const node = def.nodes[i]!;
    if (node.kind === "client") {
      checkQuantizableMs(
        node.config.requestTimeoutMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.requestTimeoutMs`,
        node.id,
        issues
      );
      if (node.config.burstConfig) {
        checkQuantizableMs(
          node.config.burstConfig.burstDurationMs,
          limits.maxVirtualTimeUs,
          `nodes.${String(i)}.config.burstConfig.burstDurationMs`,
          node.id,
          issues
        );
        checkQuantizableMs(
          node.config.burstConfig.quietDurationMs,
          limits.maxVirtualTimeUs,
          `nodes.${String(i)}.config.burstConfig.quietDurationMs`,
          node.id,
          issues
        );
      }
      if (node.config.arrivalPattern === "burst" && !node.config.burstConfig) {
        issues.push({
          code: "MISSING_BURST_CONFIG",
          severity: "error",
          message: `Client "${node.id}" uses burst arrivalPattern without burstConfig`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.burstConfig`
        });
      }
      if (node.config.arrivalPattern === "finite_batch" && node.config.maxRequests === undefined) {
        issues.push({
          code: "MISSING_MAX_REQUESTS",
          severity: "error",
          message: `Client "${node.id}" uses finite_batch arrivalPattern without maxRequests`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxRequests`
        });
      }
      const target = nodeMap.get(node.config.targetId);
      if (!target) {
        issues.push({
          code: "MISSING_TARGET_NODE",
          severity: "error",
          message: `Client "${node.id}" targets missing node "${node.config.targetId}"`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.targetId`
        });
      } else {
        const clientTargetAllowed =
          target.kind === "load_balancer" ||
          target.kind === "app_server" ||
          target.kind === "message_queue" ||
          (def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 && target.kind === "raft_node");
        if (!clientTargetAllowed) {
          issues.push({
            code: "INVALID_CLIENT_TARGET_KIND",
            severity: "error",
            message: `Client "${node.id}" cannot target "${target.kind}" node "${target.id}" directly`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.targetId`
          });
        }
        if (!pairSet.has(undirectedPairKey(node.id, target.id))) {
          issues.push({
            code: "MISSING_LINK_FOR_ROUTE",
            severity: "error",
            message: `No bidirectional network link connects Client "${node.id}" to "${target.id}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.targetId`
          });
        }
      }
      if (node.config.consensusPeerIds !== undefined) {
        if (!node.config.consensusPeerIds.includes(node.config.targetId)) {
          issues.push({
            code: "CONSENSUS_TARGET_NOT_IN_PEERS",
            severity: "error",
            message: `Client "${node.id}" targetId "${node.config.targetId}" must be listed inside consensusPeerIds`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.consensusPeerIds`
          });
        }
        const seenPeers = new Set<string>();
        for (let pIdx = 0; pIdx < node.config.consensusPeerIds.length; pIdx++) {
          const peerId = node.config.consensusPeerIds[pIdx]!;
          if (seenPeers.has(peerId)) {
            issues.push({
              code: "DUPLICATE_CONSENSUS_TARGET",
              severity: "error",
              message: `Client "${node.id}" lists duplicate consensus peer "${peerId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.consensusPeerIds.${String(pIdx)}`
            });
            continue;
          }
          seenPeers.add(peerId);
          const peerNode = nodeMap.get(peerId);
          if (!peerNode) {
            issues.push({
              code: "MISSING_TARGET_NODE",
              severity: "error",
              message: `Client "${node.id}" consensusPeerIds[${String(pIdx)}] "${peerId}" not found`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.consensusPeerIds.${String(pIdx)}`
            });
          } else {
            if (peerNode.kind !== "raft_node") {
              issues.push({
                code: "INVALID_CONSENSUS_TARGET_KIND",
                severity: "error",
                message: `Client "${node.id}" consensus peer "${peerId}" must be raft_node, got "${peerNode.kind}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.consensusPeerIds.${String(pIdx)}`
              });
            }
            if (!pairSet.has(undirectedPairKey(node.id, peerId))) {
              issues.push({
                code: "MISSING_LINK_FOR_ROUTE",
                severity: "error",
                message: `No bidirectional network link connects Client "${node.id}" to consensus peer "${peerId}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.consensusPeerIds.${String(pIdx)}`
              });
            }
          }
        }
      }
    } else if (node.kind === "load_balancer") {
      checkQuantizableMs(
        node.config.healthCheck.intervalMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.healthCheck.intervalMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.healthCheck.timeoutMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.healthCheck.timeoutMs`,
        node.id,
        issues
      );
      const seenTargets = new Set<string>();
      for (let t = 0; t < node.config.targets.length; t++) {
        const targetId = node.config.targets[t]!;
        if (seenTargets.has(targetId)) {
          issues.push({
            code: "DUPLICATE_LB_TARGET",
            severity: "error",
            message: `LoadBalancer "${node.id}" lists duplicate target "${targetId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.targets.${String(t)}`
          });
          continue;
        }
        seenTargets.add(targetId);
        const target = nodeMap.get(targetId);
        if (!target) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `LoadBalancer "${node.id}" targets missing backend "${targetId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.targets.${String(t)}`
          });
        } else {
          if (target.kind !== "app_server") {
            issues.push({
              code: "INVALID_LB_TARGET_KIND",
              severity: "error",
              message: `LoadBalancer "${node.id}" backend "${targetId}" must be app_server, got "${target.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.targets.${String(t)}`
            });
          }
          if (!pairSet.has(undirectedPairKey(node.id, targetId))) {
            issues.push({
              code: "MISSING_LINK_FOR_ROUTE",
              severity: "error",
              message: `No bidirectional network link connects LoadBalancer "${node.id}" to "${targetId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.targets.${String(t)}`
            });
          }
        }
      }
    } else if (node.kind === "app_server") {
      checkQuantizableMs(
        node.config.serviceTimeMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.serviceTimeMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.serviceJitterMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.serviceJitterMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.downstreamTimeoutMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.downstreamTimeoutMs`,
        node.id,
        issues
      );
      if (node.config.maxQueueDepth > limits.maxQueueDepthPerComponent) {
        issues.push({
          code: "QUEUE_LIMIT_EXCEEDED",
          severity: "error",
          message: `ApplicationServer "${node.id}" maxQueueDepth (${String(node.config.maxQueueDepth)}) exceeds limit (${String(limits.maxQueueDepthPerComponent)})`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxQueueDepth`
        });
      }
      if (node.config.downstreamTargetId !== undefined) {
        const db = nodeMap.get(node.config.downstreamTargetId);
        if (!db) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `ApplicationServer "${node.id}" downstreamTargetId "${node.config.downstreamTargetId}" not found`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.downstreamTargetId`
          });
        } else {
          if (
            db.kind !== "database" &&
            db.kind !== "replicated_primary" &&
            db.kind !== "replicated_replica" &&
            db.kind !== "message_queue" &&
            !(def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 && db.kind === "raft_node")
          ) {
            issues.push({
              code: "INVALID_DOWNSTREAM_TARGET_KIND",
              severity: "error",
              message: `ApplicationServer "${node.id}" downstream target "${db.id}" must be database, replicated_primary, replicated_replica, message_queue, or raft_node, got "${db.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamTargetId`
            });
          } else if (
            node.config.downstreamQueueTarget === true &&
            db.kind !== "message_queue" &&
            node.config.downstreamWriteTargetId === undefined
          ) {
            issues.push({
              code: "INVALID_DOWNSTREAM_TARGET_KIND",
              severity: "error",
              message: `ApplicationServer "${node.id}" sets downstreamQueueTarget=true but downstreamTargetId "${db.id}" is "${db.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamQueueTarget`
            });
          }
          if (!pairSet.has(undirectedPairKey(node.id, db.id))) {
            issues.push({
              code: "MISSING_LINK_FOR_ROUTE",
              severity: "error",
              message: `No bidirectional network link connects "${node.id}" to downstream node "${db.id}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamTargetId`
            });
          }
        }
      }
      if (node.config.downstreamWriteTargetId !== undefined) {
        const writeTarget = nodeMap.get(node.config.downstreamWriteTargetId);
        if (!writeTarget) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `ApplicationServer "${node.id}" downstreamWriteTargetId "${node.config.downstreamWriteTargetId}" not found`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.downstreamWriteTargetId`
          });
        } else {
          if (
            writeTarget.kind !== "database" &&
            writeTarget.kind !== "replicated_primary" &&
            writeTarget.kind !== "message_queue" &&
            !(def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 && writeTarget.kind === "raft_node")
          ) {
            issues.push({
              code: "INVALID_WRITE_TARGET_KIND",
              severity: "error",
              message: `ApplicationServer "${node.id}" write target "${writeTarget.id}" must be database, replicated_primary, message_queue, or raft_node, got "${writeTarget.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamWriteTargetId`
            });
          }
          if (!pairSet.has(undirectedPairKey(node.id, writeTarget.id))) {
            issues.push({
              code: "MISSING_LINK_FOR_ROUTE",
              severity: "error",
              message: `No bidirectional network link connects "${node.id}" to write target "${writeTarget.id}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamWriteTargetId`
            });
          }
        }
      }
      if (node.config.downstreamReadTargets !== undefined) {
        if (
          node.config.downstreamWriteTargetId === undefined &&
          node.config.downstreamTargetId === undefined
        ) {
          issues.push({
            code: "MISSING_WRITE_TARGET",
            severity: "error",
            message: `ApplicationServer "${node.id}" defines downstreamReadTargets without downstreamWriteTargetId or downstreamTargetId`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.downstreamReadTargets`
          });
        }
        const seenReadTargets = new Set<string>();
        for (let rIdx = 0; rIdx < node.config.downstreamReadTargets.length; rIdx++) {
          const readTargetId = node.config.downstreamReadTargets[rIdx]!;
          if (seenReadTargets.has(readTargetId)) {
            issues.push({
              code: "DUPLICATE_READ_TARGET",
              severity: "error",
              message: `ApplicationServer "${node.id}" lists duplicate read target "${readTargetId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamReadTargets.${String(rIdx)}`
            });
            continue;
          }
          seenReadTargets.add(readTargetId);
          const readTarget = nodeMap.get(readTargetId);
          if (!readTarget) {
            issues.push({
              code: "MISSING_TARGET_NODE",
              severity: "error",
              message: `ApplicationServer "${node.id}" downstreamReadTargets[${String(rIdx)}] "${readTargetId}" not found`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamReadTargets.${String(rIdx)}`
            });
          } else {
            if (
              readTarget.kind !== "database" &&
              readTarget.kind !== "replicated_primary" &&
              readTarget.kind !== "replicated_replica" &&
              !(def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_3 && readTarget.kind === "raft_node")
            ) {
              issues.push({
                code: "INVALID_READ_TARGET_KIND",
                severity: "error",
                message: `ApplicationServer "${node.id}" read target "${readTargetId}" must be database, replicated_primary, replicated_replica, or raft_node, got "${readTarget.kind}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.downstreamReadTargets.${String(rIdx)}`
              });
            }
            if (!pairSet.has(undirectedPairKey(node.id, readTarget.id))) {
              issues.push({
                code: "MISSING_LINK_FOR_ROUTE",
                severity: "error",
                message: `No bidirectional network link connects "${node.id}" to read target "${readTarget.id}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.downstreamReadTargets.${String(rIdx)}`
              });
            }
          }
        }
      }
      if (node.config.downstreamConsensusTargets !== undefined) {
        const seenConsensusTargets = new Set<string>();
        for (let cIdx = 0; cIdx < node.config.downstreamConsensusTargets.length; cIdx++) {
          const targetId = node.config.downstreamConsensusTargets[cIdx]!;
          if (seenConsensusTargets.has(targetId)) {
            issues.push({
              code: "DUPLICATE_CONSENSUS_TARGET",
              severity: "error",
              message: `ApplicationServer "${node.id}" lists duplicate consensus target "${targetId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamConsensusTargets.${String(cIdx)}`
            });
            continue;
          }
          seenConsensusTargets.add(targetId);
          const target = nodeMap.get(targetId);
          if (!target) {
            issues.push({
              code: "MISSING_TARGET_NODE",
              severity: "error",
              message: `ApplicationServer "${node.id}" downstreamConsensusTargets[${String(cIdx)}] "${targetId}" not found`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.downstreamConsensusTargets.${String(cIdx)}`
            });
          } else {
            if (target.kind !== "raft_node") {
              issues.push({
                code: "INVALID_CONSENSUS_TARGET_KIND",
                severity: "error",
                message: `ApplicationServer "${node.id}" consensus target "${targetId}" must be raft_node, got "${target.kind}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.downstreamConsensusTargets.${String(cIdx)}`
              });
            }
            if (!pairSet.has(undirectedPairKey(node.id, targetId))) {
              issues.push({
                code: "MISSING_LINK_FOR_ROUTE",
                severity: "error",
                message: `No bidirectional network link connects "${node.id}" to consensus target "${targetId}"`,
                entityId: node.id,
                fieldPath: `nodes.${String(i)}.config.downstreamConsensusTargets.${String(cIdx)}`
              });
            }
          }
        }
      }
    } else if (node.kind === "database") {
      checkQuantizableMs(
        node.config.readLatencyMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.readLatencyMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.writeLatencyMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.writeLatencyMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.latencyJitterMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.latencyJitterMs`,
        node.id,
        issues
      );
      if (node.config.maxQueueDepth > limits.maxQueueDepthPerComponent) {
        issues.push({
          code: "QUEUE_LIMIT_EXCEEDED",
          severity: "error",
          message: `Database "${node.id}" maxQueueDepth (${String(node.config.maxQueueDepth)}) exceeds limit (${String(limits.maxQueueDepthPerComponent)})`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxQueueDepth`
        });
      }
    } else if (node.kind === "replicated_primary") {
      checkQuantizableMs(node.config.readLatencyMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.readLatencyMs`, node.id, issues);
      checkQuantizableMs(node.config.writeLatencyMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.writeLatencyMs`, node.id, issues);
      checkQuantizableMs(node.config.latencyJitterMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.latencyJitterMs`, node.id, issues);
      checkQuantizableMs(node.config.replicationDelayMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.replicationDelayMs`, node.id, issues);
      checkQuantizableMs(node.config.writeAckTimeoutMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.writeAckTimeoutMs`, node.id, issues);
      checkQuantizableMs(node.config.catchupIntervalMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.catchupIntervalMs`, node.id, issues);
      checkQuantizableMs(node.config.walFlushIntervalMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.walFlushIntervalMs`, node.id, issues);
      if (node.config.maxQueueDepth > limits.maxQueueDepthPerComponent) {
        issues.push({
          code: "QUEUE_LIMIT_EXCEEDED",
          severity: "error",
          message: `ReplicatedPrimary "${node.id}" maxQueueDepth (${String(node.config.maxQueueDepth)}) exceeds limit (${String(limits.maxQueueDepthPerComponent)})`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxQueueDepth`
        });
      }
      try {
        validateReplicationPolicyConfig({
          replicaIds: node.config.replicaIds,
          replicationMode: node.config.replicationMode,
          writeAckPolicy: node.config.writeAckPolicy,
          requiredSyncReplicas: node.config.requiredSyncReplicas,
          standbyAckStage: node.config.standbyAckStage,
          writeAckTimeoutMs: node.config.writeAckTimeoutMs,
          writeTimeoutBehavior: node.config.writeTimeoutBehavior,
          crashDurabilityMode: node.config.crashDurabilityMode,
          recoveryPolicy: node.config.recoveryPolicy,
          replicationDelayMs: node.config.replicationDelayMs,
          replicationBatchSize: node.config.replicationBatchSize,
          catchupIntervalMs: node.config.catchupIntervalMs,
          maxLogEntries: node.config.maxLogEntries,
          walFlushIntervalMs: node.config.walFlushIntervalMs
        });
      } catch (err) {
        if (err instanceof ParadoxError) {
          const reasonCode =
            typeof err.details?.reasonCode === "string" ? err.details.reasonCode : "INVALID_REPLICATION_CONFIG";
          issues.push({
            code: reasonCode,
            severity: "error",
            message: err.message,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config`
          });
        } else {
          throw err;
        }
      }
      for (let rIdx = 0; rIdx < node.config.replicaIds.length; rIdx++) {
        const replicaId = node.config.replicaIds[rIdx]!;
        const replicaNode = nodeMap.get(replicaId);
        if (!replicaNode) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `ReplicatedPrimary "${node.id}" references missing replica "${replicaId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.replicaIds.${String(rIdx)}`
          });
        } else {
          if (replicaNode.kind !== "replicated_replica") {
            issues.push({
              code: "INVALID_REPLICA_TARGET_KIND",
              severity: "error",
              message: `ReplicatedPrimary "${node.id}" replica "${replicaId}" must be replicated_replica, got "${replicaNode.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.replicaIds.${String(rIdx)}`
            });
          } else if (replicaNode.config.primaryId !== node.id) {
            issues.push({
              code: "PRIMARY_REPLICA_MISMATCH",
              severity: "error",
              message: `Replica "${replicaId}" declares primaryId "${replicaNode.config.primaryId}" instead of "${node.id}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.replicaIds.${String(rIdx)}`
            });
          }
          if (!pairSet.has(undirectedPairKey(node.id, replicaId))) {
            issues.push({
              code: "MISSING_LINK_FOR_ROUTE",
              severity: "error",
              message: `No bidirectional network link connects Primary "${node.id}" to Replica "${replicaId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.replicaIds.${String(rIdx)}`
            });
          }
        }
      }
    } else if (node.kind === "replicated_replica") {
      checkQuantizableMs(node.config.applyLatencyMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.applyLatencyMs`, node.id, issues);
      checkQuantizableMs(node.config.applyJitterMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.applyJitterMs`, node.id, issues);
      checkQuantizableMs(node.config.readLatencyMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.readLatencyMs`, node.id, issues);
      checkQuantizableMs(node.config.waitForLsnTimeoutMs, limits.maxVirtualTimeUs, `nodes.${String(i)}.config.waitForLsnTimeoutMs`, node.id, issues);
      if (node.config.maxQueueDepth > limits.maxQueueDepthPerComponent) {
        issues.push({
          code: "QUEUE_LIMIT_EXCEEDED",
          severity: "error",
          message: `ReplicatedReplica "${node.id}" maxQueueDepth (${String(node.config.maxQueueDepth)}) exceeds limit (${String(limits.maxQueueDepthPerComponent)})`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxQueueDepth`
        });
      }
      const primaryNode = nodeMap.get(node.config.primaryId);
      if (!primaryNode) {
        issues.push({
          code: "MISSING_TARGET_NODE",
          severity: "error",
          message: `ReplicatedReplica "${node.id}" references missing primaryId "${node.config.primaryId}"`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.primaryId`
        });
      } else {
        if (primaryNode.kind !== "replicated_primary") {
          issues.push({
            code: "INVALID_PRIMARY_TARGET_KIND",
            severity: "error",
            message: `ReplicatedReplica "${node.id}" primary "${primaryNode.id}" must be replicated_primary, got "${primaryNode.kind}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.primaryId`
          });
        } else if (!primaryNode.config.replicaIds.includes(node.id)) {
          issues.push({
            code: "PRIMARY_REPLICA_MISMATCH",
            severity: "error",
            message: `ReplicatedPrimary "${primaryNode.id}" replicaIds does not include "${node.id}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.primaryId`
          });
        }
        if (!pairSet.has(undirectedPairKey(node.id, primaryNode.id))) {
          issues.push({
            code: "MISSING_LINK_FOR_ROUTE",
            severity: "error",
            message: `No bidirectional network link connects Replica "${node.id}" to Primary "${primaryNode.id}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.primaryId`
          });
        }
      }
    } else if (node.kind === "message_queue") {
      if (node.config.maxQueueDepth > limits.maxQueueDepthPerComponent) {
        issues.push({
          code: "QUEUE_LIMIT_EXCEEDED",
          severity: "error",
          message: `MessageQueue "${node.id}" maxQueueDepth (${String(node.config.maxQueueDepth)}) exceeds limit (${String(limits.maxQueueDepthPerComponent)})`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.maxQueueDepth`
        });
      }
      const seenConsumers = new Set<string>();
      for (let cIdx = 0; cIdx < node.config.consumerIds.length; cIdx++) {
        const consumerId = node.config.consumerIds[cIdx]!;
        if (seenConsumers.has(consumerId)) {
          issues.push({
            code: "DUPLICATE_QUEUE_CONSUMER",
            severity: "error",
            message: `MessageQueue "${node.id}" lists duplicate consumer "${consumerId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.consumerIds.${String(cIdx)}`
          });
          continue;
        }
        seenConsumers.add(consumerId);
        const consumerNode = nodeMap.get(consumerId);
        if (!consumerNode) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `MessageQueue "${node.id}" references missing consumer "${consumerId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.consumerIds.${String(cIdx)}`
          });
        } else {
          if (
            consumerNode.kind !== "app_server" &&
            consumerNode.kind !== "database" &&
            consumerNode.kind !== "replicated_primary"
          ) {
            issues.push({
              code: "INVALID_QUEUE_CONSUMER_KIND",
              severity: "error",
              message: `MessageQueue "${node.id}" consumer "${consumerId}" must be app_server, database, or replicated_primary, got "${consumerNode.kind}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.consumerIds.${String(cIdx)}`
            });
          }
          if (!pairSet.has(undirectedPairKey(node.id, consumerNode.id))) {
            issues.push({
              code: "MISSING_LINK_FOR_ROUTE",
              severity: "error",
              message: `No bidirectional network link connects MessageQueue "${node.id}" to consumer "${consumerId}"`,
              entityId: node.id,
              fieldPath: `nodes.${String(i)}.config.consumerIds.${String(cIdx)}`
            });
          }
        }
      }
    } else if (node.kind === "raft_node") {
      checkQuantizableMs(
        node.config.heartbeatIntervalMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.heartbeatIntervalMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.electionTimeoutMinMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.electionTimeoutMinMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.electionTimeoutMaxMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.electionTimeoutMaxMs`,
        node.id,
        issues
      );
      checkQuantizableMs(
        node.config.diskFlushLatencyMs,
        limits.maxVirtualTimeUs,
        `nodes.${String(i)}.config.diskFlushLatencyMs`,
        node.id,
        issues
      );

      try {
        validateConsensusConfig({
          clusterId: node.config.clusterId,
          nodeIds: node.config.clusterNodeIds,
          storageMode: node.config.storageMode,
          readConsistency: node.config.readConsistency,
          enablePreVote: node.config.enablePreVote,
          heartbeatIntervalMs: node.config.heartbeatIntervalMs,
          electionTimeoutMinMs: node.config.electionTimeoutMinMs,
          electionTimeoutMaxMs: node.config.electionTimeoutMaxMs,
          maxLogEntries: node.config.maxLogEntries,
          maxPendingAppendEntriesPerPeer: node.config.maxPendingAppendEntriesPerPeer,
          maxPendingPersistenceOpsPerNode: node.config.maxPendingPersistenceOpsPerNode
        });
      } catch (err) {
        if (err instanceof ParadoxError) {
          let code: string = err.code;
          if (err.message.includes("CONSENSUS_REQUIRES_DURABLE_STORAGE")) {
            code = "CONSENSUS_REQUIRES_DURABLE_STORAGE";
          } else if (err.message.includes("PRE_VOTE_NOT_SUPPORTED")) {
            code = "PRE_VOTE_NOT_SUPPORTED";
          } else if (err.message.includes("UNSUPPORTED_CONSENSUS_READ_POLICY")) {
            code = "UNSUPPORTED_CONSENSUS_READ_POLICY";
          }
          issues.push({
            code,
            severity: "error",
            message: err.message,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config`
          });
        } else {
          throw err;
        }
      }

      if (!node.config.clusterNodeIds.includes(node.id)) {
        issues.push({
          code: "CONSENSUS_MEMBERSHIP_MISMATCH",
          severity: "error",
          message: `RaftNode "${node.id}" must appear in its own clusterNodeIds for cluster "${node.config.clusterId}"`,
          entityId: node.id,
          fieldPath: `nodes.${String(i)}.config.clusterNodeIds`
        });
      }

      for (let mIdx = 0; mIdx < node.config.clusterNodeIds.length; mIdx++) {
        const peerId = node.config.clusterNodeIds[mIdx]!;
        const peerNode = nodeMap.get(peerId);
        if (!peerNode) {
          issues.push({
            code: "MISSING_TARGET_NODE",
            severity: "error",
            message: `RaftNode "${node.id}" clusterNodeIds[${String(mIdx)}] references missing node "${peerId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.clusterNodeIds.${String(mIdx)}`
          });
        } else if (peerNode.kind !== "raft_node") {
          issues.push({
            code: "INVALID_CONSENSUS_MEMBER_KIND",
            severity: "error",
            message: `RaftNode "${node.id}" cluster member "${peerId}" must be raft_node, got "${peerNode.kind}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.clusterNodeIds.${String(mIdx)}`
          });
        } else if (peerNode.config.clusterId !== node.config.clusterId) {
          issues.push({
            code: "CONSENSUS_MEMBERSHIP_MISMATCH",
            severity: "error",
            message: `RaftNode "${peerId}" declares clusterId "${peerNode.config.clusterId}" instead of "${node.config.clusterId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.clusterNodeIds.${String(mIdx)}`
          });
        } else if (peerId !== node.id && !pairSet.has(undirectedPairKey(node.id, peerId))) {
          issues.push({
            code: "MISSING_LINK_FOR_ROUTE",
            severity: "error",
            message: `No bidirectional network link connects Raft peers "${node.id}" and "${peerId}"`,
            entityId: node.id,
            fieldPath: `nodes.${String(i)}.config.clusterNodeIds.${String(mIdx)}`
          });
        }
      }
    }
  }

  const raftNodesByCluster = new Map<string, RaftNode[]>();
  for (const node of def.nodes) {
    if (node.kind === "raft_node") {
      const list = raftNodesByCluster.get(node.config.clusterId) ?? [];
      list.push(node);
      raftNodesByCluster.set(node.config.clusterId, list);
    }
  }
  if (raftNodesByCluster.size > 0) {
    const budgetInputs: {
      readonly clusterId: string;
      readonly peerCount: number;
      readonly maxLogEntries: number;
      readonly maxPendingAppendEntriesPerPeer: number;
      readonly maxPendingPersistenceOpsPerNode: number;
    }[] = [];

    for (const [clusterId, members] of raftNodesByCluster.entries()) {
      const baseline = members[0]!;
      const baselineSorted = [...baseline.config.clusterNodeIds].sort();
      const memberIdsSorted = members.map((m) => m.id).sort();
      for (const m of members) {
        const sorted = [...m.config.clusterNodeIds].sort();
        if (
          sorted.length !== baselineSorted.length ||
          sorted.some((id, idx) => id !== baselineSorted[idx]) ||
          sorted.length !== memberIdsSorted.length ||
          sorted.some((id, idx) => id !== memberIdsSorted[idx])
        ) {
          issues.push({
            code: "CONSENSUS_MEMBERSHIP_MISMATCH",
            severity: "error",
            message: `Consensus cluster "${clusterId}" has asymmetric clusterNodeIds across members (${m.id})`,
            entityId: m.id,
            fieldPath: "nodes"
          });
          break;
        }
      }
      for (const m of members) {
        budgetInputs.push({
          clusterId,
          peerCount: Math.max(0, m.config.clusterNodeIds.length - 1),
          maxLogEntries: m.config.maxLogEntries ?? RAFT_RESOURCE_CEILINGS.defaultMaxLogEntries,
          maxPendingAppendEntriesPerPeer:
            m.config.maxPendingAppendEntriesPerPeer ?? RAFT_RESOURCE_CEILINGS.defaultMaxPendingAppendEntriesPerPeer,
          maxPendingPersistenceOpsPerNode:
            m.config.maxPendingPersistenceOpsPerNode ?? RAFT_RESOURCE_CEILINGS.defaultMaxPendingPersistenceOpsPerNode
        });
      }
    }

    const consensusBudget = assessAggregateConsensusBudget(budgetInputs);
    if (!consensusBudget.withinBudget) {
      issues.push({
        code: "RESOURCE_LIMIT_EXCEEDED",
        severity: "error",
        message: consensusBudget.violations.join("; "),
        fieldPath: "nodes"
      });
    }
  }

  const faultIds = new Set<string>();
  for (let i = 0; i < def.faults.length; i++) {
    const fault = def.faults[i]!;
    if (faultIds.has(fault.id)) {
      issues.push({
        code: "DUPLICATE_FAULT_ID",
        severity: "error",
        message: `Duplicate fault id "${fault.id}"`,
        entityId: fault.id,
        fieldPath: `faults.${String(i)}.id`
      });
    } else {
      faultIds.add(fault.id);
    }

    checkQuantizableMs(fault.atTimeMs, limits.maxVirtualTimeUs, `faults.${String(i)}.atTimeMs`, fault.id, issues);
    if (
      def.termination.maxVirtualTimeMs !== undefined &&
      fault.atTimeMs > def.termination.maxVirtualTimeMs
    ) {
      issues.push({
        code: "FAULT_AFTER_TERMINATION",
        severity: "warning",
        message: `Fault "${fault.id}" at ${String(fault.atTimeMs)} ms is scheduled after termination maxVirtualTimeMs (${String(def.termination.maxVirtualTimeMs)} ms)`,
        entityId: fault.id,
        fieldPath: `faults.${String(i)}.atTimeMs`
      });
    }

    const faultScope = classifyFaultTargetScope(fault.type);
    if (faultScope === "node") {
      const targetNode = nodeMap.get(fault.targetId);
      if (!targetNode) {
        issues.push({
          code: "UNKNOWN_FAULT_TARGET",
          severity: "error",
          message: `Node fault "${fault.id}" references missing node "${fault.targetId}"`,
          entityId: fault.id,
          fieldPath: `faults.${String(i)}.targetId`
        });
      } else if (targetNode.kind === "client") {
        issues.push({
          code: "INVALID_FAULT_TARGET_KIND",
          severity: "error",
          message: `Fault "${fault.type}" cannot target Client generator "${targetNode.id}"`,
          entityId: fault.id,
          fieldPath: `faults.${String(i)}.targetId`
        });
      } else if (DISK_FAULT_TYPES.has(fault.type) && !DISK_SUPPORTED_NODE_KINDS.has(targetNode.kind)) {
        issues.push({
          code: "INVALID_FAULT_TARGET_KIND",
          severity: "error",
          message: `Disk fault "${fault.type}" cannot target node "${targetNode.id}" of kind "${targetNode.kind}"`,
          entityId: fault.id,
          fieldPath: `faults.${String(i)}.targetId`
        });
      } else if (CLOCK_FAULT_TYPES.has(fault.type) && targetNode.kind === "load_balancer") {
        issues.push({
          code: "INVALID_FAULT_TARGET_KIND",
          severity: "error",
          message: `Clock fault "${fault.type}" cannot target stateless load_balancer "${targetNode.id}"`,
          entityId: fault.id,
          fieldPath: `faults.${String(i)}.targetId`
        });
      }

      if (fault.type === "CLOCK_SKEW") {
        try {
          validateClockSkewParams({ offsetMs: fault.offsetMs, driftPpm: fault.driftPpm });
        } catch (error) {
          issues.push({
            code: "INVALID_FAULT_PARAMS",
            severity: "error",
            message: error instanceof Error ? error.message : String(error),
            entityId: fault.id,
            fieldPath: `faults.${String(i)}`
          });
        }
        checkQuantizableMs(
          fault.durationMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.durationMs`,
          fault.id,
          issues
        );
      } else if (fault.type === "DISK_SLOW_IO") {
        checkQuantizableMs(
          fault.addedLatencyMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.addedLatencyMs`,
          fault.id,
          issues
        );
        checkQuantizableMs(
          fault.jitterMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.jitterMs`,
          fault.id,
          issues
        );
        checkQuantizableMs(
          fault.durationMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.durationMs`,
          fault.id,
          issues
        );
      } else if (fault.type === "DISK_FAILURE") {
        checkQuantizableMs(
          fault.durationMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.durationMs`,
          fault.id,
          issues
        );
      }
    } else if (faultScope === "link") {
      if (!linkMap.has(fault.targetId)) {
        issues.push({
          code: "UNKNOWN_FAULT_TARGET",
          severity: "error",
          message: `Link fault "${fault.id}" references missing link "${fault.targetId}"`,
          entityId: fault.id,
          fieldPath: `faults.${String(i)}.targetId`
        });
      }
      if (fault.type === "LINK_LATENCY_SPIKE") {
        checkQuantizableMs(
          fault.addedLatencyMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.addedLatencyMs`,
          fault.id,
          issues
        );
      }
      if (fault.type === "LINK_LATENCY_SPIKE" || fault.type === "LINK_PACKET_LOSS") {
        checkQuantizableMs(
          fault.durationMs,
          HARD_RESOURCE_CEILINGS.maxVirtualTimeUs,
          `faults.${String(i)}.durationMs`,
          fault.id,
          issues
        );
      }
    } else {
      issues.push({
        code: "UNSUPPORTED_FAULT_TYPE",
        severity: "error",
        message: `Unsupported fault type "${String(fault.type)}"`,
        entityId: fault.id,
        fieldPath: `faults.${String(i)}.type`
      });
    }
  }

  let prevCmdSeq = 0;
  let prevAfterSeq = 0;
  for (let i = 0; i < def.recordedCommands.length; i++) {
    const cmd = def.recordedCommands[i]!;
    if (cmd.commandSeq <= prevCmdSeq) {
      issues.push({
        code: "NON_MONOTONIC_COMMAND_SEQ",
        severity: "error",
        message: `recordedCommands[${String(i)}].commandSeq must be strictly increasing`,
        fieldPath: `recordedCommands.${String(i)}.commandSeq`
      });
    }
    if (cmd.afterSeq < prevAfterSeq) {
      issues.push({
        code: "NON_MONOTONIC_AFTER_SEQ",
        severity: "error",
        message: `recordedCommands[${String(i)}].afterSeq must be non-decreasing`,
        fieldPath: `recordedCommands.${String(i)}.afterSeq`
      });
    }
    prevCmdSeq = cmd.commandSeq;
    prevAfterSeq = cmd.afterSeq;

    const cmdScope = classifyFaultTargetScope(cmd.action.kind);
    if (cmdScope === null) {
      issues.push({
        code: "UNSUPPORTED_COMMAND_KIND",
        severity: "error",
        message: `Recorded command ${String(cmd.commandSeq)} has unsupported action kind "${cmd.action.kind}"`,
        fieldPath: `recordedCommands.${String(i)}.action.kind`
      });
      continue;
    }

    if (cmdScope === "node") {
      const targetNode = nodeMap.get(cmd.action.targetId);
      if (!targetNode) {
        issues.push({
          code: "UNKNOWN_COMMAND_TARGET",
          severity: "error",
          message: `Recorded command ${String(cmd.commandSeq)} references missing node "${cmd.action.targetId}"`,
          fieldPath: `recordedCommands.${String(i)}.action.targetId`
        });
      } else if (targetNode.kind === "client") {
        issues.push({
          code: "INVALID_COMMAND_TARGET_KIND",
          severity: "error",
          message: `Recorded command "${cmd.action.kind}" cannot target Client generator "${targetNode.id}"`,
          fieldPath: `recordedCommands.${String(i)}.action.targetId`
        });
      } else if (DISK_FAULT_TYPES.has(cmd.action.kind) && !DISK_SUPPORTED_NODE_KINDS.has(targetNode.kind)) {
        issues.push({
          code: "INVALID_COMMAND_TARGET_KIND",
          severity: "error",
          message: `Recorded command "${cmd.action.kind}" cannot target node "${targetNode.id}" of kind "${targetNode.kind}"`,
          fieldPath: `recordedCommands.${String(i)}.action.targetId`
        });
      } else if (CLOCK_FAULT_TYPES.has(cmd.action.kind) && targetNode.kind === "load_balancer") {
        issues.push({
          code: "INVALID_COMMAND_TARGET_KIND",
          severity: "error",
          message: `Recorded command "${cmd.action.kind}" cannot target stateless load_balancer "${targetNode.id}"`,
          fieldPath: `recordedCommands.${String(i)}.action.targetId`
        });
      }

      const params = cmd.action.params;
      if (cmd.action.kind === "CLOCK_SKEW") {
        if (typeof params.offsetMs !== "number" || !Number.isFinite(params.offsetMs)) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} CLOCK_SKEW requires finite offsetMs`,
            fieldPath: `recordedCommands.${String(i)}.action.params.offsetMs`
          });
        } else {
          try {
            validateClockSkewParams({
              offsetMs: params.offsetMs,
              ...(typeof params.driftPpm === "number" ? { driftPpm: params.driftPpm } : {})
            });
          } catch (error) {
            issues.push({
              code: "INVALID_COMMAND_PARAMS",
              severity: "error",
              message: error instanceof Error ? error.message : String(error),
              fieldPath: `recordedCommands.${String(i)}.action.params`
            });
          }
        }
        if (
          params.durationMs !== undefined &&
          (typeof params.durationMs !== "number" || !Number.isFinite(params.durationMs) || params.durationMs <= 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} durationMs must be finite > 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.durationMs`
          });
        }
      } else if (cmd.action.kind === "DISK_SLOW_IO") {
        if (
          typeof params.addedLatencyMs !== "number" ||
          !Number.isFinite(params.addedLatencyMs) ||
          params.addedLatencyMs < 0
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} DISK_SLOW_IO requires finite addedLatencyMs >= 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.addedLatencyMs`
          });
        }
        if (
          params.jitterMs !== undefined &&
          (typeof params.jitterMs !== "number" || !Number.isFinite(params.jitterMs) || params.jitterMs < 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} DISK_SLOW_IO jitterMs must be finite >= 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.jitterMs`
          });
        }
        if (params.ioScope !== undefined && params.ioScope !== "WRITES_ONLY" && params.ioScope !== "ALL_IO") {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} DISK_SLOW_IO has invalid ioScope "${String(params.ioScope)}"`,
            fieldPath: `recordedCommands.${String(i)}.action.params.ioScope`
          });
        }
        if (
          params.durationMs !== undefined &&
          (typeof params.durationMs !== "number" || !Number.isFinite(params.durationMs) || params.durationMs <= 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} durationMs must be finite > 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.durationMs`
          });
        }
      } else if (cmd.action.kind === "DISK_FAILURE") {
        if (params.mode !== undefined && params.mode !== "FAIL_WRITES" && params.mode !== "FAIL_ALL_IO") {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} DISK_FAILURE has invalid mode "${String(params.mode)}"`,
            fieldPath: `recordedCommands.${String(i)}.action.params.mode`
          });
        }
        if (
          params.durationMs !== undefined &&
          (typeof params.durationMs !== "number" || !Number.isFinite(params.durationMs) || params.durationMs <= 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} durationMs must be finite > 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.durationMs`
          });
        }
      }
    } else {
      if (!linkMap.has(cmd.action.targetId)) {
        issues.push({
          code: "UNKNOWN_COMMAND_TARGET",
          severity: "error",
          message: `Recorded command ${String(cmd.commandSeq)} references missing link "${cmd.action.targetId}"`,
          fieldPath: `recordedCommands.${String(i)}.action.targetId`
        });
      }
      const params = cmd.action.params;
      if (
        params.direction !== undefined &&
        params.direction !== "BOTH" &&
        params.direction !== "FORWARD" &&
        params.direction !== "REVERSE"
      ) {
        issues.push({
          code: "INVALID_COMMAND_PARAMS",
          severity: "error",
          message: `Recorded command ${String(cmd.commandSeq)} has invalid direction "${String(params.direction)}"`,
          fieldPath: `recordedCommands.${String(i)}.action.params.direction`
        });
      }
      if (cmd.action.kind === "LINK_LATENCY_SPIKE") {
        if (
          typeof params.addedLatencyMs !== "number" ||
          !Number.isFinite(params.addedLatencyMs) ||
          params.addedLatencyMs < 0
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} LINK_LATENCY_SPIKE requires finite addedLatencyMs >= 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.addedLatencyMs`
          });
        }
        if (
          params.durationMs !== undefined &&
          (typeof params.durationMs !== "number" || !Number.isFinite(params.durationMs) || params.durationMs <= 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} durationMs must be finite > 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.durationMs`
          });
        }
      }
      if (cmd.action.kind === "LINK_PACKET_LOSS") {
        if (
          typeof params.packetLossRate !== "number" ||
          !Number.isFinite(params.packetLossRate) ||
          params.packetLossRate < 0 ||
          params.packetLossRate > 1
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} LINK_PACKET_LOSS requires packetLossRate in [0, 1]`,
            fieldPath: `recordedCommands.${String(i)}.action.params.packetLossRate`
          });
        }
        if (
          params.durationMs !== undefined &&
          (typeof params.durationMs !== "number" || !Number.isFinite(params.durationMs) || params.durationMs <= 0)
        ) {
          issues.push({
            code: "INVALID_COMMAND_PARAMS",
            severity: "error",
            message: `Recorded command ${String(cmd.commandSeq)} durationMs must be finite > 0`,
            fieldPath: `recordedCommands.${String(i)}.action.params.durationMs`
          });
        }
      }
    }
  }

  const hasErrors = issues.some((issue) => issue.severity === "error");
  return {
    valid: !hasErrors,
    issues,
    ...(!hasErrors ? { experiment: def } : {})
  };
}

/**
 * Parses, sanitizes, and validates a declarative JSON experiment payload.
 */
export function parseAndValidateExperimentJson(rawJson: string): ValidationResult {
  try {
    const parsed = safeParseExperimentJson(rawJson);
    return validateExperiment(parsed);
  } catch (error) {
    if (error instanceof ParadoxError) {
      return {
        valid: false,
        issues: [
          {
            code: error.code,
            severity: "error",
            message: error.message
          }
        ]
      };
    }
    throw error;
  }
}

/**
 * Validates and serializes a portable declarative ExperimentDefinitionV1 (excluding traces).
 */
export function serializeExperiment(def: ExperimentDefinitionV1): string {
  const result = validateExperiment(def);
  if (!result.valid || !result.experiment) {
    const first = result.issues[0]?.message ?? "Invalid experiment definition";
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", `Cannot serialize invalid experiment: ${first}`, {
      issues: result.issues
    });
  }
  return `${JSON.stringify(result.experiment, null, 2)}\n`;
}
