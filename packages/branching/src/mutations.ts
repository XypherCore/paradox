import {
  ApplicationServerComponent,
  BidirectionalNetworkLinkComponent,
  ClientWorkloadComponent,
  DatabaseComponent,
  LoadBalancerComponent
} from "@paradox/components";
import { ParadoxError, deepCloneJson, msToUs, type SimTimeUs } from "@paradox/core";
import {
  FAULT_SCHEDULER_ID,
  FaultSchedulerComponent,
  type FaultDirection,
  type ScheduledFault
} from "@paradox/faults";
import {
  validateExperiment,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode,
  type ExperimentScheduledFault,
  type HydratedNodeComponent,
  type HydratedSimulation
} from "@paradox/schema";
import { BRANCHING_LIMITS, type BranchMutation, type BranchMutationRecord } from "./types.js";

function toScheduledFault(fault: ExperimentScheduledFault): ScheduledFault {
  switch (fault.type) {
    case "NODE_CRASH":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "NODE_CRASH", targetId: fault.targetId };
    case "NODE_RECOVER":
      return { id: fault.id, atTimeMs: fault.atTimeMs, type: "NODE_RECOVER", targetId: fault.targetId };
    case "LINK_DISCONNECT":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_DISCONNECT",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {})
      };
    case "LINK_RECONNECT":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_RECONNECT",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {})
      };
    case "LINK_LATENCY_SPIKE":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_LATENCY_SPIKE",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {}),
        addedLatencyMs: fault.addedLatencyMs,
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
    case "LINK_PACKET_LOSS":
      return {
        id: fault.id,
        atTimeMs: fault.atTimeMs,
        type: "LINK_PACKET_LOSS",
        targetId: fault.targetId,
        ...(fault.direction !== undefined ? { direction: fault.direction } : {}),
        packetLossRate: fault.packetLossRate,
        ...(fault.durationMs !== undefined ? { durationMs: fault.durationMs } : {})
      };
  }
}

function summarizeMutation(mutation: BranchMutation): string {
  switch (mutation.kind) {
    case "UPDATE_NODE_CAPACITY": {
      const parts: string[] = [];
      if (mutation.maxConcurrency !== undefined) parts.push(`concurrency=${String(mutation.maxConcurrency)}`);
      if (mutation.maxConnections !== undefined) parts.push(`connections=${String(mutation.maxConnections)}`);
      if (mutation.maxQueueDepth !== undefined) parts.push(`queue=${String(mutation.maxQueueDepth)}`);
      return `${mutation.targetId}: ${parts.join(", ") || "capacity updated"}`;
    }
    case "UPDATE_NODE_PROCESSING":
      return `${mutation.targetId}: updated processing/latency parameters`;
    case "UPDATE_LB_CONFIG":
      return `${mutation.targetId}: updated targets/health checks`;
    case "UPDATE_WORKLOAD_CONFIG":
      return `${mutation.targetId}: updated workload traffic/timeouts`;
    case "UPDATE_LINK_PARAMS":
      return `${mutation.targetId} (${mutation.direction}): updated link parameters`;
    case "ADD_FUTURE_FAULT":
      return `Schedule ${mutation.fault.type} on ${mutation.fault.targetId} @ ${String(mutation.fault.atTimeMs)}ms`;
    case "REMOVE_FUTURE_FAULT":
      return `Remove future fault ${mutation.faultId}`;
    case "MODIFY_FUTURE_FAULT":
      return `Modify fault ${mutation.faultId} -> ${mutation.fault.type} @ ${String(mutation.fault.atTimeMs)}ms`;
    case "ADD_NODE":
      return `Add ${mutation.node.kind} "${mutation.node.id}"`;
    case "ADD_LINK":
      return `Add link "${mutation.link.id}" (${mutation.link.sourceId} <-> ${mutation.link.targetId})`;
    case "REMOVE_NODE":
      return `Remove node "${mutation.targetId}"`;
    case "REMOVE_LINK":
      return `Remove link "${mutation.targetId}"`;
  }
}

function patchLinkDirectionConfig(
  dir: ExperimentLink["forward"],
  mutation: Extract<BranchMutation, { kind: "UPDATE_LINK_PARAMS" }>
): ExperimentLink["forward"] {
  return {
    baseLatencyMs: mutation.baseLatencyMs ?? dir.baseLatencyMs,
    jitterMs: mutation.jitterMs ?? dir.jitterMs,
    packetLossRate: mutation.packetLossRate ?? dir.packetLossRate,
    connectivity: mutation.connectivity ?? dir.connectivity,
    preserveFifoOrder: mutation.preserveFifoOrder ?? dir.preserveFifoOrder
  };
}

