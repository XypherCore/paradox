import { OUTCOME, makeFinding, makeResult, safeExecuteCheck } from "./outcomes.mjs";

const ORACLE_ID = "network-replication-oracle";

/**
 * Verifies per-direction latency bounds, directional connectivity outcomes,
 * and Binomial 4-sigma empirical packet-loss margins.
 */
export function verifyNetworkBehavior(payload) {
  return safeExecuteCheck(ORACLE_ID, "network-latency-direction-loss", true, () => {
    if (!payload || typeof payload !== "object") {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "network-latency-direction-loss",
        outcome: OUTCOME.ERROR,
        summary: "Missing network verification payload",
        findings: [makeFinding("INVALID_INPUT", "Expected object payload")]
      });
    }
    const {
      latencyObservations = [],
      directionalChecks = [],
      lossExperiments = []
    } = payload;
    const findings = [];

    for (const obs of latencyObservations) {
      const minUs = obs.baseLatencyUs;
      const maxUs = obs.baseLatencyUs + obs.jitterUs + (obs.maxAddedSpikeUs ?? 0);
      if (obs.preserveFifoOrder !== true) {
        if (obs.transitUs < minUs || obs.transitUs > maxUs) {
          findings.push(
            makeFinding("LATENCY_OUT_OF_BOUNDS", `Transit ${String(obs.transitUs)}us outside [${String(minUs)}, ${String(maxUs)}]us`)
          );
        }
      } else if (obs.transitUs < minUs) {
        findings.push(
          makeFinding("LATENCY_BELOW_BASE", `FIFO transit ${String(obs.transitUs)}us < baseLatency ${String(minUs)}us`)
        );
      }
    }

    for (const dc of directionalChecks) {
      if (dc.cutDirection === "FORWARD" && dc.forwardDelivered > 0) {
        findings.push(makeFinding("FORWARD_CUT_LEAKED", `FORWARD disconnect still delivered ${String(dc.forwardDelivered)} request(s)`));
      }
      if (dc.cutDirection === "REVERSE") {
        if (dc.serverReceived === 0) {
          findings.push(makeFinding("REVERSE_CUT_BLOCKED_FORWARD", "REVERSE disconnect unexpectedly blocked forward requests to server"));
        }
        if (dc.reverseDelivered > 0) {
          findings.push(makeFinding("REVERSE_CUT_LEAKED", `REVERSE disconnect still delivered ${String(dc.reverseDelivered)} response(s)`));
        }
      }
    }

    for (const exp of lossExperiments) {
      if (exp.sent < 10_000) {
        return makeResult({
          oracleId: ORACLE_ID,
          checkId: "network-latency-direction-loss",
          outcome: OUTCOME.INCONCLUSIVE,
          summary: `Packet loss sample size ${String(exp.sent)} < pre-registered minimum 10,000`,
          findings: [makeFinding("SAMPLE_TOO_SMALL", "Need >= 10,000 packets for Binomial 4-sigma loss check")]
        });
      }
      const pObs = exp.dropped / exp.sent;
      const margin = 4 * Math.sqrt((exp.configuredP * (1 - exp.configuredP)) / exp.sent);
      if (Math.abs(pObs - exp.configuredP) > margin) {
        findings.push(
          makeFinding(
            "PACKET_LOSS_OUT_OF_4SIGMA",
            `p=${String(exp.configuredP)}: observed=${pObs.toFixed(5)} outside +-4sigma (${margin.toFixed(5)})`
          )
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "network-latency-direction-loss",
        outcome: OUTCOME.FAIL,
        summary: `Network behavior check failed (${String(findings.length)} finding(s))`,
        findings
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "network-latency-direction-loss",
      outcome: OUTCOME.PASS,
      summary: `Network latency, directional connectivity, and Binomial 4-sigma loss bounds verified`,
      metrics: {
        latencySamples: latencyObservations.length,
        directionalChecks: directionalChecks.length,
        lossExperiments: lossExperiments.length
      }
    });
  });
}

