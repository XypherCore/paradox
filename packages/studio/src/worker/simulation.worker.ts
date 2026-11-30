import { ParadoxError, asSimTimeUs, msToUs, type RunStatus } from "@paradox/core";
import { faultInputToExternalCommand } from "@paradox/faults";
import { hydrateExperiment, type ExperimentDefinitionV1, type HydratedSimulation } from "@paradox/schema";
import type { TraceEvent } from "@paradox/trace";
import {
  playbackSpeedToMultiplier,
  type FaultTimelineMarker,
  type PlaybackSpeed,
  type SimulationTelemetrySnapshot,
  type WorkerCommand,
  type WorkerErrorInfo,
  type WorkerOutboundMessage
} from "../types/worker-protocol.js";
import { applyWorkerNetworkLockdown } from "./network-lockdown.js";

const NETWORK_LOCKDOWN_ACTIVE = applyWorkerNetworkLockdown();

const SLICE_BUDGET_MS = 8;
const TELEMETRY_INTERVAL_MS = 34; // <= 30 Hz UI update cadence
const MAX_PACE_WAIT_MS = 33;

let currentExperiment: ExperimentDefinitionV1 | null = null;
let hydrated: HydratedSimulation | null = null;
let playbackSpeed: PlaybackSpeed = "1x";
let runLoopTimerId: ReturnType<typeof setTimeout> | null = null;
let lastTelemetrySentAtMs = 0;
let lastSentTraceSeq = 0;
let speedAnchorWallMs = 0;
let speedAnchorSimUs = 0;

function postOutbound(msg: WorkerOutboundMessage): void {
  self.postMessage(msg);
}

function clearRunTimer(): void {
  if (runLoopTimerId !== null) {
    clearTimeout(runLoopTimerId);
    runLoopTimerId = null;
  }
}

function isTerminalStatus(status: RunStatus): boolean {
  return (
    status === "COMPLETED_BY_CONDITION" ||
    status === "ABORTED_LIMIT_EXCEEDED" ||
    status === "ABORTED_SAFETY_TIMEOUT" ||
    status === "ABORTED_USER_CANCEL"
  );
}

function resetPaceAnchor(): void {
  speedAnchorWallMs = performance.now();
  speedAnchorSimUs = hydrated ? hydrated.engine.getVirtualTimeUs() : 0;
}

function toWorkerErrorInfo(err: unknown): WorkerErrorInfo {
  if (err instanceof ParadoxError) {
    return {
      code: err.code,
      message: err.message,
      details: err.details
    };
  }
  if (err instanceof Error) {
    return {
      code: "UNKNOWN_ERROR",
      message: err.message
    };
  }
  return {
    code: "UNKNOWN_ERROR",
    message: String(err)
  };
}

function collectTraceDelta(): readonly TraceEvent[] {
  if (!hydrated) return [];
  const all = hydrated.trace.getAll();
  if (all.length === 0) return [];

  let splitIdx = all.length;
  while (splitIdx > 0 && all[splitIdx - 1]!.traceSeq > lastSentTraceSeq) {
    splitIdx -= 1;
  }
  if (splitIdx === all.length) {
    return [];
  }
  const delta = all.slice(splitIdx);
  const tail = delta[delta.length - 1];
  if (tail) {
    lastSentTraceSeq = tail.traceSeq;
  }
  return delta;
}

function collectFaultMarkers(): readonly FaultTimelineMarker[] {
  if (!currentExperiment || !hydrated) return [];
  const markers: FaultTimelineMarker[] = [];

  for (const fault of currentExperiment.faults) {
    markers.push({
      id: fault.id,
      timestampUs: msToUs(fault.atTimeMs),
      faultType: fault.type,
      targetId: fault.targetId,
      direction: "direction" in fault ? fault.direction : undefined,
      source: "SCHEDULED"
    });
  }

  for (const cmd of hydrated.engine.getRecordedCommands()) {
    const dir = cmd.action.params.direction;
    markers.push({
      id: `cmd-${String(cmd.commandSeq)}`,
      timestampUs: cmd.atTimeUs,
      faultType: cmd.action.kind,
      targetId: cmd.action.targetId,
      direction: typeof dir === "string" ? dir : undefined,
      source: "LIVE_COMMAND"
    });
  }

  markers.sort((a, b) => a.timestampUs - b.timestampUs || a.id.localeCompare(b.id));
  return markers;
}