function mutateEffectiveConfigOnly(
  baseConfig: ExperimentDefinitionV1,
  mutations: readonly BranchMutation[],
  nowVirtualTimeUs: SimTimeUs,
  scheduler: FaultSchedulerComponent | undefined
): ExperimentDefinitionV1 {
  const projected = deepCloneJson(baseConfig);
  const nodes = [...projected.nodes];
  const links = [...projected.links];
  let faults = [...projected.faults];

  for (const mutation of mutations) {
    switch (mutation.kind) {
      case "UPDATE_NODE_CAPACITY": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "app_server") {
          if (mutation.maxConnections !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `Application server "${mutation.targetId}" does not support maxConnections`
            );
          }
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              ...(mutation.maxConcurrency !== undefined ? { maxConcurrency: mutation.maxConcurrency } : {}),
              ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
            }
          };
        } else if (node.kind === "database") {
          if (mutation.maxConcurrency !== undefined) {
            throw new ParadoxError(
              "INVALID_BRANCH_MUTATION",
              `Database "${mutation.targetId}" does not support maxConcurrency`
            );
          }
          nodes[idx] = {
            ...node,
            config: {
              ...node.config,
              ...(mutation.maxConnections !== undefined ? { maxConnections: mutation.maxConnections } : {}),
              ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
            }
          };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support capacity mutations`
          );
        }
        break;
      }

      case "UPDATE_NODE_PROCESSING": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Target node "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind === "app_server") {
          const nextCfg = { ...node.config };
          if (mutation.serviceTimeMs !== undefined) nextCfg.serviceTimeMs = mutation.serviceTimeMs;
          if (mutation.serviceJitterMs !== undefined) nextCfg.serviceJitterMs = mutation.serviceJitterMs;
          if (mutation.clearDownstreamTarget === true) {
            delete nextCfg.downstreamTargetId;
            delete nextCfg.downstreamTimeoutMs;
          } else {
            if ("downstreamTargetId" in mutation) {
              if (mutation.downstreamTargetId === undefined) delete nextCfg.downstreamTargetId;
              else nextCfg.downstreamTargetId = mutation.downstreamTargetId;
            }
            if ("downstreamTimeoutMs" in mutation) {
              if (mutation.downstreamTimeoutMs === undefined) delete nextCfg.downstreamTimeoutMs;
              else nextCfg.downstreamTimeoutMs = mutation.downstreamTimeoutMs;
            }
          }
          nodes[idx] = { ...node, config: nextCfg };
        } else if (node.kind === "database") {
          const nextCfg = { ...node.config };
          if (mutation.readLatencyMs !== undefined) nextCfg.readLatencyMs = mutation.readLatencyMs;
          if (mutation.writeLatencyMs !== undefined) nextCfg.writeLatencyMs = mutation.writeLatencyMs;
          if (mutation.latencyJitterMs !== undefined) nextCfg.latencyJitterMs = mutation.latencyJitterMs;
          nodes[idx] = { ...node, config: nextCfg };
        } else {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" of kind "${node.kind}" does not support processing mutations`
          );
        }
        break;
      }

      case "UPDATE_LB_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Load balancer "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "load_balancer") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "load_balancer"`
          );
        }
        nodes[idx] = {
          ...node,
          config: {
            ...node.config,
            ...(mutation.targets !== undefined ? { targets: [...mutation.targets] } : {}),
            ...(mutation.healthCheck !== undefined ? { healthCheck: deepCloneJson(mutation.healthCheck) } : {})
          }
        };
        break;
      }

      case "UPDATE_WORKLOAD_CONFIG": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Client "${mutation.targetId}" not found`);
        }
        const node = nodes[idx]!;
        if (node.kind !== "client") {
          throw new ParadoxError(
            "INVALID_BRANCH_MUTATION",
            `Node "${mutation.targetId}" is "${node.kind}", expected "client"`
          );
        }
        nodes[idx] = {
          ...node,
          config: {
            ...node.config,
            ...(mutation.arrivalPattern !== undefined ? { arrivalPattern: mutation.arrivalPattern } : {}),
            ...(mutation.rateRps !== undefined ? { rateRps: mutation.rateRps } : {}),
            ...(mutation.burstConfig !== undefined ? { burstConfig: deepCloneJson(mutation.burstConfig) } : {}),
            ...(mutation.maxRequests !== undefined ? { maxRequests: mutation.maxRequests } : {}),
            ...(mutation.requestTimeoutMs !== undefined ? { requestTimeoutMs: mutation.requestTimeoutMs } : {}),
            ...(mutation.readRatio !== undefined ? { readRatio: mutation.readRatio } : {})
          }
        };
        break;
      }

      case "UPDATE_LINK_PARAMS": {
        const idx = links.findIndex((l) => l.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Link "${mutation.targetId}" not found`);
        }
        const link = links[idx]!;
        const dir: FaultDirection = mutation.direction;
        links[idx] = {
          ...link,
          forward: dir === "BOTH" || dir === "FORWARD" ? patchLinkDirectionConfig(link.forward, mutation) : link.forward,
          reverse: dir === "BOTH" || dir === "REVERSE" ? patchLinkDirectionConfig(link.reverse, mutation) : link.reverse
        };
        break;
      }

      case "ADD_FUTURE_FAULT": {
        const atUs = msToUs(mutation.fault.atTimeMs);
        if (atUs < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot add fault "${mutation.fault.id}" at ${String(mutation.fault.atTimeMs)}ms before current fork virtual time`
          );
        }
        if (faults.some((f) => f.id === mutation.fault.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate fault id "${mutation.fault.id}"`);
        }
        faults.push(deepCloneJson(mutation.fault));
        break;
      }

      case "REMOVE_FUTURE_FAULT": {
        const idx = faults.findIndex((f) => f.id === mutation.faultId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Scheduled fault "${mutation.faultId}" not found`);
        }
        const existing = faults[idx]!;
        if (scheduler?.hasFired(mutation.faultId) || msToUs(existing.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot remove fault "${mutation.faultId}" because it already fired or predates fork time`
          );
        }
        faults.splice(idx, 1);
        break;
      }

      case "MODIFY_FUTURE_FAULT": {
        const idx = faults.findIndex((f) => f.id === mutation.faultId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Scheduled fault "${mutation.faultId}" not found`);
        }
        const existing = faults[idx]!;
        if (scheduler?.hasFired(mutation.faultId) || msToUs(existing.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Cannot modify fault "${mutation.faultId}" because it already fired or predates fork time`
          );
        }
        if (msToUs(mutation.fault.atTimeMs) < nowVirtualTimeUs) {
          throw new ParadoxError(
            "PAST_MUTATION_REJECTED",
            `Modified fault "${mutation.fault.id}" timestamp (${String(mutation.fault.atTimeMs)}ms) predates fork time`
          );
        }
        if (mutation.fault.id !== mutation.faultId && faults.some((f) => f.id === mutation.fault.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate fault id "${mutation.fault.id}"`);
        }
        faults[idx] = deepCloneJson(mutation.fault);
        break;
      }

      case "ADD_NODE": {
        if (nodes.some((n) => n.id === mutation.node.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate node id "${mutation.node.id}"`);
        }
        nodes.push(deepCloneJson(mutation.node));
        break;
      }

      case "ADD_LINK": {
        if (links.some((l) => l.id === mutation.link.id)) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Duplicate link id "${mutation.link.id}"`);
        }
        links.push(deepCloneJson(mutation.link));
        break;
      }

      case "REMOVE_NODE": {
        const idx = nodes.findIndex((n) => n.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Node "${mutation.targetId}" not found`);
        }
        nodes.splice(idx, 1);
        // Strip future un-fired faults referencing the removed node from effectiveConfig; past faults already fired stay historical.
        faults = faults.filter(
          (f) => f.targetId !== mutation.targetId || Boolean(scheduler?.hasFired(f.id)) || msToUs(f.atTimeMs) < nowVirtualTimeUs
        );
        break;
      }

      case "REMOVE_LINK": {
        const idx = links.findIndex((l) => l.id === mutation.targetId);
        if (idx === -1) {
          throw new ParadoxError("INVALID_BRANCH_MUTATION", `Link "${mutation.targetId}" not found`);
        }
        links.splice(idx, 1);
        faults = faults.filter(
          (f) => f.targetId !== mutation.targetId || Boolean(scheduler?.hasFired(f.id)) || msToUs(f.atTimeMs) < nowVirtualTimeUs
        );
        break;
      }
    }
  }

  return {
    ...projected,
    nodes,
    links,
    faults
  };
}

function buildDynamicNodeComponent(
  nodeDef: ExperimentNode,
  sim: HydratedSimulation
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
        links: sim.linkDirectory,
        metricsSink: sim.metrics
      });
    case "load_balancer":
      return new LoadBalancerComponent({
        id: nodeDef.id,
        targets: nodeDef.config.targets,
        routingPolicy: nodeDef.config.routingPolicy,
        healthCheck: nodeDef.config.healthCheck,
        noHealthyBackendPolicy: nodeDef.config.noHealthyBackendPolicy,
        links: sim.linkDirectory,
        metricsSink: sim.metrics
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
        links: sim.linkDirectory,
        metricsSink: sim.metrics
      });
    case "database":
      return new DatabaseComponent({
        id: nodeDef.id,
        readLatencyMs: nodeDef.config.readLatencyMs,
        writeLatencyMs: nodeDef.config.writeLatencyMs,
        latencyJitterMs: nodeDef.config.latencyJitterMs,
        maxConnections: nodeDef.config.maxConnections,
        maxQueueDepth: nodeDef.config.maxQueueDepth,
        links: sim.linkDirectory,
        metricsSink: sim.metrics
      });
  }
}

/**
 * Validates and applies an ordered allowlisted BranchMutation batch atomically onto a restored HydratedSimulation.
 * Mutates live simulation state only after full schema & topology validation succeeds cleanly.
 */
export function applyBranchMutationBatch(input: {
  readonly sim: HydratedSimulation;
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly mutations: readonly BranchMutation[];
  readonly startingMutationSeq: number;
}): {
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly appliedRecords: readonly BranchMutationRecord[];
} {
  if (input.mutations.length > BRANCHING_LIMITS.maxMutationsPerBatch) {
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Mutation batch exceeds maxMutationsPerBatch (${String(BRANCHING_LIMITS.maxMutationsPerBatch)})`
    );
  }

  const scheduler = input.sim.engine.getComponent(FAULT_SCHEDULER_ID);
  const faultScheduler = scheduler instanceof FaultSchedulerComponent ? scheduler : undefined;
  const virtualTimeUs = input.sim.engine.getVirtualTimeUs();

  const projectedRaw = mutateEffectiveConfigOnly(
    input.effectiveConfig,
    input.mutations,
    virtualTimeUs,
    faultScheduler
  );

  // Validate projected effectiveConfig topology while ignoring historical faults whose target was legitimately removed after firing.
  const currentTargetIds = new Set<string>([
    ...projectedRaw.nodes.map((n) => n.id),
    ...projectedRaw.links.map((l) => l.id)
  ]);
  const activeProjectedForValidation: ExperimentDefinitionV1 = {
    ...projectedRaw,
    faults: projectedRaw.faults.filter((f) => currentTargetIds.has(f.targetId)),
    recordedCommands: projectedRaw.recordedCommands.filter((cmd) => currentTargetIds.has(cmd.action.targetId))
  };

  const validation = validateExperiment(activeProjectedForValidation);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError(
      "INVALID_BRANCH_MUTATION",
      `Invalid post-mutation experiment topology: ${first?.message ?? "schema check failed"}`,
      { issues: validation.issues }
    );
  }

  const normalizedConfig: ExperimentDefinitionV1 = {
    ...validation.experiment,
    faults: deepCloneJson(projectedRaw.faults),
    recordedCommands: deepCloneJson(
      projectedRaw.recordedCommands.filter((cmd) => currentTargetIds.has(cmd.action.targetId))
    )
  };

  const appliedRecords: BranchMutationRecord[] = [];
  const lastSeq = input.sim.engine.getLastProcessedSeq();

  input.sim.engine.runBranchMutation((ctx) => {
    let seqCursor = input.startingMutationSeq;
    for (const mutation of input.mutations) {
      const targetId =
        "targetId" in mutation
          ? mutation.targetId
          : "faultId" in mutation
            ? mutation.faultId
            : "node" in mutation
              ? mutation.node.id
              : "link" in mutation
                ? mutation.link.id
                : mutation.fault.targetId;

      switch (mutation.kind) {
        case "UPDATE_NODE_CAPACITY": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureCapacity(
              {
                ...(mutation.maxConcurrency !== undefined ? { maxConcurrency: mutation.maxConcurrency } : {}),
                ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
              },
              ctx
            );
          } else if (comp instanceof DatabaseComponent) {
            comp.reconfigureCapacity(
              {
                ...(mutation.maxConnections !== undefined ? { maxConnections: mutation.maxConnections } : {}),
                ...(mutation.maxQueueDepth !== undefined ? { maxQueueDepth: mutation.maxQueueDepth } : {})
              },
              ctx
            );
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Runtime component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_NODE_PROCESSING": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (comp instanceof ApplicationServerComponent) {
            comp.reconfigureProcessing({
              ...(mutation.serviceTimeMs !== undefined ? { serviceTimeMs: mutation.serviceTimeMs } : {}),
              ...(mutation.serviceJitterMs !== undefined ? { serviceJitterMs: mutation.serviceJitterMs } : {}),
              ...(mutation.clearDownstreamTarget === true
                ? {
                    downstreamTargetId: undefined,
                    hasDownstreamTargetId: true,
                    downstreamTimeoutMs: undefined,
                    hasDownstreamTimeoutMs: true
                  }
                : {
                    ...("downstreamTargetId" in mutation
                      ? { downstreamTargetId: mutation.downstreamTargetId, hasDownstreamTargetId: true }
                      : {}),
                    ...("downstreamTimeoutMs" in mutation
                      ? { downstreamTimeoutMs: mutation.downstreamTimeoutMs, hasDownstreamTimeoutMs: true }
                      : {})
                  })
            });
          } else if (comp instanceof DatabaseComponent) {
            comp.reconfigureProcessing({
              ...(mutation.readLatencyMs !== undefined ? { readLatencyMs: mutation.readLatencyMs } : {}),
              ...(mutation.writeLatencyMs !== undefined ? { writeLatencyMs: mutation.writeLatencyMs } : {}),
              ...(mutation.latencyJitterMs !== undefined ? { latencyJitterMs: mutation.latencyJitterMs } : {})
            });
          } else {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Runtime component "${mutation.targetId}" missing`);
          }
          break;
        }

        case "UPDATE_LB_CONFIG": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof LoadBalancerComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `LoadBalancer "${mutation.targetId}" missing`);
          }
          comp.reconfigure(
            {
              ...(mutation.targets !== undefined ? { targets: mutation.targets } : {}),
              ...(mutation.healthCheck !== undefined ? { healthCheck: mutation.healthCheck } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_WORKLOAD_CONFIG": {
          const comp = input.sim.nodes.get(mutation.targetId);
          if (!(comp instanceof ClientWorkloadComponent)) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Client "${mutation.targetId}" missing`);
          }
          comp.reconfigureWorkload(
            {
              ...(mutation.arrivalPattern !== undefined ? { arrivalPattern: mutation.arrivalPattern } : {}),
              ...(mutation.rateRps !== undefined ? { rateRps: mutation.rateRps } : {}),
              ...(mutation.burstConfig !== undefined ? { burstConfig: mutation.burstConfig } : {}),
              ...(mutation.maxRequests !== undefined ? { maxRequests: mutation.maxRequests } : {}),
              ...(mutation.requestTimeoutMs !== undefined ? { requestTimeoutMs: mutation.requestTimeoutMs } : {}),
              ...(mutation.readRatio !== undefined ? { readRatio: mutation.readRatio } : {})
            },
            ctx
          );
          break;
        }

        case "UPDATE_LINK_PARAMS": {
          const link = input.sim.links.get(mutation.targetId);
          if (!link) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Link "${mutation.targetId}" missing`);
          }
          link.reconfigureDirectionParams(
            {
              direction: mutation.direction,
              ...(mutation.baseLatencyMs !== undefined ? { baseLatencyMs: mutation.baseLatencyMs } : {}),
              ...(mutation.jitterMs !== undefined ? { jitterMs: mutation.jitterMs } : {}),
              ...(mutation.packetLossRate !== undefined ? { packetLossRate: mutation.packetLossRate } : {}),
              ...(mutation.preserveFifoOrder !== undefined ? { preserveFifoOrder: mutation.preserveFifoOrder } : {}),
              ...(mutation.connectivity !== undefined ? { connectivity: mutation.connectivity } : {})
            },
            ctx
          );
          break;
        }

        case "ADD_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.addFutureFault(toScheduledFault(mutation.fault), ctx);
          break;
        }

        case "REMOVE_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.removeFutureFault(mutation.faultId, ctx);
          break;
        }

        case "MODIFY_FUTURE_FAULT": {
          if (!faultScheduler) {
            throw new ParadoxError("INVALID_STATE", "FaultScheduler component missing");
          }
          faultScheduler.removeFutureFault(mutation.faultId, ctx);
          faultScheduler.addFutureFault(toScheduledFault(mutation.fault), ctx);
          break;
        }

        case "ADD_NODE": {
          const comp = buildDynamicNodeComponent(mutation.node, input.sim);
          input.sim.nodes.set(comp.id, comp);
          input.sim.engine.registerDynamicComponent(comp);
          break;
        }

        case "ADD_LINK": {
          input.sim.linkDirectory.register(mutation.link.id, mutation.link.sourceId, mutation.link.targetId);
          const link = new BidirectionalNetworkLinkComponent({
            id: mutation.link.id,
            sourceId: mutation.link.sourceId,
            targetId: mutation.link.targetId,
            forward: mutation.link.forward,
            reverse: mutation.link.reverse
          });
          input.sim.links.set(link.id, link);
          input.sim.engine.registerDynamicComponent(link);
          break;
        }

        case "REMOVE_LINK": {
          const link = input.sim.links.get(mutation.targetId);
          if (!link) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Link "${mutation.targetId}" missing`);
          }
          link.onRemoved(ctx);
          faultScheduler?.removeFaultsForTarget(mutation.targetId, ctx);
          input.sim.engine.cancelPendingEvents((ev) => ev.targetComponentId === mutation.targetId);
          input.sim.engine.purgeFutureCommandsForComponent(mutation.targetId);
          input.sim.linkDirectory.unregisterLink(link.sourceId, link.targetId);
          input.sim.links.delete(mutation.targetId);
          input.sim.engine.unregisterDynamicComponent(mutation.targetId);
          break;
        }

        case "REMOVE_NODE": {
          const nodeComp = input.sim.nodes.get(mutation.targetId);
          if (!nodeComp) {
            throw new ParadoxError("UNKNOWN_COMPONENT", `Node "${mutation.targetId}" missing`);
          }
          for (const candidate of input.sim.nodes.values()) {
            if (candidate instanceof LoadBalancerComponent && candidate.id !== mutation.targetId) {
              candidate.handleRemovedBackend(mutation.targetId, ctx);
            }
          }
          nodeComp.onRemoved(ctx);
          faultScheduler?.removeFaultsForTarget(mutation.targetId, ctx);
          input.sim.engine.cancelPendingEvents((ev) => ev.targetComponentId === mutation.targetId);
          input.sim.engine.purgeFutureCommandsForComponent(mutation.targetId);
          input.sim.nodes.delete(mutation.targetId);
          input.sim.engine.unregisterDynamicComponent(mutation.targetId);
          break;
        }
      }

      const summary = summarizeMutation(mutation);
      const record: BranchMutationRecord = {
        mutationSeq: seqCursor++,
        atTimeUs: ctx.virtualTimeUs,
        afterSeq: lastSeq,
        mutation: deepCloneJson(mutation),
        summary
      };
      appliedRecords.push(record);

      ctx.emitTrace({
        type: "BRANCH_MUTATION_APPLIED",
        componentId: "__paradox_branch_manager__",
        targetId,
        causalParentEventId: null,
        details: {
          mutationSeq: record.mutationSeq,
          kind: mutation.kind,
          summary
        }
      });
    }
  });

  input.sim.engine.evaluateIdleCompletionNow();

  return {
    effectiveConfig: normalizedConfig,
    appliedRecords
  };
}

