import type { LiveFaultInput } from "@paradox/faults";
import type { ExperimentDefinitionV1 } from "@paradox/schema";
import type { TraceEvent, TraceFilter } from "@paradox/trace";
import type {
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
  readonly resolve: (msg: WorkerOutboundMessage) => void;
  readonly reject: (err: Error) => void;
  readonly timerId: ReturnType<typeof setTimeout>;
}

const DEFAULT_COMMAND_TIMEOUT_MS = 10_000;
const DEFAULT_HEARTBEAT_INTERVAL_MS = 2_000;
const DEFAULT_HEARTBEAT_TIMEOUT_MS = 6_000;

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

  /**
   * Hard-terminates a stalled/frozen worker and spins up a fresh idle instance on next command.
   */
  public abortAndRestart(reason: string): void {
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    this.rejectAllPending(new Error(reason));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
    this.onWatchdogAbort?.(reason);
  }

  public dispose(): void {
    this.disposed = true;
    this.lastKnownRunning = false;
    this.stopHeartbeat();
    this.rejectAllPending(new Error("SimulationWorkerClient disposed"));
    if (this.worker) {
      this.worker.terminate();
      this.worker = null;
    }
  }

  private ensureWorker(): Worker {
    if (this.disposed) {
      throw new Error("SimulationWorkerClient has been disposed");
    }
    if (this.worker) {
      return this.worker;
    }

    const worker = this.workerFactory();
    worker.onmessage = (event: MessageEvent<WorkerOutboundMessage>) => {
      this.handleWorkerMessage(event.data);
    };
    worker.onerror = (event: ErrorEvent) => {
      const msg = event.message || "Unhandled worker error";
      this.onError?.({ code: "WORKER_CRASH", message: msg });
      this.abortAndRestart(`ABORTED_SAFETY_TIMEOUT: Worker error (${msg})`);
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

  private sendCommand(command: WorkerCommand): Promise<WorkerOutboundMessage> {
    const worker = this.ensureWorker();
    return new Promise((resolve, reject) => {
      const timerId = setTimeout(() => {
        this.pending.delete(command.requestId);
        const msg = `Worker watchdog expired after ${String(this.commandTimeoutMs)} ms on ${command.type}`;
        this.abortAndRestart(msg);
        reject(new Error(msg));
      }, this.commandTimeoutMs);

      this.pending.set(command.requestId, { resolve, reject, timerId });
      worker.postMessage(command);
    });
  }

  private handleWorkerMessage(msg: WorkerOutboundMessage): void {
    if (msg.type === "TELEMETRY") {
      this.clearHeartbeatTimeout();
      if (msg.snapshot.runStatus !== "RUNNING") {
        this.lastKnownRunning = false;
        this.stopHeartbeat();
      }
      this.onTelemetry?.(msg.snapshot, msg.immediate);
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
    if (this.heartbeatIntervalMs <= 0) return;

    this.heartbeatTimerId = setInterval(() => {
      if (!this.lastKnownRunning || !this.worker || this.disposed) {
        this.stopHeartbeat();
        return;
      }
      if (this.heartbeatTimeoutId !== null) {
        return;
      }
      this.heartbeatTimeoutId = setTimeout(() => {
        this.abortAndRestart(
          `Worker unresponsive for ${String(this.heartbeatTimeoutMs)} ms; terminated for UI safety.`
        );
      }, this.heartbeatTimeoutMs);

      this.worker.postMessage({ type: "PING", requestId: this.nextId() } satisfies WorkerCommand);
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
    for (const [id, req] of this.pending.entries()) {
      clearTimeout(req.timerId);
      this.pending.delete(id);
      req.reject(err);
    }
  }
}