function emitTelemetry(options: {
  readonly immediate: boolean;
  readonly traceReset?: boolean;
  readonly error?: WorkerErrorInfo;
}): void {
  if (!hydrated) return;

  const { engine, trace, metrics } = hydrated;
  const runStatus = engine.getRunStatus();
  const virtualTimeUs = engine.getVirtualTimeUs();
  const shouldIncludeHash = runStatus === "PAUSED" || isTerminalStatus(runStatus);
  const lastErr = options.error ?? (engine.getLastError() ? toWorkerErrorInfo(engine.getLastError()) : undefined);

  const snapshot: SimulationTelemetrySnapshot = {
    runStatus,
    virtualTimeUs,
    eventsProcessed: engine.getEventsProcessed(),
    pendingEventsCount: engine.getPendingEventsCount(),
    recordedCommands: engine.getRecordedCommands(),
    nodeTelemetry: hydrated.getNodeTelemetry(),
    linkTelemetry: hydrated.getLinkTelemetry(),
    metrics: metrics.getSummary(virtualTimeUs),
    faultMarkers: collectFaultMarkers(),
    traceDelta: collectTraceDelta(),
    traceReset: Boolean(options.traceReset),
    traceTotalSize: trace.size,
    traceMaxEvents: trace.maxTraceEvents,
    traceTruncated: trace.isTruncated,
    traceEvictedCount: trace.evictedCount,
    canonicalStateHash: shouldIncludeHash ? engine.getCanonicalStateHash() : undefined,
    error: lastErr,
    networkLockdownActive: NETWORK_LOCKDOWN_ACTIVE
  };

  lastTelemetrySentAtMs = performance.now();
  postOutbound({
    type: "TELEMETRY",
    immediate: options.immediate,
    snapshot
  });
}

function scheduleRunTick(delayMs: number): void {
  clearRunTimer();
  runLoopTimerId = setTimeout(executeRunTick, delayMs);
}

function executeRunTick(): void {
  runLoopTimerId = null;
  if (!hydrated) return;

  const engine = hydrated.engine;
  if (engine.getRunStatus() !== "RUNNING") {
    emitTelemetry({ immediate: true });
    return;
  }

  const multiplier = playbackSpeedToMultiplier(playbackSpeed);
  let capturedError: WorkerErrorInfo | undefined;
  let targetVirtualUs = Number.POSITIVE_INFINITY;

  try {
    if (!Number.isFinite(multiplier)) {
      engine.stepBatch({
        maxWallClockMs: SLICE_BUDGET_MS,
        nowMs: () => performance.now()
      });
    } else {
      const sliceStartMs = performance.now();
      targetVirtualUs = speedAnchorSimUs + (sliceStartMs - speedAnchorWallMs) * multiplier * 1000;
      let stepsInSlice = 0;

      while (engine.getRunStatus() === "RUNNING" && engine.getVirtualTimeUs() <= targetVirtualUs) {
        if (stepsInSlice > 0 && performance.now() - sliceStartMs >= SLICE_BUDGET_MS) {
          break;
        }
        const res = engine.step();
        stepsInSlice += 1;
        if (!res.executed) {
          break;
        }
      }
    }
  } catch (err) {
    capturedError = toWorkerErrorInfo(err);
  }

  const statusAfter = engine.getRunStatus();
  if (capturedError || statusAfter !== "RUNNING") {
    emitTelemetry({
      immediate: true,
      ...(capturedError !== undefined ? { error: capturedError } : {})
    });
    return;
  }

  const nowMs = performance.now();
  if (nowMs - lastTelemetrySentAtMs >= TELEMETRY_INTERVAL_MS) {
    emitTelemetry({ immediate: false });
  }

  let nextDelayMs = 0;
  if (Number.isFinite(multiplier)) {
    const currentSimUs = engine.getVirtualTimeUs();
    if (currentSimUs > targetVirtualUs) {
      const rawWaitMs = (currentSimUs - targetVirtualUs) / (1000 * multiplier);
      nextDelayMs = Math.min(MAX_PACE_WAIT_MS, Math.max(1, Math.ceil(rawWaitMs)));
    }
  }

  scheduleRunTick(nextDelayMs);
}

function handleInit(requestId: string, experiment: ExperimentDefinitionV1): void {
  clearRunTimer();
  lastSentTraceSeq = 0;
  hydrated = hydrateExperiment(experiment);
  currentExperiment = hydrated.experiment;
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });
  emitTelemetry({ immediate: true, traceReset: true });
}

function handleRun(requestId: string, speed: PlaybackSpeed): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  playbackSpeed = speed;
  hydrated.engine.markRunning();
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });

  if (hydrated.engine.getRunStatus() !== "RUNNING") {
    emitTelemetry({ immediate: true });
    return;
  }
  scheduleRunTick(0);
}

function handlePause(requestId: string): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  hydrated.engine.pause();
  postOutbound({ type: "ACK", requestId });
  emitTelemetry({ immediate: true });
}

function handleStep(requestId: string): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  clearRunTimer();
  if (hydrated.engine.getRunStatus() === "RUNNING") {
    hydrated.engine.pause();
  }

  let stepError: WorkerErrorInfo | undefined;
  try {
    hydrated.engine.step();
  } catch (err) {
    stepError = toWorkerErrorInfo(err);
  }

  postOutbound({ type: "ACK", requestId });
  emitTelemetry({
    immediate: true,
    ...(stepError !== undefined ? { error: stepError } : {})
  });
}

function handleSetSpeed(requestId: string, speed: PlaybackSpeed): void {
  playbackSpeed = speed;
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });

  if (hydrated && hydrated.engine.getRunStatus() === "RUNNING") {
    scheduleRunTick(0);
  }
}

