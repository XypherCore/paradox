import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "fault-resource-oracle";

const DISK_COMPATIBLE_KINDS = new Set([
  "database",
  "replicated_primary",
  "replicated_replica",
  "message_queue",
  "raft_node"
]);

const CLOCK_INCOMPATIBLE_KINDS = new Set(["client", "load_balancer"]);
const LINK_FAULT_TYPES = new Set([
  "LINK_DISCONNECT",
  "LINK_RECONNECT",
  "LINK_LATENCY_SPIKE",
  "LINK_PACKET_LOSS"
]);
const NODE_FAULT_TYPES = new Set(["NODE_CRASH", "NODE_RECOVER"]);
const DISK_FAULT_TYPES = new Set([
  "DISK_SLOW_IO",
  "DISK_SLOW_IO_RESTORE",
  "DISK_FAILURE",
  "DISK_RECOVER"
]);
const CLOCK_FAULT_TYPES = new Set(["CLOCK_SKEW", "CLOCK_SKEW_RESET"]);

export function expandDirection(direction) {
  if (direction === undefined || direction === "BOTH") return ["FORWARD", "REVERSE"];
  if (direction === "FORWARD") return ["FORWARD"];
  if (direction === "REVERSE") return ["REVERSE"];
  throw new Error(`Invalid fault direction: ${String(direction)}`);
}

/**
 * Verifies fault target scoping, directional expansion, auto-restore supersession,
 * recorded command ordering `(atTimeUs, afterSeq, commandSeq)`, and resource accounting ceilings.
 */
