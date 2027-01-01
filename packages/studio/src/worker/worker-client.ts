import type {
  AutoCheckpointPolicy,
  BranchComparisonReport,
  BranchMutation,
  ComparisonObservationWindow,
  ExperimentBranch,
  ExperimentWorkspaceBundleV2
} from "@paradox/branching";
import type { LiveFaultInput } from "@paradox/faults";
import type { ExperimentDefinitionV1 } from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";
import type {
  CheckpointSummary,
  PlaybackSpeed,
  SimulationTelemetrySnapshot,
  WorkerCommand,
  WorkerErrorInfo,
  WorkerOutboundMessage
} from "../types/worker-protocol.js";

export interface SimulationWorkerClientOptions {
  readonly workerFactory?: () => Worker;
  readonly commandTimeoutMs?: number;
  readonly heartbeatIntervalMs?: number;
  readonly heartbeatTimeoutMs?: number;
  readonly onTelemetry?: (snapshot: SimulationTelemetrySnapshot, immediate: boolean) => void;
  readonly onError?: (error: WorkerErrorInfo) => void;
  readonly onWatchdogAbort?: (message: string) => void;
}

export interface CausalChainResult {
  readonly targetEvent: TraceEvent | null;
  readonly ancestors: readonly TraceEvent[];
  readonly descendants: readonly TraceEvent[];
}

export interface TraceQueryResult {
  readonly totalMatched: number;
  readonly events: readonly TraceEvent[];
  readonly traceTruncated: boolean;
  readonly evictedCount: number;
}

interface PendingRequest {
  readonly command: WorkerCommand;
  readonly resolve: (msg: WorkerOutboundMessage) => void;
  readonly reject: (err: Error) => void;
  readonly onProgress?: ((fraction: number) => void) | undefined;
  timerId: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 2_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 6_000;
const MAX_CONSECUTIVE_CRASH_RESTARTS = 3;

function isRecordMessage(value: unknown): value is WorkerOutboundMessage {
  return Boolean(
    value &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof (value as { type?: unknown }).type === "string"
  );
}

function defaultWorkerFactory(): Worker {
  return new Worker(new URL("./simulation.worker.ts", import.meta.url), {
    type: "module",
    name: "paradox-simulation-worker"
  });
}

/**
 * Typed RPC client and liveness watchdog managing the dedicated PARADOX simulation worker.
 */
export class SimulationWorkerClient {
  private readonly workerFactory: () => Worker;
  private readonly commandTimeoutMs: number;
  private readonly heartbeatIntervalMs: number;
  private readonly heartbeatTimeoutMs: number;
  private readonly onTelemetry: ((snapshot: SimulationTelemetrySnapshot, immediate: boolean) => void) | undefined;
  private readonly onError: ((error: WorkerErrorInfo) => void) | undefined;
  private readonly onWatchdogAbort: ((message: string) => void) | undefined;

  private worker: Worker | null = null;
  private workerGeneration = 0;
  private consecutiveCrashRestarts = 0;
  private nextRequestSeq = 1;
  private readonly pending = new Map<string, PendingRequest>();
  private heartbeatTimerId: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimeoutId: ReturnType<typeof setTimeout> | null = null;
  private disposed = false;
  private lastKnownRunning = false;

  public constructor(options: SimulationWorkerClientOptions = {}) {
    this.workerFactory = options.workerFactory ?? defaultWorkerFactory;
    this.commandTimeoutMs = options.commandTimeoutMs ?? DEFAULT_COMMAND_TIMEOUT_MS;
    this.heartbeatIntervalMs = options.heartbeatIntervalMs ?? DEFAULT_HEARTBEAT_INTERVAL_MS;
    this.heartbeatTimeoutMs = options.heartbeatTimeoutMs ?? DEFAULT_HEARTBEAT_TIMEOUT_MS;
    this.onTelemetry = options.onTelemetry;
    this.onError = options.onError;
    this.onWatchdogAbort = options.onWatchdogAbort;
  }

  public initExperiment(experiment: ExperimentDefinitionV1): Promise<void> {
    return this.sendAckCommand({ type: "INIT", requestId: this.nextId(), experiment });
  }

  public run(playbackSpeed: PlaybackSpeed): Promise<void> {
    this.lastKnownRunning = true;
    this.startHeartbeat();
    return this.sendAckCommand({ type: "RUN", requestId: this.nextId(), playbackSpeed });
  }

  public pause(): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({ type: "PAUSE", requestId: this.nextId() });
  }

