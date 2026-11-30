import { canonicalStringify, sha256Hex } from "./canonical.js";
import { asSimTimeUs, MIN_VIRTUAL_TIME_US, type SimTimeUs } from "./clock.js";
import { ParadoxError } from "./errors.js";
import { IndexedEventMinHeap } from "./event-queue.js";
import { PrngRegistry, type Sfc32Prng } from "./prng.js";
import {
  DEFAULT_RESOURCE_LIMITS,
  EventPriority,
  HARD_RESOURCE_CEILINGS,
  type ExternalCommandAction,
  type MetricsHook,
  type RecordedCommand,
  type ResourceLimits,
  type RunStatus,
  type ScheduleEventInput,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent,
  type SimulationSnapshot,
  type TerminationCondition,
  type TraceEventInput,
  type TraceRecorder
} from "./types.js";

export interface SimulationEngineConfig {
  readonly engineVersion: string;
  readonly experimentSchemaVersion: string;
  readonly masterSeed: string | number;
  readonly limits?: Partial<ResourceLimits>;
  readonly termination?: TerminationCondition;
  readonly recordedCommands?: readonly RecordedCommand[];
  readonly traceRecorder?: TraceRecorder;
  readonly metricsHook?: MetricsHook;
}

export interface StepResult {
  readonly executed: boolean;
  readonly status: RunStatus;
  readonly event: SimulationEvent | null;
}

export interface BatchResult {
  readonly stepsExecuted: number;
  readonly status: RunStatus;
  readonly yieldedReason: "SLICE_BUDGET" | "TERMINATED" | "PAUSED";
}

export interface RunOutcome {
  readonly status: RunStatus;
  readonly virtualTimeUs: SimTimeUs;
  readonly eventsProcessed: number;
  readonly canonicalStateHash: string;
  readonly error?: ParadoxError;
}

const EXTERNAL_COMMAND_KIND = "paradox.external_command";