/**
 * Independently verifies replication lag monotonicity, ACK policy semantics,
 * WAL durability vs volatile tail loss honesty, and session consistency classifications.
 */
export function verifyReplicationAndConsistency(scenarios) {
  return safeExecuteCheck(ORACLE_ID, "replication-ack-durability-consistency", true, () => {
    if (!Array.isArray(scenarios) || scenarios.length === 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "replication-ack-durability-consistency",
        outcome: OUTCOME.INCONCLUSIVE,
        summary: "No replication scenarios supplied",
        findings: [makeFinding("EMPTY_SCENARIOS", "Provide at least one replication scenario observation")]
      });
    }

    const findings = [];
    for (const s of scenarios) {
      const label = s.label ?? "scenario";
      if (s.maxReplicaLagEntries < 0) {
        findings.push(makeFinding("NEGATIVE_REPLICATION_LAG", `${label}: negative replica lag ${String(s.maxReplicaLagEntries)}`));
      }
      if (s.replicaAppliedLsn > s.replicaReceivedLsn) {
        findings.push(
          makeFinding("APPLIED_AHEAD_OF_RECEIVED", `${label}: replicaAppliedLsn(${String(s.replicaAppliedLsn)}) > replicaReceivedLsn(${String(s.replicaReceivedLsn)})`)
        );
      }
      if (s.durabilityMode === "DURABLE_WAL" && s.ackedWritesLost > 0) {
        findings.push(
          makeFinding("DURABLE_WAL_ACK_LOSS", `${label}: DURABLE_WAL lost ${String(s.ackedWritesLost)} acknowledged write(s)`)
        );
      }
      if (s.expectVolatileTailLoss === true && s.durabilityMode === "VOLATILE_TAIL_LOSS" && s.ackedWritesLost === 0) {
        findings.push(
          makeFinding("VOLATILE_LOSS_NOT_SURFACED", `${label}: expected ackedWritesLost > 0 on un-flushed VOLATILE_TAIL_LOSS crash`)
        );
      }
      if (s.enforcedMode === true && s.enforcedViolations > 0) {
        findings.push(
          makeFinding("ENFORCED_CONSISTENCY_VIOLATED", `${label}: enforced session guarantee had ${String(s.enforcedViolations)} violation(s)`)
        );
      }
      if (s.ackPolicy === "SYNC_ALL" && s.allReplicasCaughtUpAtAck === false) {
        findings.push(
          makeFinding("SYNC_ALL_EARLY_ACK", `${label}: SYNC_ALL acknowledged write before all replicas matched`)
        );
      }
      if (s.ackPolicy === "SYNC_QUORUM" && s.minReplicasAcked < s.requiredSyncReplicas) {
        findings.push(
          makeFinding("SEMI_SYNC_EARLY_ACK", `${label}: SEMI_SYNC acknowledged with ${String(s.minReplicasAcked)} < ${String(s.requiredSyncReplicas)} standby ACKs`)
        );
      }
      if (s.consistentPrefixViolations > 0) {
        findings.push(
          makeFinding("CONSISTENT_PREFIX_VIOLATED", `${label}: ${String(s.consistentPrefixViolations)} consistent-prefix violation(s)`)
        );
      }
    }

    if (findings.length > 0) {
      return makeResult({
        oracleId: ORACLE_ID,
        checkId: "replication-ack-durability-consistency",
        outcome: OUTCOME.FAIL,
        summary: `Replication/consistency verification failed (${String(findings.length)} finding(s))`,
        findings
      });
    }

    return makeResult({
      oracleId: ORACLE_ID,
      checkId: "replication-ack-durability-consistency",
      outcome: OUTCOME.PASS,
      summary: `Verified ${String(scenarios.length)} replication & session-consistency scenario(s)`,
      metrics: { scenariosChecked: scenarios.length }
    });
  });
}