export function verifyFaultsAndResources(payload) {
  return safeExecuteCheck(ORACLE_ID, "fault-scheduling-and-resource-accounting", true, () => {
    if (!payload || typeof payload !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "fault-scheduling-and-resource-accounting",
        outcome: OUTCOME.ERROR,
        summary: "Missing fault/resource verification payload",
        findings: [makeFinding("INVALID_INPUT", "Expected object payload")]
      });
    }

    const {
      nodes = [],
      links = [],
      faults = [],
      recordedCommands = [],
      directionObservations = [],
      autoRestoreEvents = [],
      limits,
      observedUsage
    } = payload;

    const findings = [];
    const nodeKindById = new Map(nodes.map((n) => [n.id, n.kind]));
    const linkIds = new Set(links.map((l) => l.id));

    const checkTargetScope = (type, targetId, label) => {
      if (LINK_FAULT_TYPES.has(type)) {
        if (!linkIds.has(targetId)) {
          findings.push(makeFinding("INVALID_LINK_FAULT_TARGET", `${label}: ${type} targets non-link "${targetId}"`));
        }
        return;
      }
      const kind = nodeKindById.get(targetId);
      if (!kind) {
        findings.push(makeFinding("UNKNOWN_FAULT_TARGET", `${label}: ${type} targets unknown node "${targetId}"`));
        return;
      }
      if (NODE_FAULT_TYPES.has(type) && kind === "client") {
        findings.push(makeFinding("INVALID_NODE_FAULT_TARGET", `${label}: ${type} cannot target client "${targetId}"`));
      } else if (DISK_FAULT_TYPES.has(type) && !DISK_COMPATIBLE_KINDS.has(kind)) {
        findings.push(makeFinding("INVALID_DISK_FAULT_TARGET", `${label}: ${type} incompatible with node kind "${kind}"`));
      } else if (CLOCK_FAULT_TYPES.has(type) && CLOCK_INCOMPATIBLE_KINDS.has(kind)) {
        findings.push(makeFinding("INVALID_CLOCK_FAULT_TARGET", `${label}: ${type} incompatible with node kind "${kind}"`));
      }
    };

    for (const f of faults) {
      checkTargetScope(f.type, f.targetId, `fault:${f.id}`);
      if (LINK_FAULT_TYPES.has(f.type)) {
        try {
          expandDirection(f.direction);
        } catch (err) {
          findings.push(makeFinding("INVALID_DIRECTION", err instanceof Error ? err.message : String(err)));
        }
      }
    }

    let prevCmd = null;
    for (const cmd of recordedCommands) {
      if (
        !Number.isSafeInteger(cmd.commandSeq) ||
        !Number.isSafeInteger(cmd.atTimeUs) ||
        !Number.isSafeInteger(cmd.afterSeq) ||
        cmd.commandSeq < 1 ||
        cmd.atTimeUs < 0 ||
        cmd.afterSeq < 0
      ) {
        findings.push(makeFinding("INVALID_RECORDED_COMMAND_TUPLE", `Malformed command tuple: ${JSON.stringify(cmd)}`));
        continue;
      }
      if (prevCmd !== null) {
        if (cmd.commandSeq <= prevCmd.commandSeq) {
          findings.push(makeFinding("NON_MONOTONIC_COMMAND_SEQ", `commandSeq ${String(cmd.commandSeq)} <= ${String(prevCmd.commandSeq)}`));
        }
        if (cmd.atTimeUs < prevCmd.atTimeUs) {
          findings.push(makeFinding("COMMAND_TIME_REGRESSION", `atTimeUs ${String(cmd.atTimeUs)} < ${String(prevCmd.atTimeUs)}`));
        }
        if (cmd.afterSeq < prevCmd.afterSeq) {
          findings.push(makeFinding("COMMAND_SEQ_REGRESSION", `afterSeq ${String(cmd.afterSeq)} < ${String(prevCmd.afterSeq)}`));
        }
      }
      if (cmd.action) {
        checkTargetScope(cmd.action.kind, cmd.action.targetId, `cmd:${String(cmd.commandSeq)}`);
      }
      prevCmd = cmd;
    }

    for (const obs of directionObservations) {
      const expectedDirs = expandDirection(obs.declaredDirection).sort().join(",");
      const actualDirs = [...new Set(obs.affectedDirections ?? [])].sort().join(",");
      if (actualDirs !== expectedDirs) {
        findings.push(
          makeFinding(
            "DIRECTIONAL_FAULT_MISMATCH",
            `Fault "${obs.faultId}" declared "${String(obs.declaredDirection)}" (expected [${expectedDirs}]) but affected [${actualDirs}]`
          )
        );
      }
    }

    for (const ar of autoRestoreEvents) {
      if (ar.superseded === true && ar.applied === true) {
        findings.push(
          makeFinding(
            "SUPERSEDED_AUTO_RESTORE_APPLIED",
            `Stale auto-restore "${ar.faultId}" erroneously clobbered newer fault generation`
          )
        );
      }
    }

    if (limits && observedUsage) {
      const checks = [
        ["maxNodes", observedUsage.nodes, limits.maxNodes],
        ["maxLinks", observedUsage.links, limits.maxLinks],
        ["maxPendingEvents", observedUsage.maxPendingEventsSeen, limits.maxPendingEvents],
        ["maxSimulationEvents", observedUsage.eventsProcessed, limits.maxSimulationEvents],
        ["maxSameTimestampEvents", observedUsage.maxSameTimestampEventsSeen, limits.maxSameTimestampEvents],
        ["maxTraceEvents", observedUsage.retainedTraceEvents, limits.maxTraceEvents],
        ["maxVirtualTimeUs", observedUsage.endTimeUs, limits.maxVirtualTimeUs]
      ];
      for (const [name, actual, limit] of checks) {
        if (typeof actual === "number" && typeof limit === "number" && actual > limit) {
          findings.push(
            makeFinding("RESOURCE_CEILING_EXCEEDED", `${name}: observed ${String(actual)} > limit ${String(limit)}`)
          );
        }
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "fault-scheduling-and-resource-accounting",
        outcome: OUTCOME.FAIL,
        summary: `Fault/resource verification failed with ${String(findings.length)} finding(s)`,
        findings,
        metrics: {
          faultsChecked: faults.length,
          commandsChecked: recordedCommands.length,
          directionChecks: directionObservations.length
        }
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "fault-scheduling-and-resource-accounting",
      outcome: OUTCOME.PASS,
      summary: `Fault scoping, directional semantics, auto-restore fencing, command order, and resource ceilings verified`,
      metrics: {
        faultsChecked: faults.length,
        commandsChecked: recordedCommands.length,
        directionChecks: directionObservations.length
      }
    });
  });
}
