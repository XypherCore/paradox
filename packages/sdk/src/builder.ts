import { deepCloneJson } from "@paradox/core";
import {
  CONSENSUS_ENGINE_COMPATIBILITY,
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSION_1_2,
  EXPERIMENT_SCHEMA_VERSION_1_3,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  SUPPORTED_ENGINE_COMPATIBILITY,
  hasConsensusFeatures,
  hasReplicationFeatures,
  hasResilienceFeatures,
  type ExperimentDefinitionV1
} from "@paradox/schema";
import { ParadoxSdkError } from "./errors.js";
import type {
  SdkClientNode,
  SdkExperimentBuilderOptions,
  SdkExperimentDefinitionV1,
  SdkExperimentLink,
  SdkExperimentNode,
  SdkExperimentSchemaVersion,
  SdkRaftNode,
  SdkRaftReadConsistencyPolicy,
  SdkResourceLimitsOverride,
  SdkScheduledFault,
  SdkTerminationCondition
} from "./types.js";
import { validateExperimentSpec } from "./validation.js";

function sanitizeIdSlug(raw: string): string {
  const slug = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return slug.length > 0 ? slug.slice(0, 64) : "experiment";
}

function defaultCompatForSchema(schemaVersion: SdkExperimentSchemaVersion): string {
  switch (schemaVersion) {
    case "1.3.0":
      return CONSENSUS_ENGINE_COMPATIBILITY;
    case "1.2.0":
      return RESILIENCE_ENGINE_COMPATIBILITY;
    case "1.1.0":
      return REPLICATION_ENGINE_COMPATIBILITY;
    case "1.0.0":
      return SUPPORTED_ENGINE_COMPATIBILITY;
  }
}

export interface AddRaftClusterBuilderConfig {
  readonly clusterId: string;
  readonly nodeIds: readonly string[];
  readonly linkLatencyMs?: number | undefined;
  readonly heartbeatIntervalMs?: number | undefined;
  readonly electionTimeoutRangeMs?: readonly [number, number] | undefined;
  readonly diskFlushLatencyMs?: number | undefined;
  readonly readConsistency?: SdkRaftReadConsistencyPolicy | undefined;
  readonly clientWorkload?: {
    readonly clientId: string;
    readonly rateRps: number;
    readonly readRatio?: number | undefined;
    readonly requestTimeoutMs?: number | undefined;
    readonly maxRequests?: number | undefined;
  } | undefined;
}

/**
 * Fluent builder for validated, cloned ExperimentDefinitionV1 definitions.
 * All incoming structures are deep-cloned on ingress so post-call mutations cannot corrupt builder state.
 */
export interface ExperimentBuilder {
  withSchemaVersion(version: SdkExperimentSchemaVersion): ExperimentBuilder;
  withEngineCompatibility(range: string): ExperimentBuilder;
  withTermination(condition: SdkTerminationCondition): ExperimentBuilder;
  withResourceLimits(limits: SdkResourceLimitsOverride): ExperimentBuilder;
  addNode(node: SdkExperimentNode): ExperimentBuilder;
  addLink(link: SdkExperimentLink): ExperimentBuilder;
  addRaftCluster(config: AddRaftClusterBuilderConfig): ExperimentBuilder;
  scheduleFault(fault: SdkScheduledFault): ExperimentBuilder;
  build(): SdkExperimentDefinitionV1;
}

class FluentExperimentBuilder implements ExperimentBuilder {
  private readonly id: string;
  private readonly name: string;
  private readonly seed: string | number;
  private readonly description: string | undefined;
  private readonly author: string | undefined;
  private readonly tags: readonly string[] | undefined;

  private explicitSchemaVersion: SdkExperimentSchemaVersion | undefined;
  private explicitEngineCompatibility: string | undefined;
  private termination: SdkTerminationCondition = { maxVirtualTimeMs: 5_000, stopWhenIdle: true };
  private limits: SdkResourceLimitsOverride | undefined;
  private readonly nodes: SdkExperimentNode[] = [];
  private readonly links: SdkExperimentLink[] = [];
  private readonly faults: SdkScheduledFault[] = [];

