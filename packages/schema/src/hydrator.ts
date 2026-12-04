import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  DatabaseComponent,
  LinkDirectory,
  LoadBalancerComponent,
  type LinkTelemetrySnapshot,
  type NodeTelemetrySnapshot
} from "@paradox/components";
import {
  DEFAULT_RESOURCE_LIMITS,
  PARADOX_CORE_VERSION,
  ParadoxError,
  SimulationEngine,
  asSimTimeUs,
  msToUs,
  type ResourceLimits,
  type TerminationCondition
} from "@paradox/core";
import { FaultSchedulerComponent } from "@paradox/faults";
import { MetricsCollector } from "@paradox/metrics";
import {
  ReplicatedPrimaryComponent,
  ReplicatedReplicaComponent,
  ReplicationConsistencyMonitor,
  type PrimaryRecoveryPolicy,
  type WriteTimeoutBehavior
} from "@paradox/protocols";
import { TraceStore, type TraceOverflowPolicy } from "@paradox/trace";
import {
  EXPERIMENT_SCHEMA_VERSION_1_1,
  type ExperimentDefinitionV1,
  type ExperimentNode
} from "./experiment-schema.js";
import { hasReplicationFeatures, validateExperiment } from "./validator.js";

export interface HydrateOptions {
  readonly engineVersion?: string;
  readonly traceOverflowPolicy?: TraceOverflowPolicy;
  readonly metricsWindowMs?: number;
}

export type HydratedNodeComponent =
  | ClientWorkloadComponent
  | LoadBalancerComponent
  | ApplicationServerComponent
  | DatabaseComponent
  | ReplicatedPrimaryComponent
  | ReplicatedReplicaComponent;

export interface CreateNodeComponentContext {
  readonly linkDirectory: LinkDirectory;
  readonly metrics: MetricsCollector;
  readonly replicationMonitor?: ReplicationConsistencyMonitor | undefined;
}

export interface HydratedSimulation {
  readonly experiment: ExperimentDefinitionV1;
  readonly engine: SimulationEngine;
  readonly trace: TraceStore;
  readonly metrics: MetricsCollector;
  readonly replicationMonitor?: ReplicationConsistencyMonitor | undefined;
  readonly links: Map<string, BidirectionalNetworkLinkComponent>;
  readonly nodes: Map<string, HydratedNodeComponent>;
  readonly linkDirectory: LinkDirectory;
  readonly getNodeTelemetry: () => readonly NodeTelemetrySnapshot[];
  readonly getLinkTelemetry: () => readonly LinkTelemetrySnapshot[];
}

function buildEngineLimits(def: ExperimentDefinitionV1): Partial<ResourceLimits> {
  const out: { -readonly [K in keyof ResourceLimits]?: ResourceLimits[K] } = {};
  if (def.limits?.maxNodes !== undefined) out.maxNodes = def.limits.maxNodes;
  if (def.limits?.maxLinks !== undefined) out.maxLinks = def.limits.maxLinks;
  if (def.limits?.maxVirtualTimeMs !== undefined) {
    out.maxVirtualTimeUs = msToUs(def.limits.maxVirtualTimeMs);
  }
  if (def.limits?.maxPendingEvents !== undefined) out.maxPendingEvents = def.limits.maxPendingEvents;
  if (def.limits?.maxSimulationEvents !== undefined) {
    out.maxSimulationEvents = def.limits.maxSimulationEvents;
  }
  if (def.limits?.maxSameTimestampEvents !== undefined) {
    out.maxSameTimestampEvents = def.limits.maxSameTimestampEvents;
  }
  if (def.limits?.maxQueueDepthPerComponent !== undefined) {
    out.maxQueueDepthPerComponent = def.limits.maxQueueDepthPerComponent;
  }
  if (def.limits?.maxTraceEvents !== undefined) out.maxTraceEvents = def.limits.maxTraceEvents;
  if (def.limits?.maxTrackedRequestLatencies !== undefined) {
    out.maxTrackedRequestLatencies = def.limits.maxTrackedRequestLatencies;
  }
  return out;
}

function buildTermination(def: ExperimentDefinitionV1): TerminationCondition {
  return {
    ...(def.termination.maxVirtualTimeMs !== undefined
      ? { maxVirtualTimeUs: msToUs(def.termination.maxVirtualTimeMs) }
      : {}),
    ...(def.termination.maxEventsProcessed !== undefined
      ? { maxEventsProcessed: def.termination.maxEventsProcessed }
      : {}),
    ...(def.termination.maxGeneratedRequests !== undefined
      ? { maxGeneratedRequests: def.termination.maxGeneratedRequests }
      : {}),
    ...(def.termination.stopWhenIdle !== undefined
      ? { stopWhenIdle: def.termination.stopWhenIdle }
      : {})
  };
}