function resolveLimits(partial?: Partial<ResourceLimits>): ResourceLimits {
  const merged: ResourceLimits = {
    maxNodes: partial?.maxNodes ?? DEFAULT_RESOURCE_LIMITS.maxNodes,
    maxLinks: partial?.maxLinks ?? DEFAULT_RESOURCE_LIMITS.maxLinks,
    maxVirtualTimeUs: partial?.maxVirtualTimeUs ?? DEFAULT_RESOURCE_LIMITS.maxVirtualTimeUs,
    maxPendingEvents: partial?.maxPendingEvents ?? DEFAULT_RESOURCE_LIMITS.maxPendingEvents,
    maxSimulationEvents: partial?.maxSimulationEvents ?? DEFAULT_RESOURCE_LIMITS.maxSimulationEvents,
    maxSameTimestampEvents:
      partial?.maxSameTimestampEvents ?? DEFAULT_RESOURCE_LIMITS.maxSameTimestampEvents,
    maxQueueDepthPerComponent:
      partial?.maxQueueDepthPerComponent ?? DEFAULT_RESOURCE_LIMITS.maxQueueDepthPerComponent,
    maxTraceEvents: partial?.maxTraceEvents ?? DEFAULT_RESOURCE_LIMITS.maxTraceEvents,
    maxTrackedRequestLatencies:
      partial?.maxTrackedRequestLatencies ?? DEFAULT_RESOURCE_LIMITS.maxTrackedRequestLatencies
  };

  for (const key of Object.keys(HARD_RESOURCE_CEILINGS) as (keyof ResourceLimits)[]) {
    const value = merged[key];
    const ceiling = HARD_RESOURCE_CEILINGS[key];
    if (!Number.isSafeInteger(value) || value < 1 || value > ceiling) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Limit ${key}=${String(value)} must be within [1, ${String(ceiling)}]`,
        { limit: key, value, ceiling }
      );
    }
  }
  return merged;
}

/**
 * Deterministic discrete-event simulation kernel.
 */
export class SimulationEngine {
  public readonly engineVersion: string;
  public readonly experimentSchemaVersion: string;
  public readonly masterSeed: string | number;
  public readonly limits: ResourceLimits;
  public readonly termination: TerminationCondition;

  private readonly components = new Map<string, SimulationComponent>();
  private readonly componentOrder: string[] = [];
  private readonly heap: IndexedEventMinHeap;
  private readonly prngRegistry: PrngRegistry;
  private readonly traceRecorder: TraceRecorder | undefined;
  private readonly metricsHook: MetricsHook | undefined;

  private virtualTimeUs: SimTimeUs = MIN_VIRTUAL_TIME_US;
  private lastProcessedSeq = 0;
  private nextEventSeq = 1;
  private nextEntitySeq = 1;
  private nextCommandSeq = 1;
  private eventsProcessed = 0;
  private sameTimestampEventCount = 0;
  private runStatus: RunStatus = "IDLE";
  private initialized = false;
  private currentEventId: string | null = null;
  private currentCausalParentEventId: string | null = null;
  private currentSeq = 0;
  private lastError: ParadoxError | undefined;

  private recordedCommands: RecordedCommand[] = [];
  private replayCursor = 0;

  public constructor(config: SimulationEngineConfig) {
    this.engineVersion = config.engineVersion;
    this.experimentSchemaVersion = config.experimentSchemaVersion;
    this.masterSeed = config.masterSeed;
    this.limits = resolveLimits(config.limits);
    this.termination = config.termination ?? {};
    if (
      this.termination.maxVirtualTimeUs !== undefined &&
      this.termination.maxVirtualTimeUs > this.limits.maxVirtualTimeUs
    ) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Termination maxVirtualTimeUs (${String(this.termination.maxVirtualTimeUs)}) exceeds limit (${String(this.limits.maxVirtualTimeUs)})`
      );
    }
    this.heap = new IndexedEventMinHeap(this.limits.maxPendingEvents);
    this.prngRegistry = new PrngRegistry(this.masterSeed);
    this.traceRecorder = config.traceRecorder;
    this.metricsHook = config.metricsHook;
    if (config.recordedCommands && config.recordedCommands.length > 0) {
      this.recordedCommands = [...config.recordedCommands].sort(
        (a, b) => a.afterSeq - b.afterSeq || a.commandSeq - b.commandSeq
      );
      const maxSeq = this.recordedCommands.reduce((m, c) => Math.max(m, c.commandSeq), 0);
      this.nextCommandSeq = maxSeq + 1;
    }
  }

  public registerComponent(component: SimulationComponent): void {
    if (this.initialized) {
      throw new ParadoxError("INVALID_STATE", "Cannot register components after engine initialization");
    }
    if (this.components.has(component.id)) {
      throw new ParadoxError("INVALID_TOPOLOGY", `Duplicate component id: ${component.id}`);
    }
    if (this.components.size >= this.limits.maxNodes + this.limits.maxLinks) {
      throw new ParadoxError("RESOURCE_LIMIT_EXCEEDED", "Exceeded maximum registered entity count");
    }
    this.components.set(component.id, component);
    this.componentOrder.push(component.id);
  }

  public getComponent(componentId: string): SimulationComponent | undefined {
    return this.components.get(componentId);
  }

  public getVirtualTimeUs(): SimTimeUs {
    return this.virtualTimeUs;
  }

  public getRunStatus(): RunStatus {
    return this.runStatus;
  }

  public getEventsProcessed(): number {
    return this.eventsProcessed;
  }

  public getPendingEventsCount(): number {
    return this.heap.size;
  }

  public getLastProcessedSeq(): number {
    return this.lastProcessedSeq;
  }

  public getRecordedCommands(): readonly RecordedCommand[] {
    return this.recordedCommands;
  }

  public getLastError(): ParadoxError | undefined {
    return this.lastError;
  }

  public initialize(): void {
    if (this.initialized) {
      throw new ParadoxError("INVALID_STATE", "SimulationEngine is already initialized");
    }
    this.initialized = true;
    this.runStatus = "PAUSED";
    const ctx = this.createContext();
    for (const id of this.componentOrder) {
      const comp = this.components.get(id)!;
      comp.init(ctx);
    }
    this.flushReplayCommandsForCurrentSeq();
    this.evaluateTerminationPrePop();
  }

  /**
   * Records and schedules a live external command at the current exact (virtualTimeUs, lastProcessedSeq) boundary.
   */
  public enqueueLiveCommand(action: ExternalCommandAction): RecordedCommand {
    if (!this.initialized) {
      throw new ParadoxError("INVALID_STATE", "Cannot enqueue live command before initialize()");
    }
    if (this.isTerminalStatus(this.runStatus)) {
      throw new ParadoxError("INVALID_STATE", `Cannot enqueue live command while status is ${this.runStatus}`);
    }
    const command: RecordedCommand = {
      commandSeq: this.nextCommandSeq++,
      atTimeUs: this.virtualTimeUs,
      afterSeq: this.lastProcessedSeq,
      action
    };
    this.recordedCommands.push(command);
    this.replayCursor = this.recordedCommands.length;
    this.scheduleExternalCommandEvent(command);
    return command;
  }

  public pause(): void {
    if (!this.isTerminalStatus(this.runStatus) && this.runStatus !== "IDLE") {
      this.runStatus = "PAUSED";
    }
  }

  public markRunning(): void {
    if (!this.initialized) {
      this.initialize();
    }
    if (!this.isTerminalStatus(this.runStatus)) {
      this.runStatus = "RUNNING";
    }
  }

  /**
   * Nondeterministic cancellation due to runtime watchdog or explicit user abort.
   */
  public abortNonDeterministic(
    reason: "ABORTED_SAFETY_TIMEOUT" | "ABORTED_USER_CANCEL",
    message?: string
  ): void {
    this.runStatus = reason;
    this.lastError = new ParadoxError(
      "WORKER_SAFETY_ABORT",
      message ?? `Simulation aborted non-deterministically (${reason})`
    );
  }

  public step(): StepResult {
    if (!this.initialized) {
      this.initialize();
    }
    if (this.isTerminalStatus(this.runStatus)) {
      return { executed: false, status: this.runStatus, event: null };
    }
    if (this.evaluateTerminationPrePop()) {
      return { executed: false, status: this.runStatus, event: null };
    }

    const nextPeek = this.heap.peekMin();
    if (!nextPeek) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return { executed: false, status: this.runStatus, event: null };
    }

    if (
      this.termination.maxVirtualTimeUs !== undefined &&
      nextPeek.timestampUs > this.termination.maxVirtualTimeUs
    ) {
      this.virtualTimeUs = this.termination.maxVirtualTimeUs;
      this.metricsHook?.sample?.(this.virtualTimeUs);
      this.runStatus = "COMPLETED_BY_CONDITION";
      return { executed: false, status: this.runStatus, event: null };
    }

    if (this.eventsProcessed >= this.limits.maxSimulationEvents) {
      const err = new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Processed events reached limit (${String(this.limits.maxSimulationEvents)})`,
        { maxSimulationEvents: this.limits.maxSimulationEvents }
      );
      this.runStatus = "ABORTED_LIMIT_EXCEEDED";
      this.lastError = err;
      throw err;
    }

    const event = this.heap.popMin()!;
    if (event.timestampUs === this.virtualTimeUs) {
      this.sameTimestampEventCount += 1;
    } else {
      this.sameTimestampEventCount = 1;
    }

    if (this.sameTimestampEventCount > this.limits.maxSameTimestampEvents) {
      const err = new ParadoxError(
        "ZERO_TIME_CYCLE_LIMIT_EXCEEDED",
        `Exceeded ${String(this.limits.maxSameTimestampEvents)} consecutive events at virtualTimeUs=${String(event.timestampUs)}`,
        {
          virtualTimeUs: event.timestampUs,
          seq: event.seq,
          maxSameTimestampEvents: this.limits.maxSameTimestampEvents
        }
      );
      this.runStatus = "ABORTED_LIMIT_EXCEEDED";
      this.lastError = err;
      throw err;
    }

    this.virtualTimeUs = event.timestampUs;
    this.currentEventId = event.eventId;
    this.currentCausalParentEventId = event.causalParentEventId;
    this.currentSeq = event.seq;

    const ctx = this.createContext();
    try {
      if (event.kind === EXTERNAL_COMMAND_KIND) {
        const command = event.payload as RecordedCommand;
        const target = this.components.get(command.action.targetId);
        if (!target || !target.onExternalCommand) {
          throw new ParadoxError(
            "UNKNOWN_COMPONENT",
            `External command targeted unsupported or missing component: ${command.action.targetId}`,
            { command }
          );
        }
        target.onExternalCommand(command, ctx);
      } else {
        const target = this.components.get(event.targetComponentId);
        if (!target) {
          throw new ParadoxError("UNKNOWN_COMPONENT", `Unknown target component: ${event.targetComponentId}`, {
            eventId: event.eventId,
            kind: event.kind
          });
        }
        target.onEvent(event, ctx);
      }
    } finally {
      this.currentEventId = null;
      this.currentCausalParentEventId = null;
      this.currentSeq = 0;
    }

    this.lastProcessedSeq = event.seq;
    this.eventsProcessed += 1;
    this.flushReplayCommandsForCurrentSeq();
    this.evaluateTerminationPostStep();

    return {
      executed: true,
      status: this.runStatus,
      event
    };
  }

  /**
   * Executes discrete steps cooperatively within an optional wall-clock slice budget (only evaluated between steps).
   */
  public stepBatch(options: {
    readonly maxEvents?: number;
    readonly maxWallClockMs?: number;
    readonly nowMs?: () => number;
  }): BatchResult {
    if (!this.initialized) {
      this.initialize();
    }
    if (this.runStatus === "PAUSED" || this.runStatus === "IDLE") {
      this.runStatus = "RUNNING";
    }
    const maxEvents = options.maxEvents ?? Number.MAX_SAFE_INTEGER;
    const maxWallClockMs = options.maxWallClockMs ?? Number.POSITIVE_INFINITY;
    const nowFn = options.nowMs;
    const startMs = nowFn ? nowFn() : 0;
    let stepsExecuted = 0;

    while (stepsExecuted < maxEvents && this.runStatus === "RUNNING") {
      if (nowFn && stepsExecuted > 0 && nowFn() - startMs >= maxWallClockMs) {
        return { stepsExecuted, status: this.runStatus, yieldedReason: "SLICE_BUDGET" };
      }
      const res = this.step();
      if (!res.executed) {
        return {
          stepsExecuted,
          status: this.runStatus,
          yieldedReason: this.isTerminalStatus(this.runStatus) ? "TERMINATED" : "PAUSED"
        };
      }
      stepsExecuted += 1;
    }

    return {
      stepsExecuted,
      status: this.runStatus,
      yieldedReason: this.isTerminalStatus(this.runStatus) ? "TERMINATED" : "SLICE_BUDGET"
    };
  }

  public runToCompletion(): RunOutcome {
    if (!this.initialized) {
      this.initialize();
    }
    if (!this.isTerminalStatus(this.runStatus)) {
      this.runStatus = "RUNNING";
    }
    try {
      while (this.runStatus === "RUNNING") {
        const res = this.step();
        if (!res.executed) {
          break;
        }
      }
    } catch (error) {
      if (error instanceof ParadoxError) {
        return {
          status: this.runStatus,
          virtualTimeUs: this.virtualTimeUs,
          eventsProcessed: this.eventsProcessed,
          canonicalStateHash: this.getCanonicalStateHash(),
          error
        };
      }
      throw error;
    }

    return {
      status: this.runStatus,
      virtualTimeUs: this.virtualTimeUs,
      eventsProcessed: this.eventsProcessed,
      canonicalStateHash: this.getCanonicalStateHash()
    };
  }

  public snapshot(): SimulationSnapshot {
    this.metricsHook?.onBeforeSnapshot?.();
    const componentsState: Record<string, unknown> = {};
    for (const id of [...this.componentOrder].sort()) {
      componentsState[id] = this.components.get(id)!.snapshot();
    }
    return {
      snapshotFormatVersion: 1,
      engineVersion: this.engineVersion,
      experimentSchemaVersion: this.experimentSchemaVersion,
      masterSeed: this.masterSeed,
      virtualTimeUs: this.virtualTimeUs,
      lastProcessedSeq: this.lastProcessedSeq,
      nextEventSeq: this.nextEventSeq,
      nextEntitySeq: this.nextEntitySeq,
      nextCommandSeq: this.nextCommandSeq,
      eventsProcessed: this.eventsProcessed,
      sameTimestampEventCount: this.sameTimestampEventCount,
      runStatus: this.runStatus,
      prngStates: this.prngRegistry.snapshot(),
      pendingEvents: this.heap.snapshot(),
      componentsState,
      recordedCommands: this.recordedCommands.map((c) => ({ ...c, action: { ...c.action, params: { ...c.action.params } } })),
      replayCursor: this.replayCursor,
      traceState: this.traceRecorder ? this.traceRecorder.snapshot() : null,
      metricsState: this.metricsHook ? this.metricsHook.snapshot() : null
    };
  }

  public restore(snapshot: SimulationSnapshot): void {
    if (snapshot.snapshotFormatVersion !== 1 || snapshot.engineVersion !== this.engineVersion) {
      throw new ParadoxError(
        "INCOMPATIBLE_SNAPSHOT_VERSION",
        `Snapshot format=${String(snapshot.snapshotFormatVersion)} engine=${snapshot.engineVersion} is incompatible with current engine=${this.engineVersion}`,
        {
          snapshotFormatVersion: snapshot.snapshotFormatVersion,
          snapshotEngineVersion: snapshot.engineVersion,
          currentEngineVersion: this.engineVersion
        }
      );
    }
    this.virtualTimeUs = asSimTimeUs(snapshot.virtualTimeUs);
    this.lastProcessedSeq = snapshot.lastProcessedSeq;
    this.nextEventSeq = snapshot.nextEventSeq;
    this.nextEntitySeq = snapshot.nextEntitySeq;
    this.nextCommandSeq = snapshot.nextCommandSeq;
    this.eventsProcessed = snapshot.eventsProcessed;
    this.sameTimestampEventCount = snapshot.sameTimestampEventCount;
    this.runStatus = snapshot.runStatus;
    this.initialized = true;
    this.lastError = undefined;
    this.prngRegistry.restore(snapshot.prngStates);
    this.heap.restore(snapshot.pendingEvents);
    this.recordedCommands = [...snapshot.recordedCommands];
    this.replayCursor = snapshot.replayCursor;

    for (const id of this.componentOrder) {
      if (!(id in snapshot.componentsState)) {
        throw new ParadoxError("INVALID_STATE", `Snapshot missing state for component: ${id}`);
      }
      this.components.get(id)!.restore(snapshot.componentsState[id]);
    }
    if (this.traceRecorder && snapshot.traceState !== null) {
      this.traceRecorder.restore(snapshot.traceState);
    }
    if (this.metricsHook && snapshot.metricsState !== null) {
      this.metricsHook.restore(snapshot.metricsState);
    }
  }

  public getCanonicalStateHash(): string {
    const snap = this.snapshot();
    return sha256Hex(
      canonicalStringify({
        engineVersion: snap.engineVersion,
        experimentSchemaVersion: snap.experimentSchemaVersion,
        masterSeed: snap.masterSeed,
        virtualTimeUs: snap.virtualTimeUs,
        lastProcessedSeq: snap.lastProcessedSeq,
        nextEventSeq: snap.nextEventSeq,
        nextEntitySeq: snap.nextEntitySeq,
        nextCommandSeq: snap.nextCommandSeq,
        eventsProcessed: snap.eventsProcessed,
        sameTimestampEventCount: snap.sameTimestampEventCount,
        runStatus: snap.runStatus,
        prngStates: snap.prngStates,
        pendingEvents: snap.pendingEvents,
        componentsState: snap.componentsState,
        recordedCommands: snap.recordedCommands,
        replayCursor: snap.replayCursor,
        metricsState: snap.metricsState
      })
    );
  }

  private scheduleEventInternal(input: ScheduleEventInput): string {
    if (input.timestampUs < this.virtualTimeUs) {
      throw new ParadoxError(
        "CAUSAL_TIME_VIOLATION",
        `Cannot schedule ${input.kind} at ${String(input.timestampUs)}us before current virtualTimeUs=${String(this.virtualTimeUs)}us`,
        { timestampUs: input.timestampUs, currentVirtualTimeUs: this.virtualTimeUs, kind: input.kind }
      );
    }
    if (input.timestampUs > this.limits.maxVirtualTimeUs) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Event timestamp ${String(input.timestampUs)}us exceeds limit ${String(this.limits.maxVirtualTimeUs)}us`,
        { timestampUs: input.timestampUs, maxVirtualTimeUs: this.limits.maxVirtualTimeUs }
      );
    }
    const seq = this.nextEventSeq++;
    const eventId = `ev-${String(seq)}`;
    const event: SimulationEvent = {
      eventId,
      seq,
      timestampUs: input.timestampUs,
      priority: input.priority,
      kind: input.kind,
      targetComponentId: input.targetComponentId,
      causalParentEventId: input.causalParentEventId ?? this.currentEventId,
      payload: input.payload ?? null
    };
    this.heap.push(event);
    return eventId;
  }

  private scheduleExternalCommandEvent(command: RecordedCommand): void {
    this.scheduleEventInternal({
      timestampUs: command.atTimeUs,
      priority: EventPriority.EXTERNAL_COMMAND,
      kind: EXTERNAL_COMMAND_KIND,
      targetComponentId: command.action.targetId,
      causalParentEventId: null,
      payload: command
    });
  }

  private flushReplayCommandsForCurrentSeq(): void {
    while (this.replayCursor < this.recordedCommands.length) {
      const cmd = this.recordedCommands[this.replayCursor]!;
      if (cmd.afterSeq > this.lastProcessedSeq) {
        break;
      }
      if (cmd.afterSeq < this.lastProcessedSeq) {
        throw new ParadoxError(
          "INVALID_STATE",
          `Recorded command sequence ${String(cmd.commandSeq)} anchored at afterSeq=${String(cmd.afterSeq)} missed at lastProcessedSeq=${String(this.lastProcessedSeq)}`
        );
      }
      this.replayCursor += 1;
      this.scheduleExternalCommandEvent(cmd);
    }
  }

  private createContext(): SimulationContext {
    return {
      virtualTimeUs: this.virtualTimeUs,
      currentEventId: this.currentEventId,
      currentCausalParentEventId: this.currentCausalParentEventId,
      currentSeq: this.currentSeq,
      schedule: (input) => this.scheduleEventInternal(input),
      cancel: (eventId) => this.heap.cancel(eventId),
      nextEntityId: (prefix) => `${prefix}-${String(this.nextEntitySeq++)}`,
      getPrng: (streamKey): Sfc32Prng => this.prngRegistry.getStream(streamKey),
      emitTrace: (entry) => {
        if (!this.traceRecorder) {
          return;
        }
        const recordInput: TraceEventInput = {
          ...entry,
          eventId: entry.eventId ?? (this.currentEventId ?? `init-${String(this.nextEntitySeq++)}`),
          seq: this.currentSeq,
          virtualTimeUs: this.virtualTimeUs
        };
        this.traceRecorder.record(recordInput);
      },
      dispatchToComponent: (componentId, event) => {
        const comp = this.components.get(componentId);
        if (!comp) {
          throw new ParadoxError("UNKNOWN_COMPONENT", `Unknown dispatch component: ${componentId}`);
        }
        comp.onEvent(event, this.createContext());
      },
      getComponent: (componentId) => this.components.get(componentId)
    };
  }

  private evaluateTerminationPrePop(): boolean {
    if (
      this.termination.maxEventsProcessed !== undefined &&
      this.eventsProcessed >= this.termination.maxEventsProcessed
    ) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return true;
    }
    if (this.hasReachedMaxGeneratedRequests()) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return true;
    }
    if (this.termination.stopWhenIdle && !this.hasActiveWorkPending() && this.areAllComponentsIdle()) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return true;
    }
    return false;
  }

  private evaluateTerminationPostStep(): void {
    if (
      this.termination.maxEventsProcessed !== undefined &&
      this.eventsProcessed >= this.termination.maxEventsProcessed
    ) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return;
    }
    if (this.hasReachedMaxGeneratedRequests()) {
      this.runStatus = "COMPLETED_BY_CONDITION";
      return;
    }
    if (this.termination.stopWhenIdle && !this.hasActiveWorkPending() && this.areAllComponentsIdle()) {
      this.runStatus = "COMPLETED_BY_CONDITION";
    }
  }

  private hasActiveWorkPending(): boolean {
    return this.heap.some(
      (ev) =>
        ev.priority !== EventPriority.LIFECYCLE_HEALTHCHECK &&
        ev.priority !== EventPriority.METRICS_SAMPLE
    );
  }

  private hasReachedMaxGeneratedRequests(): boolean {
    if (this.termination.maxGeneratedRequests === undefined) {
      return false;
    }
    let total = 0;
    for (const id of this.componentOrder) {
      const comp = this.components.get(id)!;
      if (comp.getGeneratedRequestsCount) {
        total += comp.getGeneratedRequestsCount();
      }
    }
    return total >= this.termination.maxGeneratedRequests && this.areAllComponentsIdle();
  }

  private areAllComponentsIdle(): boolean {
    for (const id of this.componentOrder) {
      const comp = this.components.get(id)!;
      if (comp.isIdle && !comp.isIdle()) {
        return false;
      }
    }
    return true;
  }

  private isTerminalStatus(status: RunStatus): boolean {
    return (
      status === "COMPLETED_BY_CONDITION" ||
      status === "ABORTED_LIMIT_EXCEEDED" ||
      status === "ABORTED_SAFETY_TIMEOUT" ||
      status === "ABORTED_USER_CANCEL"
    );
  }
}