  public constructor(options: SdkExperimentBuilderOptions) {
    if (!options || typeof options !== "object" || typeof options.name !== "string" || options.name.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "ExperimentBuilder requires a non-empty name");
    }
    if (
      (typeof options.seed !== "string" || options.seed.length === 0) &&
      !Number.isSafeInteger(options.seed)
    ) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "ExperimentBuilder seed must be a non-empty string or safe integer");
    }
    this.name = options.name.trim();
    this.id = options.id?.trim() || `exp-${sanitizeIdSlug(this.name)}`;
    this.seed = options.seed;
    this.explicitSchemaVersion = options.schemaVersion;
    this.description = options.description;
    this.author = options.author;
    this.tags = options.tags ? deepCloneJson(options.tags) : undefined;
  }

  public withSchemaVersion(version: SdkExperimentSchemaVersion): ExperimentBuilder {
    this.explicitSchemaVersion = version;
    return this;
  }

  public withEngineCompatibility(range: string): ExperimentBuilder {
    if (typeof range !== "string" || range.trim().length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "engineCompatibility range must be a non-empty string");
    }
    this.explicitEngineCompatibility = range.trim();
    return this;
  }

  public withTermination(condition: SdkTerminationCondition): ExperimentBuilder {
    if (!condition || typeof condition !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "termination condition must be an object");
    }
    this.termination = deepCloneJson(condition);
    return this;
  }

  public withResourceLimits(limits: SdkResourceLimitsOverride): ExperimentBuilder {
    if (!limits || typeof limits !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "limits must be an object");
    }
    this.limits = deepCloneJson(limits);
    return this;
  }

  public addNode(node: SdkExperimentNode): ExperimentBuilder {
    if (!node || typeof node !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "node must be an object");
    }
    this.nodes.push(deepCloneJson(node));
    return this;
  }

  public addLink(link: SdkExperimentLink): ExperimentBuilder {
    if (!link || typeof link !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "link must be an object");
    }
    this.links.push(deepCloneJson(link));
    return this;
  }

  public addRaftCluster(config: AddRaftClusterBuilderConfig): ExperimentBuilder {
    const rawIds: unknown = config?.nodeIds;
    if (!config || typeof config !== "object" || !Array.isArray(rawIds) || rawIds.length === 0) {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "addRaftCluster requires a non-empty nodeIds array");
    }
    const cleanIds: readonly string[] = config.nodeIds.map((id) => String(id));
    const latency = config.linkLatencyMs ?? 10;
    const heartbeatMs = config.heartbeatIntervalMs ?? 50;
    const [timeoutMin, timeoutMax] = config.electionTimeoutRangeMs ?? [150, 300];
    const flushMs = config.diskFlushLatencyMs ?? 1;
    const readConsistency = config.readConsistency ?? "READ_AS_LOG_ENTRY";

    const clusterSize = cleanIds.length;
    cleanIds.forEach((nodeId, idx) => {
      const node: SdkRaftNode = {
        id: nodeId,
        kind: "raft_node",
        label: `Raft ${nodeId}`,
        position: { x: 240 + (idx % 3) * 180, y: 120 + Math.floor(idx / 3) * 140 },
        config: {
          clusterId: config.clusterId,
          clusterNodeIds: cleanIds,
          storageMode: "DURABLE_ATOMIC_FSYNC",
          readConsistency,
          heartbeatIntervalMs: heartbeatMs,
          electionTimeoutMinMs: timeoutMin,
          electionTimeoutMaxMs: timeoutMax,
          diskFlushLatencyMs: flushMs
        }
      };
      this.nodes.push(node);
    });

    for (let i = 0; i < clusterSize; i++) {
      for (let j = i + 1; j < clusterSize; j++) {
        const a = cleanIds[i]!;
        const b = cleanIds[j]!;
        this.links.push({
          id: `link-${a}-${b}`,
          sourceId: a,
          targetId: b,
          forward: {
            baseLatencyMs: latency,
            jitterMs: 0,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          },
          reverse: {
            baseLatencyMs: latency,
            jitterMs: 0,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          }
        });
      }
    }

    if (config.clientWorkload) {
      const client = config.clientWorkload;
      const clientNode: SdkClientNode = {
        id: client.clientId,
        kind: "client",
        label: `Client ${client.clientId}`,
        position: { x: 40, y: 180 },
        config: {
          targetId: cleanIds[0]!,
          consensusPeerIds: cleanIds,
          raftReadConsistency: readConsistency,
          arrivalPattern: client.maxRequests !== undefined ? "finite_batch" : "constant",
          rateRps: client.rateRps,
          ...(client.maxRequests !== undefined ? { maxRequests: client.maxRequests } : {}),
          requestTimeoutMs: client.requestTimeoutMs ?? 500,
          readRatio: client.readRatio ?? 0.3
        }
      };
      this.nodes.push(clientNode);
      for (const nodeId of cleanIds) {
        this.links.push({
          id: `link-${client.clientId}-${nodeId}`,
          sourceId: client.clientId,
          targetId: nodeId,
          forward: {
            baseLatencyMs: latency,
            jitterMs: 0,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          },
          reverse: {
            baseLatencyMs: latency,
            jitterMs: 0,
            packetLossRate: 0,
            connectivity: "CONNECTED",
            preserveFifoOrder: true
          }
        });
      }
    }

    return this;
  }

  public scheduleFault(fault: SdkScheduledFault): ExperimentBuilder {
    if (!fault || typeof fault !== "object") {
      throw new ParadoxSdkError("INVALID_ARGUMENT", "fault must be an object");
    }
    this.faults.push(deepCloneJson(fault));
    return this;
  }

  public build(): SdkExperimentDefinitionV1 {
    const baseProbe = {
      nodes: this.nodes,
      links: this.links,
      faults: this.faults,
      recordedCommands: []
    } as unknown as ExperimentDefinitionV1;

    const inferredSchema: SdkExperimentSchemaVersion =
      this.explicitSchemaVersion ??
      (hasConsensusFeatures(baseProbe)
        ? EXPERIMENT_SCHEMA_VERSION_1_3
        : hasResilienceFeatures(baseProbe)
          ? EXPERIMENT_SCHEMA_VERSION_1_2
          : hasReplicationFeatures(baseProbe)
            ? EXPERIMENT_SCHEMA_VERSION_1_1
            : EXPERIMENT_SCHEMA_VERSION);

    const candidate: SdkExperimentDefinitionV1 = {
      schemaVersion: inferredSchema,
      engineCompatibility: this.explicitEngineCompatibility ?? defaultCompatForSchema(inferredSchema),
      metadata: {
        id: this.id,
        name: this.name,
        ...(this.description !== undefined ? { description: this.description } : {}),
        ...(this.author !== undefined ? { author: this.author } : {}),
        ...(this.tags !== undefined ? { tags: deepCloneJson(this.tags) } : {})
      },
      seed: this.seed,
      ...(this.limits !== undefined ? { limits: deepCloneJson(this.limits) } : {}),
      termination: deepCloneJson(this.termination),
      nodes: deepCloneJson(this.nodes),
      links: deepCloneJson(this.links),
      faults: deepCloneJson(this.faults),
      recordedCommands: []
    };

    const report = validateExperimentSpec(candidate);
    if (!report.valid || !report.normalizedExperiment) {
      const firstErr = report.issues.find((i) => i.severity === "error");
      throw new ParadoxSdkError(
        firstErr?.code === "INCOMPATIBLE_SCHEMA" ||
          firstErr?.code === "UNSUPPORTED_SCHEMA_VERSION" ||
          firstErr?.fieldPath === "engineCompatibility"
          ? "INCOMPATIBLE_SCHEMA"
          : "INVALID_EXPERIMENT",
        firstErr?.message ?? "Experiment failed schema validation",
        {
          ...(firstErr?.fieldPath !== undefined ? { path: firstErr.fieldPath } : {}),
          ...(firstErr?.code !== undefined ? { causeCode: firstErr.code } : {}),
          details: { issues: report.issues }
        }
      );
    }

    return deepCloneJson(report.normalizedExperiment);
  }
}

export function createExperimentBuilder(options: SdkExperimentBuilderOptions): ExperimentBuilder {
  return new FluentExperimentBuilder(options);
}