  public step(): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({ type: "STEP", requestId: this.nextId() });
  }

  public setSpeed(playbackSpeed: PlaybackSpeed): Promise<void> {
    return this.sendAckCommand({ type: "SET_SPEED", requestId: this.nextId(), playbackSpeed });
  }

  public injectFault(fault: LiveFaultInput): Promise<void> {
    return this.sendAckCommand({ type: "INJECT_FAULT", requestId: this.nextId(), fault });
  }

  public reset(): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({ type: "RESET", requestId: this.nextId() });
  }

  public async ping(): Promise<boolean> {
    const res = await this.sendCommand({ type: "PING", requestId: this.nextId() });
    if (res.type === "PONG") {
      return res.lockdownActive;
    }
    return false;
  }

  public async queryTrace(filter: TraceFilter, offset?: number, limit?: number): Promise<TraceQueryResult> {
    const res = await this.sendCommand({
      type: "QUERY_TRACE",
      requestId: this.nextId(),
      filter,
      offset,
      limit
    });
    if (res.type === "TRACE_QUERY_RESULT") {
      return {
        totalMatched: res.totalMatched,
        events: res.events,
        traceTruncated: res.traceTruncated,
        evictedCount: res.evictedCount
      };
    }
    throw new Error(`Unexpected response to QUERY_TRACE: ${res.type}`);
  }

  public async getCausalChain(traceId: string): Promise<CausalChainResult> {
    const res = await this.sendCommand({
      type: "GET_CAUSAL_CHAIN",
      requestId: this.nextId(),
      traceId
    });
    if (res.type === "CAUSAL_CHAIN_RESULT") {
      return {
        targetEvent: res.targetEvent,
        ancestors: res.ancestors,
        descendants: res.descendants
      };
    }
    throw new Error(`Unexpected response to GET_CAUSAL_CHAIN: ${res.type}`);
  }

  public setAutoCheckpointPolicy(policy: AutoCheckpointPolicy): Promise<void> {
    return this.sendAckCommand({
      type: "SET_AUTO_CHECKPOINT_POLICY",
      requestId: this.nextId(),
      policy
    });
  }

  public async captureCheckpoint(options?: {
    readonly label?: string | undefined;
    readonly pinned?: boolean | undefined;
    readonly createdAtIso?: string | undefined;
  }): Promise<CheckpointSummary> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    const res = await this.sendCommand({
      type: "CAPTURE_CHECKPOINT",
      requestId: this.nextId(),
      label: options?.label,
      pinned: options?.pinned,
      createdAtIso: options?.createdAtIso
    });
    if (res.type === "CHECKPOINT_CAPTURED") {
      return res.checkpoint;
    }
    throw new Error(`Unexpected response to CAPTURE_CHECKPOINT: ${res.type}`);
  }

  public setCheckpointPinned(checkpointId: string, pinned: boolean): Promise<void> {
    return this.sendAckCommand({
      type: "SET_CHECKPOINT_PINNED",
      requestId: this.nextId(),
      checkpointId,
      pinned
    });
  }

  public deleteCheckpoint(checkpointId: string, cascade?: boolean): Promise<void> {
    return this.sendAckCommand({
      type: "DELETE_CHECKPOINT",
      requestId: this.nextId(),
      checkpointId,
      cascade
    });
  }

  public restoreCheckpoint(checkpointId: string): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({
      type: "RESTORE_CHECKPOINT",
      requestId: this.nextId(),
      checkpointId
    });
  }

  public async forkAndMutateBranch(input: {
    readonly parentCheckpointId: string;
    readonly name: string;
    readonly mutations: readonly BranchMutation[];
    readonly nowIso?: string | undefined;
  }): Promise<{ readonly branch: ExperimentBranch; readonly baseCheckpoint: CheckpointSummary }> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    const res = await this.sendCommand({
      type: "FORK_AND_MUTATE_BRANCH",
      requestId: this.nextId(),
      parentCheckpointId: input.parentCheckpointId,
      name: input.name,
      mutations: input.mutations,
      nowIso: input.nowIso
    });
    if (res.type === "BRANCH_FORKED") {
      return {
        branch: res.branch,
        baseCheckpoint: res.baseCheckpoint
      };
    }
    throw new Error(`Unexpected response to FORK_AND_MUTATE_BRANCH: ${res.type}`);
  }

  public switchBranch(branchId: string): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({
      type: "SWITCH_BRANCH",
      requestId: this.nextId(),
      branchId
    });
  }

  public deleteBranch(branchId: string, cascade?: boolean): Promise<void> {
    return this.sendAckCommand({
      type: "DELETE_BRANCH",
      requestId: this.nextId(),
      branchId,
      cascade
    });
  }

  public async compareBranches(input: {
    readonly branchIdA: string;
    readonly branchIdB: string;
    readonly windowMode: ComparisonObservationWindow;
    readonly onProgress?: (fraction: number) => void;
  }): Promise<BranchComparisonReport> {
    const res = await this.sendCommand(
      {
        type: "COMPARE_BRANCHES",
        requestId: this.nextId(),
        branchIdA: input.branchIdA,
        branchIdB: input.branchIdB,
        windowMode: input.windowMode
      },
      input.onProgress
    );
    if (res.type === "COMPARE_RESULT") {
      return res.report;
    }
    throw new Error(`Unexpected response to COMPARE_BRANCHES: ${res.type}`);
  }

  public async exportWorkspaceBundle(exportedAtIso?: string): Promise<ExperimentWorkspaceBundleV2> {
    const res = await this.sendCommand({
      type: "EXPORT_WORKSPACE_BUNDLE",
      requestId: this.nextId(),
      exportedAtIso
    });
    if (res.type === "WORKSPACE_BUNDLE_EXPORTED") {
      return res.bundle;
    }
    throw new Error(`Unexpected response to EXPORT_WORKSPACE_BUNDLE: ${res.type}`);
  }

  public loadWorkspaceBundle(bundle: ExperimentWorkspaceBundleV2, activeBranchId?: string): Promise<void> {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    return this.sendAckCommand({
      type: "LOAD_WORKSPACE_BUNDLE",
      requestId: this.nextId(),
      bundle,
      activeBranchId
    });
  }

  public async exportBranchExperiment(branchId: string): Promise<ExperimentDefinitionV1> {
    const res = await this.sendCommand({
      type: "EXPORT_BRANCH_EXPERIMENT",
      requestId: this.nextId(),
      branchId
    });
    if (res.type === "BRANCH_EXPERIMENT_EXPORTED") {
      return res.experiment;
    }
    throw new Error(`Unexpected response to EXPORT_BRANCH_EXPERIMENT: ${res.type}`);
  }

  /**
   * Hard-terminates a stalled/frozen worker and spins up a fresh idle instance on next command.
   * Note: Unsaved in-memory simulation state cannot be automatically recovered across worker termination.
   */
  public abortAndRestart(reason: string): void {
    this.workerGeneration += 1;
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    this.rejectAllPending(new Error(reason));
    this.detachAndTerminateWorker();
    this.onWatchdogAbort?.(reason);
  }

  public dispose(): void {
    this.disposed = true;
    this.workerGeneration += 1;
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    this.rejectAllPending(new Error("SimulationWorkerClient disposed"));
    this.detachAndTerminateWorker();
  }

  private detachAndTerminateWorker(): void {
    if (!this.worker) return;
    const w = this.worker;
    this.worker = null;
    w.onmessage = null;
    w.onmessageerror = null;
    w.onerror = null;
    try {
      w.terminate();
    } catch {
      // ignore termination failure during cleanup
    }
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error("SimulationWorkerClient has been disposed");
    }
    if (this.worker) {
      return this.worker;
    }
    if (this.consecutiveCrashRestarts >= MAX_CONSECUTIVE_CRASH_RESTARTS) {
      throw new Error(
        `WORKER_RESTART_LIMIT_REACHED: Simulation worker crashed ${String(this.consecutiveCrashRestarts)} consecutive times. Reload Studio or click Reset View; unsaved in-memory history is not automatically restored.`
      );
    }

    const gen = ++this.workerGeneration;
    const worker = this.workerFactory();
    worker.onmessage = (event: MessageEvent<unknown>) => {
      if (this.disposed || gen !== this.workerGeneration) {
        return;
      }
      if (!isRecordMessage(event.data)) {
        this.onError?.({
          code: "INVALID_WORKER_MESSAGE",
          message: "Ignored malformed message from simulation worker."
        });
        return;
      }
      this.handleWorkerMessage(event.data);
    };
    worker.onmessageerror = () => {
      if (this.disposed || gen !== this.workerGeneration) {
        return;
      }
      this.consecutiveCrashRestarts += 1;
      const msg = "Simulation worker message deserialization failed; unsaved in-memory history was not automatically recovered.";
      this.onError?.({ code: "WORKER_MESSAGE_ERROR", message: msg });
      this.abortAndRestart(`ABORTED_SAFETY_TIMEOUT: ${msg}`);
    };
    worker.onerror = (event: ErrorEvent) => {
      if (this.disposed || gen !== this.workerGeneration) {
        return;
      }
      this.consecutiveCrashRestarts += 1;
      const msg = event.message || "Unhandled worker error";
      const fullMsg = `${msg} (unsaved in-memory history was not automatically recovered)`;
      this.onError?.({ code: "WORKER_CRASH", message: fullMsg });
      this.abortAndRestart(`ABORTED_SAFETY_TIMEOUT: Worker error (${fullMsg})`);
    };
    this.worker = worker;
    return worker;
  }

  private nextId(): string {
    const seq = this.nextRequestSeq++;
    return `req-${String(seq)}`;
  }

  private async sendAckCommand(command: WorkerCommand): Promise<void> {
    const res = await this.sendCommand(command);
    if (res.type === "ERROR") {
      throw new Error(`${res.error.code}: ${res.error.message}`);
    }
  }

  private createTimeoutForRequest(requestId: string, commandType: string, reject: (err: Error) => void): ReturnType<typeof setTimeout> {
    return setTimeout(() => {
      this.pending.delete(requestId);
      const msg = `Worker watchdog expired after ${String(this.commandTimeoutMs)} ms on ${commandType}`;
      this.abortAndRestart(msg);
      reject(new Error(msg));
    }, this.commandTimeoutMs);
  }

  private sendCommand(
    command: WorkerCommand,
    onProgress?: (fraction: number) => void
  ): Promise<WorkerOutboundMessage> {
    let worker: Worker;
    try {
      worker = this.ensureWorker();
    } catch (err) {
      return Promise.reject(err instanceof Error ? err : new Error(String(err)));
    }
    return new Promise((resolve, reject) => {
      const timerId = this.createTimeoutForRequest(command.requestId, command.type, reject);
      this.pending.set(command.requestId, { command, resolve, reject, onProgress, timerId });
      try {
        worker.postMessage(command);
      } catch (err) {
        clearTimeout(timerId);
        this.pending.delete(command.requestId);
        reject(
          new Error(
            `WORKER_POST_FAILED: ${err instanceof Error ? err.message : String(err)}`
          )
        );
      }
    });
  }

  private handleWorkerMessage(msg: WorkerOutboundMessage): void {
    if (msg.type === "TELEMETRY") {
      this.consecutiveCrashRestarts = 0;
      this.clearHeartbeatTimeout();
      if (msg.snapshot.runStatus !== "RUNNING") {
        this.lastKnownRunning = false;
        this.stopHeartbeat();
      }
      this.onTelemetry?.(msg.snapshot, msg.immediate);
      return;
    }

    if (msg.type === "COMPARE_PROGRESS") {
      const req = this.pending.get(msg.requestId);
      if (req) {
        clearTimeout(req.timerId);
        req.timerId = this.createTimeoutForRequest(req.command.requestId, req.command.type, req.reject);
        req.onProgress?.(msg.progressFraction);
      }
      return;
    }

    if (msg.type === "ERROR") {
      this.onError?.(msg.error);
      if (msg.requestId) {
        const req = this.pending.get(msg.requestId);
        if (req) {
          clearTimeout(req.timerId);
          this.pending.delete(msg.requestId);
          req.reject(new Error(`${msg.error.code}: ${msg.error.message}`));
        }
      }
      return;
    }

    const requestId = "requestId" in msg ? msg.requestId : undefined;
    if (msg.type === "PONG" || msg.type === "ACK") {
      this.consecutiveCrashRestarts = 0;
    }
    if (msg.type === "PONG") {
      this.clearHeartbeatTimeout();
    }
    if (requestId) {
      const req = this.pending.get(requestId);
      if (req) {
        clearTimeout(req.timerId);
        this.pending.delete(requestId);
        req.resolve(msg);
      }
    }
  }

  private startHeartbeat(): void {
    this.stopHeartbeat();
    this.heartbeatTimerId = setInterval(() => {
      if (!this.lastKnownRunning || !this.worker) {
        return;
      }
      if (this.heartbeatTimeoutId === null) {
        this.heartbeatTimeoutId = setTimeout(() => {
          this.abortAndRestart("ABORTED_SAFETY_TIMEOUT: Simulation worker missed heartbeat timeout.");
        }, this.heartbeatTimeoutMs);
      }
      try {
        this.worker.postMessage({ type: "PING", requestId: this.nextId() } satisfies WorkerCommand);
      } catch (err) {
        this.onError?.({
          code: "WORKER_POST_FAILED",
          message: err instanceof Error ? err.message : String(err)
        });
        this.abortAndRestart("ABORTED_SAFETY_TIMEOUT: Failed sending heartbeat PING to simulation worker.");
      }
    }, this.heartbeatIntervalMs);
  }

  private clearHeartbeatTimeout(): void {
    if (this.heartbeatTimeoutId !== null) {
      clearTimeout(this.heartbeatTimeoutId);
      this.heartbeatTimeoutId = null;
    }
  }

  private stopHeartbeat(): void {
    this.clearHeartbeatTimeout();
    if (this.heartbeatTimerId !== null) {
      clearInterval(this.heartbeatTimerId);
      this.heartbeatTimerId = null;
    }
  }

  private rejectAllPending(err: Error): void {
    for (const req of this.pending.values()) {
      clearTimeout(req.timerId);
      req.reject(err);
    }
    this.pending.clear();
  }
}
