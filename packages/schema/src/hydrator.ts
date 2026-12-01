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
import { TraceStore, type TraceOverflowPolicy } from "@paradox/trace";
import type { ExperimentDefinitionV1 } from "./experiment-schema.js";
import { validateExperiment } from "./validator.js";

export interface HydrateOptions {
  readonly engineVersion?: string;
  readonly traceOverflowPolicy?: TraceOverflowPolicy;
  readonly metricsWindowMs?: number;
}

export type HydratedNodeComponent =
  | ClientWorkloadComponent
  | LoadBalancerComponent
  | ApplicationServerComponent
  | DatabaseComponent;

export interface HydratedSimulation {
  readonly experiment: ExperimentDefinitionV1;
  readonly engine: SimulationEngine;
  readonly trace: TraceStore;
  readonly metrics: MetricsCollector;
  readonly links: ReadonlyMap<string, BidirectionalNetworkLinkComponent>;
  readonly nodes: ReadonlyMap<string, HydratedNodeComponent>;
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
    let comp: HydratedNodeComponent;
    switch (nodeDef.kind) {
      case "client":
        comp = new ClientWorkloadComponent({
          id: nodeDef.id,
          targetId: nodeDef.config.targetId,
          arrivalPattern: nodeDef.config.arrivalPattern,
          rateRps: nodeDef.config.rateRps,
          burstConfig: nodeDef.config.burstConfig,
          maxRequests: nodeDef.config.maxRequests,
          requestTimeoutMs: nodeDef.config.requestTimeoutMs,
          readRatio: nodeDef.config.readRatio,
          links: linkDirectory,
          metricsSink: metrics
        });
        break;
      case "load_balancer":
        comp = new LoadBalancerComponent({
          id: nodeDef.id,
          targets: nodeDef.config.targets,
          routingPolicy: nodeDef.config.routingPolicy,
          healthCheck: nodeDef.config.healthCheck,
          noHealthyBackendPolicy: nodeDef.config.noHealthyBackendPolicy,
          links: linkDirectory,
          metricsSink: metrics
        });
        break;
      case "app_server":
        comp = new ApplicationServerComponent({
          id: nodeDef.id,
          serviceTimeMs: nodeDef.config.serviceTimeMs,
          serviceJitterMs: nodeDef.config.serviceJitterMs,
          maxConcurrency: nodeDef.config.maxConcurrency,
          maxQueueDepth: nodeDef.config.maxQueueDepth,
          downstreamTargetId: nodeDef.config.downstreamTargetId,
          downstreamTimeoutMs: nodeDef.config.downstreamTimeoutMs,
          links: linkDirectory,
          metricsSink: metrics
        });
        break;
      case "database":
        comp = new DatabaseComponent({
          id: nodeDef.id,
          readLatencyMs: nodeDef.config.readLatencyMs,
          writeLatencyMs: nodeDef.config.writeLatencyMs,
          latencyJitterMs: nodeDef.config.latencyJitterMs,
          maxConnections: nodeDef.config.maxConnections,
          maxQueueDepth: nodeDef.config.maxQueueDepth,
          links: linkDirectory,
          metricsSink: metrics
        });
        break;
    }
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
    links,
    nodes,
    linkDirectory,
    getNodeTelemetry: () => [...nodes.values()].map((n) => n.getTelemetry()),
    getLinkTelemetry: () => [...links.values()].map((l) => l.getLinkTelemetry())
  };
}