/**
 * Constructs a validated runtime SimulationComponent for any declarative ExperimentNode kind.
 */
export function createNodeComponent(
  nodeDef: ExperimentNode,
  context: CreateNodeComponentContext
): HydratedNodeComponent {
  switch (nodeDef.kind) {
    case "client":
      return new ClientWorkloadComponent({
        id: nodeDef.id,
        targetId: nodeDef.config.targetId,
        arrivalPattern: nodeDef.config.arrivalPattern,
        rateRps: nodeDef.config.rateRps,
        burstConfig: nodeDef.config.burstConfig,
        maxRequests: nodeDef.config.maxRequests,
        requestTimeoutMs: nodeDef.config.requestTimeoutMs,
        readRatio: nodeDef.config.readRatio,
        keySpaceSize: nodeDef.config.keySpaceSize,
        sessionCount: nodeDef.config.sessionCount,
        operationConsistency: nodeDef.config.operationConsistency,
        links: context.linkDirectory,
        metricsSink: context.metrics,
        ...(context.replicationMonitor ? { replicationSink: context.replicationMonitor } : {})
      });
    case "load_balancer":
      return new LoadBalancerComponent({
        id: nodeDef.id,
        targets: nodeDef.config.targets,
        routingPolicy: nodeDef.config.routingPolicy,
        healthCheck: nodeDef.config.healthCheck,
        noHealthyBackendPolicy: nodeDef.config.noHealthyBackendPolicy,
        links: context.linkDirectory,
        metricsSink: context.metrics
      });
    case "app_server":
      return new ApplicationServerComponent({
        id: nodeDef.id,
        serviceTimeMs: nodeDef.config.serviceTimeMs,
        serviceJitterMs: nodeDef.config.serviceJitterMs,
        maxConcurrency: nodeDef.config.maxConcurrency,
        maxQueueDepth: nodeDef.config.maxQueueDepth,
        downstreamTargetId: nodeDef.config.downstreamTargetId,
        downstreamTimeoutMs: nodeDef.config.downstreamTimeoutMs,
        downstreamWriteTargetId: nodeDef.config.downstreamWriteTargetId,
        downstreamReadTargets: nodeDef.config.downstreamReadTargets,
        readRoutingPolicy: nodeDef.config.readRoutingPolicy,
        links: context.linkDirectory,
        metricsSink: context.metrics
      });
    case "database":
      return new DatabaseComponent({
        id: nodeDef.id,
        readLatencyMs: nodeDef.config.readLatencyMs,
        writeLatencyMs: nodeDef.config.writeLatencyMs,
        latencyJitterMs: nodeDef.config.latencyJitterMs,
        maxConnections: nodeDef.config.maxConnections,
        maxQueueDepth: nodeDef.config.maxQueueDepth,
        links: context.linkDirectory,
        metricsSink: context.metrics
      });
    case "replicated_primary":
      return new ReplicatedPrimaryComponent({
        id: nodeDef.id,
        replicaIds: nodeDef.config.replicaIds,
        replicationMode: nodeDef.config.replicationMode,
        writeAckPolicy: nodeDef.config.writeAckPolicy,
        requiredSyncReplicas: nodeDef.config.requiredSyncReplicas,
        standbyAckStage: nodeDef.config.standbyAckStage,
        writeAckTimeoutMs: nodeDef.config.writeAckTimeoutMs,
        writeTimeoutBehavior: nodeDef.config.writeTimeoutBehavior as WriteTimeoutBehavior,
        crashDurabilityMode: nodeDef.config.crashDurabilityMode,
        recoveryPolicy: nodeDef.config.recoveryPolicy as PrimaryRecoveryPolicy,
        readLatencyMs: nodeDef.config.readLatencyMs,
        writeLatencyMs: nodeDef.config.writeLatencyMs,
        latencyJitterMs: nodeDef.config.latencyJitterMs,
        maxConnections: nodeDef.config.maxConnections,
        maxQueueDepth: nodeDef.config.maxQueueDepth,
        replicationDelayMs: nodeDef.config.replicationDelayMs,
        replicationBatchSize: nodeDef.config.replicationBatchSize,
        catchupIntervalMs: nodeDef.config.catchupIntervalMs,
        maxLogEntries: nodeDef.config.maxLogEntries,
        walFlushIntervalMs: nodeDef.config.walFlushIntervalMs,
        links: context.linkDirectory,
        metricsSink: context.metrics,
        monitor: context.replicationMonitor
      });
    case "replicated_replica":
      return new ReplicatedReplicaComponent({
        id: nodeDef.id,
        primaryId: nodeDef.config.primaryId,
        applyLatencyMs: nodeDef.config.applyLatencyMs,
        applyJitterMs: nodeDef.config.applyJitterMs,
        readLatencyMs: nodeDef.config.readLatencyMs,
        maxConnections: nodeDef.config.maxConnections,
        maxQueueDepth: nodeDef.config.maxQueueDepth,
        maxOutOfOrderBuffer: nodeDef.config.maxOutOfOrderBuffer,
        crashPersistence: nodeDef.config.crashPersistence,
        defaultReadConsistency: nodeDef.config.defaultReadConsistency,
        consistencyViolationBehavior: nodeDef.config.consistencyViolationBehavior,
        waitForLsnTimeoutMs: nodeDef.config.waitForLsnTimeoutMs,
        links: context.linkDirectory,
        metricsSink: context.metrics,
        monitor: context.replicationMonitor
      });
  }
}