/**
 * Exports a clean validated ExperimentDefinitionV1 representing a forked branch's current effective topology & future faults.
 */
export function exportBranchAsExperimentV1(input: {
  readonly effectiveConfig: ExperimentDefinitionV1;
  readonly branchName: string;
  readonly exportedId?: string;
}): ExperimentDefinitionV1 {
  const cloned = deepCloneJson(input.effectiveConfig);
  const currentTargetIds = new Set<string>([
    ...cloned.nodes.map((n) => n.id),
    ...cloned.links.map((l) => l.id)
  ]);
  const sanitized: ExperimentDefinitionV1 = {
    ...cloned,
    metadata: {
      ...cloned.metadata,
      id: input.exportedId ?? `${cloned.metadata.id}-${input.branchName.toLowerCase().replace(/[^a-z0-9-]+/g, "-").replace(/^-+|-+$/g, "") || "branch"}`,
      name: `${cloned.metadata.name} (${input.branchName})`
    },
    faults: cloned.faults.filter((f) => currentTargetIds.has(f.targetId)),
    recordedCommands: []
  };
  const validation = validateExperiment(sanitized);
  if (!validation.valid || !validation.experiment) {
    const first = validation.issues.find((i) => i.severity === "error");
    throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", first?.message ?? "Failed to export branch experiment");
  }
  return validation.experiment;
}