function handleInjectFault(requestId: string, cmd: Extract<WorkerCommand, { type: "INJECT_FAULT" }>): void {
  if (!hydrated) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "Simulation worker is not initialized." }
    });
    return;
  }

  const engine = hydrated.engine;
  if (isTerminalStatus(engine.getRunStatus())) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: {
        code: "INVALID_STATE",
        message: `Cannot inject live fault in terminal state ${engine.getRunStatus()}`
      }
    });
    return;
  }

  let faultErr: WorkerErrorInfo | undefined;
  try {
    if (engine.getRunStatus() === "IDLE") {
      engine.initialize();
    }
    const action = faultInputToExternalCommand(cmd.fault);
    engine.enqueueLiveCommand(action);

    // When paused, immediately process one step so the operator sees state change at once
    // while recording afterSeq deterministically before that step.
    if (engine.getRunStatus() === "PAUSED") {
      engine.step();
    }
  } catch (err) {
    faultErr = toWorkerErrorInfo(err);
  }

  if (faultErr) {
    postOutbound({ type: "ERROR", requestId, error: faultErr });
    emitTelemetry({ immediate: true, error: faultErr });
    return;
  }

  postOutbound({ type: "ACK", requestId });
  emitTelemetry({ immediate: true });
}

function handleReset(requestId: string): void {
  if (!currentExperiment) {
    postOutbound({
      type: "ERROR",
      requestId,
      error: { code: "INVALID_STATE", message: "No experiment loaded to reset." }
    });
    return;
  }

  clearRunTimer();
  lastSentTraceSeq = 0;
  hydrated = hydrateExperiment(currentExperiment);
  resetPaceAnchor();
  postOutbound({ type: "ACK", requestId });
  emitTelemetry({ immediate: true, traceReset: true });
}

function handleQueryTrace(cmd: Extract<WorkerCommand, { type: "QUERY_TRACE" }>): void {
  if (!hydrated) {
    postOutbound({
      type: "TRACE_QUERY_RESULT",
      requestId: cmd.requestId,
      totalMatched: 0,
      events: [],
      traceTruncated: false,
      evictedCount: 0
    });
    return;
  }

  const matched = hydrated.trace.query(cmd.filter);
  const offset = Math.max(0, cmd.offset ?? 0);
  const limit = cmd.limit !== undefined && cmd.limit > 0 ? cmd.limit : matched.length;
  const slice = matched.slice(offset, offset + limit);

  postOutbound({
    type: "TRACE_QUERY_RESULT",
    requestId: cmd.requestId,
    totalMatched: matched.length,
    events: slice,
    traceTruncated: hydrated.trace.isTruncated,
    evictedCount: hydrated.trace.evictedCount
  });
}

function handleGetCausalChain(cmd: Extract<WorkerCommand, { type: "GET_CAUSAL_CHAIN" }>): void {
  if (!hydrated) {
    postOutbound({
      type: "CAUSAL_CHAIN_RESULT",
      requestId: cmd.requestId,
      targetEvent: null,
      ancestors: [],
      descendants: []
    });
    return;
  }

  const targetEvent = hydrated.trace.getById(cmd.traceId) ?? null;
  const ancestors = targetEvent ? hydrated.trace.getCausalAncestors(cmd.traceId) : [];
  const descendants = targetEvent ? hydrated.trace.getCausalDescendants(cmd.traceId) : [];

  postOutbound({
    type: "CAUSAL_CHAIN_RESULT",
    requestId: cmd.requestId,
    targetEvent,
    ancestors,
    descendants
  });
}

function handleMessage(cmd: WorkerCommand): void {
  switch (cmd.type) {
    case "INIT":
      handleInit(cmd.requestId, cmd.experiment);
      break;
    case "RUN":
      handleRun(cmd.requestId, cmd.playbackSpeed);
      break;
    case "PAUSE":
      handlePause(cmd.requestId);
      break;
    case "STEP":
      handleStep(cmd.requestId);
      break;
    case "SET_SPEED":
      handleSetSpeed(cmd.requestId, cmd.playbackSpeed);
      break;
    case "INJECT_FAULT":
      handleInjectFault(cmd.requestId, cmd);
      break;
    case "RESET":
      handleReset(cmd.requestId);
      break;
    case "QUERY_TRACE":
      handleQueryTrace(cmd);
      break;
    case "GET_CAUSAL_CHAIN":
      handleGetCausalChain(cmd);
      break;
    case "PING":
      postOutbound({
        type: "PONG",
        requestId: cmd.requestId,
        lockdownActive: NETWORK_LOCKDOWN_ACTIVE
      });
      break;
  }
}

self.onmessage = (event: MessageEvent<WorkerCommand>) => {
  const cmd = event.data;
  try {
    handleMessage(cmd);
  } catch (err) {
    const errorInfo = toWorkerErrorInfo(err);
    postOutbound({
      type: "ERROR",
      requestId: cmd?.requestId,
      error: errorInfo
    });
  }
};

// Reference asSimTimeUs cleanly to preserve strict clock types in bundle checks.
export const INITIAL_WORKER_TIME_US = asSimTimeUs(0);