/**
 * Validates and deterministically compiles an ExperimentDefinitionV1 into a runnable SimulationEngine bundle.
 */
export function hydrateExperiment(
  rawDefinition: ExperimentDefinitionV1,
  options: HydrateOptions = {}
): HydratedSimulation {
  const validation = validateExperiment(rawDefinition);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError(
      "INVALID_EXPERIMENT_SCHEMA",
      first?.message ?? "Experiment failed validation",
      { issues: validation.issues }
    );
  }

  const def = validation.experiment;
  const maxTraceEvents = def.limits?.maxTraceEvents ?? DEFAULT_RESOURCE_LIMITS.maxTraceEvents;
  const maxTrackedRequestLatencies =
    def.limits?.maxTrackedRequestLatencies ?? DEFAULT_RESOURCE_LIMITS.maxTrackedRequestLatencies;

  const trace = new TraceStore({
    maxTraceEvents,
    overflowPolicy: options.traceOverflowPolicy ?? "RING_BUFFER"
  });
  const metrics = new MetricsCollector({
    ...(options.metricsWindowMs !== undefined ? { windowUs: msToUs(options.metricsWindowMs) } : {}),
    maxTrackedRequestLatencies
  });

  const engine = new SimulationEngine({
    engineVersion: options.engineVersion ?? PARADOX_CORE_VERSION,
    experimentSchemaVersion: def.schemaVersion,
    masterSeed: def.seed,
    limits: buildEngineLimits(def),
    termination: buildTermination(def),
    recordedCommands: def.recordedCommands.map((cmd) => ({
      commandSeq: cmd.commandSeq,
      atTimeUs: asSimTimeUs(cmd.atTimeUs),
      afterSeq: cmd.afterSeq,
      action: cmd.action
    })),
    traceRecorder: trace,
    metricsHook: metrics
  });

  const replicationMonitor =
    def.schemaVersion === EXPERIMENT_SCHEMA_VERSION_1_1 || hasReplicationFeatures(def)
      ? new ReplicationConsistencyMonitor()
      : undefined;
  if (replicationMonitor) {
    engine.registerComponent(replicationMonitor);
  }

  const linkDirectory = new LinkDirectory();
  const links = new Map<string, BidirectionalNetworkLinkComponent>();
  const nodes = new Map<string, HydratedNodeComponent>();

  for (const linkDef of def.links) {
    linkDirectory.register(linkDef.id, linkDef.sourceId, linkDef.targetId);
    const link = new BidirectionalNetworkLinkComponent({
      id: linkDef.id,
      sourceId: linkDef.sourceId,
      targetId: linkDef.targetId,
      forward: linkDef.forward,
      reverse: linkDef.reverse
    });
    links.set(link.id, link);
    engine.registerComponent(link);
  }

  for (const nodeDef of def.nodes) {
    const comp = createNodeComponent(nodeDef, {
      linkDirectory,
      metrics,
      replicationMonitor
    });
    nodes.set(comp.id, comp);
    engine.registerComponent(comp);
  }

  const scheduler = new FaultSchedulerComponent(def.faults);
  engine.registerComponent(scheduler);

  return {
    experiment: def,
    engine,
    trace,
    metrics,
    ...(replicationMonitor ? { replicationMonitor } : {}),
    links,
    nodes,
    linkDirectory,
    getNodeTelemetry: () => [...nodes.values()].map((n) => n.getTelemetry()),
    getLinkTelemetry: () => [...links.values()].map((l) => l.getLinkTelemetry())
  };
}
