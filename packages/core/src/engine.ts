import { assertSafeJsonStructure, canonicalStringify, deepCloneJson, sha256Hex } from "./canonical.js";
import { asSimTimeUs, MIN_VIRTUAL_TIME_US, type SimTimeUs } from "./clock.js";
import { ParadoxError } from "./errors.js";
import { IndexedEventMinHeap } from "./event-queue.js";
import { PrngRegistry, type Sfc32Prng } from "./prng.js";
import {
  DEFAULT_RESOURCE_LIMITS,
  EventPriority,
  HARD_RESOURCE_CEILINGS,
  MAX_SYSTEM_COMPONENTS,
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
  type TraceAnchor,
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

export interface StepBatchOptions {
  readonly maxEvents?: number | undefined;
  readonly maxWallClockMs?: number | undefined;
  readonly nowMs?: (() => number) | undefined;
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
/**
 * Computes canonical deterministic state SHA-256 directly from an existing SimulationSnapshot without re-snapshotting.
 */
export function computeCanonicalStateHashFromSnapshot(snap: SimulationSnapshot): string {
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

/**
 * Deterministic discrete-event simulation kernel.
 */
export class SimulationEngine {
  public readonly engineVersion: string;
  private _experimentSchemaVersion: string;
  public readonly masterSeed: string | number;
  public readonly limits: ResourceLimits;
  public readonly termination: TerminationCondition;

  public get experimentSchemaVersion(): string {
    return this._experimentSchemaVersion;
  }

  /**
   * Advances the engine's recorded declarative schema version after an explicit branch mutation upgrade.
   */
  public upgradeExperimentSchemaVersion(nextSchemaVersion: string): void {
    if (typeof nextSchemaVersion !== "string" || nextSchemaVersion.trim().length === 0) {
      throw new ParadoxError("INVALID_EXPERIMENT_SCHEMA", "nextSchemaVersion must be a non-empty string");
    }
    this._experimentSchemaVersion = nextSchemaVersion;
  }

  /**
   * Registers an internal monitor system component after initialization during an explicit branch schema upgrade.
   */
  public registerUpgradeSystemComponent(component: SimulationComponent): void {
    if (this.components.has(component.id)) {
      throw new ParadoxError("INVALID_STATE", `Duplicate component id "${component.id}"`);
    }
    if (this.systemComponentIds.size >= MAX_SYSTEM_COMPONENTS) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Exceeded maximum registered system component count (${String(MAX_SYSTEM_COMPONENTS)})`
      );
    }
    this.systemComponentIds.add(component.id);
    this.components.set(component.id, component);
    this.componentOrder.push(component.id);
  }

  private readonly components = new Map<string, SimulationComponent>();
  private readonly componentOrder: string[] = [];
  private readonly systemComponentIds = new Set<string>();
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
  private rollbackInProgress = false;

  private recordedCommands: RecordedCommand[] = [];
  private replayCursor = 0;

  public constructor(config: SimulationEngineConfig) {
    this.engineVersion = config.engineVersion;
    this._experimentSchemaVersion = config.experimentSchemaVersion;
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
    if (this.topologyComponentCount() >= this.limits.maxNodes + this.limits.maxLinks) {
      throw new ParadoxError("RESOURCE_LIMIT_EXCEEDED", "Exceeded maximum registered entity count");
    }
    this.components.set(component.id, component);
    this.componentOrder.push(component.id);
  }

  /**
   * Registers an explicit internal infrastructure component (monitors, fault schedulers, verifiers)
   * bounded by MAX_SYSTEM_COMPONENTS rather than consuming user topology node/link capacity.
   */
  public registerSystemComponent(component: SimulationComponent): void {
    if (this.initialized) {
      throw new ParadoxError("INVALID_STATE", "Cannot register system components after engine initialization");
    }
    if (this.components.has(component.id)) {
      throw new ParadoxError("INVALID_TOPOLOGY", `Duplicate component id: ${component.id}`);
    }
    if (this.systemComponentIds.size >= MAX_SYSTEM_COMPONENTS) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Exceeded maximum registered system component count (${String(MAX_SYSTEM_COMPONENTS)})`
      );
    }
    this.systemComponentIds.add(component.id);
    this.components.set(component.id, component);
    this.componentOrder.push(component.id);
  }

  public isSystemComponent(componentId: string): boolean {
    return this.systemComponentIds.has(componentId);
  }

  private topologyComponentCount(): number {
    return this.componentOrder.length - this.systemComponentIds.size;
  }

  public getComponent(componentId: string): SimulationComponent | undefined {
    return this.components.get(componentId);
  }

  public getComponentIds(): readonly string[] {
    return [...this.componentOrder];
  }

  public isAtTimestampBoundary(): boolean {
    const peek = this.heap.peekMin();
    return !peek || peek.timestampUs > this.virtualTimeUs;
  }

  public peekNextEventTimestampUs(): SimTimeUs | undefined {
    return this.heap.peekMin()?.timestampUs;
  }

  public peekNextEventSummary():
    | {
        readonly timestampUs: SimTimeUs;
        readonly kind: string;
        readonly priority: EventPriority;
        readonly targetComponentId: string;
      }
    | undefined {
    const next = this.heap.peekMin();
    if (!next) {
      return undefined;
    }
    return {
      timestampUs: next.timestampUs,
      kind: next.kind,
      priority: next.priority,
      targetComponentId: next.targetComponentId
    };
  }

  public registerDynamicComponent(component: SimulationComponent): void {
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot register dynamic component mid-event execution");
    }
    if (this.components.has(component.id)) {
      throw new ParadoxError("INVALID_TOPOLOGY", `Duplicate component id: ${component.id}`);
    }
    if (this.topologyComponentCount() >= this.limits.maxNodes + this.limits.maxLinks) {
      throw new ParadoxError("RESOURCE_LIMIT_EXCEEDED", "Exceeded maximum registered entity count");
    }
    this.components.set(component.id, component);
    this.componentOrder.push(component.id);
    if (this.initialized) {
      component.init(this.createContext());
    }
  }

  public unregisterDynamicComponent(componentId: string): boolean {
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot unregister dynamic component mid-event execution");
    }
    if (!this.components.has(componentId)) {
      return false;
    }
    if (this.systemComponentIds.has(componentId)) {
      throw new ParadoxError("INVALID_STATE", `Cannot unregister system component: ${componentId}`);
    }
    this.components.delete(componentId);
    const idx = this.componentOrder.indexOf(componentId);
    if (idx !== -1) {
      this.componentOrder.splice(idx, 1);
    }
    return true;
  }

  public cancelPendingEvents(predicate: (event: SimulationEvent) => boolean): readonly SimulationEvent[] {
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot batch-cancel events mid-event execution");
    }
    return this.heap.cancelWhere(predicate);
  }

  /**
   * Removes un-flushed future recorded commands targeting a deleted component while keeping executed history intact.
   */
  public purgeFutureCommandsForComponent(componentId: string): number {
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot purge future commands mid-event execution");
    }
    if (this.replayCursor >= this.recordedCommands.length) {
      return 0;
    }
    const executedPrefix = this.recordedCommands.slice(0, this.replayCursor);
    const futureTail = this.recordedCommands.slice(this.replayCursor);
    const retainedTail = futureTail.filter((cmd) => cmd.action.targetId !== componentId);
    const removedCount = futureTail.length - retainedTail.length;
    if (removedCount > 0) {
      this.recordedCommands = [...executedPrefix, ...retainedTail];
    }
    return removedCount;
  }

  public runBranchMutation<T>(fn: (ctx: SimulationContext) => T): T {
    if (!this.initialized) {
      throw new ParadoxError("INVALID_STATE", "Cannot run branch mutation before initialization");
    }
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot run branch mutation mid-event execution");
    }
    return fn(this.createContext());
  }

  public evaluateIdleCompletionNow(): void {
    this.evaluateTerminationPostStep();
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
    return deepCloneJson(this.recordedCommands);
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
    try {
      for (const id of this.componentOrder) {
        const comp = this.components.get(id)!;
        comp.init(ctx);
      }
      this.flushReplayCommandsForCurrentSeq();
      this.evaluateTerminationPrePop();
    } catch (error) {
      const wrapped = this.recordFailureStatus(error);
      throw wrapped === error ? error : error;
    }
  }

  /**
   * Records and schedules a live external command at the current exact (virtualTimeUs, lastProcessedSeq) boundary.
   */
  public enqueueLiveCommand(action: ExternalCommandAction): RecordedCommand {
    if (!this.initialized) {
      throw new ParadoxError("INVALID_STATE", "Cannot enqueue live command before initialize()");
    }
    if (this.currentEventId !== null) {
      throw new ParadoxError("INVALID_STATE", "Cannot enqueue live command mid-event execution");
    }
    if (this.isTerminalStatus(this.runStatus)) {
      throw new ParadoxError("INVALID_STATE", `Cannot enqueue live command while status is ${this.runStatus}`);
    }
    const command: RecordedCommand = {
      commandSeq: this.nextCommandSeq,
      atTimeUs: this.virtualTimeUs,
      afterSeq: this.lastProcessedSeq,
      action
    };
    this.scheduleExternalCommandEvent(command);
    this.nextCommandSeq += 1;
    if (this.replayCursor >= this.recordedCommands.length) {
      this.recordedCommands.push(command);
      this.replayCursor = this.recordedCommands.length;
    } else {
      this.recordedCommands.splice(this.replayCursor, 0, command);
      this.replayCursor += 1;
    }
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
    if (this.currentEventId !== null) {
      throw new ParadoxError(
        "INVALID_STATE",
        "Cannot call abortNonDeterministic() while an event transition is in progress"
      );
    }
    if (this.isTerminalStatus(this.runStatus)) {
      return;
    }
    this.runStatus = reason;
    this.lastError = new ParadoxError(
      "WORKER_SAFETY_ABORT",
      message ?? `Simulation aborted non-deterministically (${reason})`
    );
  }

  /**
   * Transitions a non-terminal engine into FAILED_INTERNAL after an unexpected host/wrapper failure
   * between steps, preventing limit-error misclassification or leaving RUNNING state active.
   */
  public markFailedInternal(error: unknown): ParadoxError {
    if (this.currentEventId !== null) {
      throw new ParadoxError(
        "INVALID_STATE",
        "Cannot call markFailedInternal() while an event transition is in progress"
      );
    }
    if (this.isTerminalStatus(this.runStatus)) {
      return (
        this.lastError ??
        (error instanceof ParadoxError
          ? error
          : new ParadoxError("INVALID_STATE", error instanceof Error ? error.message : String(error)))
      );
    }
    const normalized =
      error instanceof ParadoxError &&
      error.code !== "RESOURCE_LIMIT_EXCEEDED" &&
      error.code !== "ZERO_TIME_CYCLE_LIMIT_EXCEEDED"
        ? error
        : new ParadoxError("INVALID_STATE", error instanceof Error ? error.message : String(error));
    this.runStatus = "FAILED_INTERNAL";
    this.lastError = normalized;
    return normalized;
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
    } catch (error) {
      this.recordFailureStatus(error);
      throw error;
    } finally {
      this.currentEventId = null;
      this.currentCausalParentEventId = null;
      this.currentSeq = 0;
    }

    this.lastProcessedSeq += 1;
    this.eventsProcessed += 1;
    try {
      this.flushReplayCommandsForCurrentSeq();
    } catch (error) {
      this.recordFailureStatus(error);
      throw error;
    }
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
  public stepBatch(options: StepBatchOptions): BatchResult {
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
      const recorded = this.recordFailureStatus(error);
      return {
        status: this.runStatus,
        virtualTimeUs: this.virtualTimeUs,
        eventsProcessed: this.eventsProcessed,
        canonicalStateHash: this.getCanonicalStateHash(),
        error: recorded
      };
    }

    return {
      status: this.runStatus,
      virtualTimeUs: this.virtualTimeUs,
      eventsProcessed: this.eventsProcessed,
      canonicalStateHash: this.getCanonicalStateHash()
    };
  }

  public snapshot(): SimulationSnapshot {
    if (this.currentEventId !== null) {
      throw new ParadoxError(
        "INVALID_STATE",
        "Cannot capture simulation snapshot while an event transition is in progress"
      );
    }
    this.metricsHook?.onBeforeSnapshot?.();
    const componentsState: Record<string, unknown> = {};
    for (const id of [...this.componentOrder].sort()) {
      componentsState[id] = deepCloneJson(this.components.get(id)!.snapshot());
    }

    const traceAnchor: TraceAnchor = this.traceRecorder?.getAnchor
      ? deepCloneJson(this.traceRecorder.getAnchor())
      : {
          nextTraceSeq: 1,
          evictedCount: 0,
          traceTruncated: false,
          tracePrefixDigest: sha256Hex("")
        };

    const bodyWithoutIntegrity = {
      snapshotFormatVersion: 2 as const,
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
      atTimestampBoundary: this.isAtTimestampBoundary(),
      runStatus: this.runStatus,
      prngStates: deepCloneJson(this.prngRegistry.snapshot()),
      pendingEvents: this.heap.snapshot(),
      componentsState,
      recordedCommands: this.recordedCommands.map((c) => deepCloneJson(c)),
      replayCursor: this.replayCursor,
      traceAnchor,
      metricsState: this.metricsHook ? deepCloneJson(this.metricsHook.snapshot()) : null
    };

    const snapshotDigest = sha256Hex(canonicalStringify(bodyWithoutIntegrity));

    return {
      ...bodyWithoutIntegrity,
      integrity: {
        algorithm: "SHA-256",
        snapshotDigest
      }
    };
  }

  public restore(snapshot: SimulationSnapshot): void {
    if (this.currentEventId !== null) {
      throw new ParadoxError(
        "INVALID_STATE",
        "Cannot restore simulation snapshot while an event transition is in progress"
      );
    }
    if (!snapshot || typeof snapshot !== "object" || Array.isArray(snapshot)) {
      throw new ParadoxError("INVALID_STATE", "Snapshot payload must be an object");
    }
    assertSafeJsonStructure(snapshot);

    if (
      snapshot.snapshotFormatVersion !== 2 ||
      snapshot.engineVersion !== this.engineVersion ||
      snapshot.experimentSchemaVersion !== this.experimentSchemaVersion
    ) {
      throw new ParadoxError(
        "INCOMPATIBLE_SNAPSHOT_VERSION",
        `Snapshot format=${String((snapshot as { snapshotFormatVersion?: unknown }).snapshotFormatVersion)} engine=${String(snapshot.engineVersion)} schema=${String(snapshot.experimentSchemaVersion)} is incompatible with engine=${this.engineVersion} schema=${this.experimentSchemaVersion}`,
        {
          snapshotFormatVersion: (snapshot as { snapshotFormatVersion?: unknown }).snapshotFormatVersion,
          snapshotEngineVersion: snapshot.engineVersion,
          snapshotSchemaVersion: snapshot.experimentSchemaVersion,
          currentEngineVersion: this.engineVersion,
          currentSchemaVersion: this.experimentSchemaVersion
        }
      );
    }

    if (snapshot.masterSeed !== this.masterSeed) {
      throw new ParadoxError(
        "INVALID_STATE",
        `Snapshot masterSeed "${String(snapshot.masterSeed)}" does not match engine seed "${String(this.masterSeed)}"`
      );
    }

    if (
      !snapshot.integrity ||
      snapshot.integrity.algorithm !== "SHA-256" ||
      typeof snapshot.integrity.snapshotDigest !== "string" ||
      !/^[0-9a-f]{64}$/.test(snapshot.integrity.snapshotDigest)
    ) {
      throw new ParadoxError("SNAPSHOT_INTEGRITY_FAILED", "Snapshot is missing a valid SHA-256 integrity envelope");
    }

    const { integrity, ...bodyWithoutIntegrity } = snapshot;
    const expectedDigest = sha256Hex(canonicalStringify(bodyWithoutIntegrity));
    if (expectedDigest !== integrity.snapshotDigest) {
      throw new ParadoxError(
        "SNAPSHOT_INTEGRITY_FAILED",
        "Snapshot SHA-256 digest mismatch — payload may be corrupted or tampered",
        { expectedDigest, actualDigest: integrity.snapshotDigest }
      );
    }

    const validStatuses: ReadonlySet<RunStatus> = new Set([
      "IDLE",
      "RUNNING",
      "PAUSED",
      "COMPLETED_BY_CONDITION",
      "ABORTED_LIMIT_EXCEEDED",
      "ABORTED_SAFETY_TIMEOUT",
      "ABORTED_USER_CANCEL",
      "FAILED_INTERNAL"
    ]);
    if (!validStatuses.has(snapshot.runStatus)) {
      throw new ParadoxError("INVALID_STATE", `Invalid snapshot runStatus: ${String(snapshot.runStatus)}`);
    }

    const virtualTimeUs = asSimTimeUs(snapshot.virtualTimeUs);
    if (virtualTimeUs > this.limits.maxVirtualTimeUs) {
      throw new ParadoxError(
        "RESOURCE_LIMIT_EXCEEDED",
        `Snapshot virtualTimeUs (${String(virtualTimeUs)}) exceeds limit (${String(this.limits.maxVirtualTimeUs)})`
      );
    }
    if (
      !Number.isSafeInteger(snapshot.lastProcessedSeq) ||
      snapshot.lastProcessedSeq < 0 ||
      !Number.isSafeInteger(snapshot.nextEventSeq) ||
      snapshot.nextEventSeq < 1 ||
      !Number.isSafeInteger(snapshot.nextEntitySeq) ||
      snapshot.nextEntitySeq < 1 ||
      !Number.isSafeInteger(snapshot.nextCommandSeq) ||
      snapshot.nextCommandSeq < 1 ||
      !Number.isSafeInteger(snapshot.eventsProcessed) ||
      snapshot.eventsProcessed < 0 ||
      !Number.isSafeInteger(snapshot.sameTimestampEventCount) ||
      snapshot.sameTimestampEventCount < 0
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid clock/sequence counter in snapshot");
    }

    if (!Array.isArray(snapshot.recordedCommands) || !Number.isSafeInteger(snapshot.replayCursor)) {
      throw new ParadoxError("INVALID_STATE", "Invalid recordedCommands or replayCursor in snapshot");
    }
    if (snapshot.replayCursor < 0 || snapshot.replayCursor > snapshot.recordedCommands.length) {
      throw new ParadoxError("INVALID_STATE", "Snapshot replayCursor out of bounds");
    }

    const stateObj = snapshot.componentsState;
    if (!stateObj || typeof stateObj !== "object" || Array.isArray(stateObj)) {
      throw new ParadoxError("INVALID_STATE", "Snapshot componentsState must be an object");
    }
    const stateKeys = Object.keys(stateObj);
    const expectedSet = new Set(this.componentOrder);
    for (const id of this.componentOrder) {
      if (!(id in stateObj)) {
        throw new ParadoxError("INVALID_STATE", `Snapshot missing state for component: ${id}`);
      }
    }
    for (const key of stateKeys) {
      if (!expectedSet.has(key)) {
        throw new ParadoxError("INVALID_STATE", `Snapshot contains unexpected component state: ${key}`);
      }
    }

    if (
      !snapshot.traceAnchor ||
      typeof snapshot.traceAnchor !== "object" ||
      !Number.isSafeInteger(snapshot.traceAnchor.nextTraceSeq) ||
      snapshot.traceAnchor.nextTraceSeq < 1 ||
      !Number.isSafeInteger(snapshot.traceAnchor.evictedCount) ||
      snapshot.traceAnchor.evictedCount < 0 ||
      typeof snapshot.traceAnchor.traceTruncated !== "boolean" ||
      typeof snapshot.traceAnchor.tracePrefixDigest !== "string"
    ) {
      throw new ParadoxError("INVALID_STATE", "Invalid traceAnchor in snapshot");
    }

    // Stage pendingEvents & PRNG validation before mutating active engine state
    const stagingHeap = new IndexedEventMinHeap(this.limits.maxPendingEvents);
    stagingHeap.restore(snapshot.pendingEvents);
    for (const ev of stagingHeap.toArray()) {
      if (ev.timestampUs < virtualTimeUs) {
        throw new ParadoxError(
          "CAUSAL_TIME_VIOLATION",
          `Snapshot pending event ${ev.eventId} scheduled before virtualTimeUs`
        );
      }
      if (ev.timestampUs > this.limits.maxVirtualTimeUs) {
        throw new ParadoxError(
          "RESOURCE_LIMIT_EXCEEDED",
          `Snapshot pending event ${ev.eventId} exceeds maxVirtualTimeUs`
        );
      }
      if (!this.components.has(ev.targetComponentId)) {
        throw new ParadoxError(
          "UNKNOWN_COMPONENT",
          `Snapshot pending event ${ev.eventId} references missing component ${ev.targetComponentId}`
        );
      }
    }

    const stagingPrng = new PrngRegistry(this.masterSeed);
    stagingPrng.restore(snapshot.prngStates);

    const stagedCommands = (snapshot.recordedCommands as readonly RecordedCommand[]).map((c) => deepCloneJson(c));

    // Backup active state in case a component restore fails midway
    const hadPreviousState = this.initialized;
    const backup = hadPreviousState ? this.snapshot() : null;

    try {
      this.virtualTimeUs = virtualTimeUs;
      this.lastProcessedSeq = snapshot.lastProcessedSeq;
      this.nextEventSeq = snapshot.nextEventSeq;
      this.nextEntitySeq = snapshot.nextEntitySeq;
      this.nextCommandSeq = snapshot.nextCommandSeq;
      this.eventsProcessed = snapshot.eventsProcessed;
      this.sameTimestampEventCount = snapshot.sameTimestampEventCount;
      this.runStatus = snapshot.runStatus;
      this.initialized = true;
      this.lastError = undefined;
      this.prngRegistry.restore(stagingPrng.snapshot());
      this.heap.restore(stagingHeap.snapshot());
      this.recordedCommands = stagedCommands;
      this.replayCursor = snapshot.replayCursor;

      for (const id of this.componentOrder) {
        const comp = this.components.get(id)!;
        comp.restore(deepCloneJson(stateObj[id]));
        if (comp.getPendingTimerEventIds) {
          for (const timerId of comp.getPendingTimerEventIds()) {
            if (!this.heap.has(timerId)) {
              throw new ParadoxError(
                "INVALID_STATE",
                `Component "${id}" references missing pending timer/delivery eventId "${timerId}"`
              );
            }
          }
        }
      }

      if (this.traceRecorder) {
        if (this.traceRecorder.restoreAnchor) {
          this.traceRecorder.restoreAnchor(deepCloneJson(snapshot.traceAnchor));
        }
      }
      if (this.metricsHook) {
        if (snapshot.metricsState !== null) {
          this.metricsHook.restore(deepCloneJson(snapshot.metricsState));
        } else {
          this.metricsHook.reset?.();
        }
      }
    } catch (err) {
      if (backup && !this.rollbackInProgress) {
        this.rollbackInProgress = true;
        try {
          this.restore(backup);
        } catch (rollbackErr) {
          throw new ParadoxError(
            "INVALID_STATE",
            `Rollback failed after restore error (${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)})`
          );
        } finally {
          this.rollbackInProgress = false;
        }
      }
      throw err;
    }
  }

  public getCanonicalStateHash(): string {
    return computeCanonicalStateHashFromSnapshot(this.snapshot());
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

  private recordFailureStatus(error: unknown): ParadoxError {
    if (
      error instanceof ParadoxError &&
      (error.code === "RESOURCE_LIMIT_EXCEEDED" || error.code === "ZERO_TIME_CYCLE_LIMIT_EXCEEDED")
    ) {
      this.runStatus = "ABORTED_LIMIT_EXCEEDED";
      this.lastError = error;
      return error;
    }
    const normalized =
      error instanceof ParadoxError
        ? error
        : new ParadoxError("INVALID_STATE", error instanceof Error ? error.message : String(error));
    this.runStatus = "FAILED_INTERNAL";
    this.lastError = normalized;
    return normalized;
  }

  private isTerminalStatus(status: RunStatus): boolean {
    return (
      status === "COMPLETED_BY_CONDITION" ||
      status === "ABORTED_LIMIT_EXCEEDED" ||
      status === "ABORTED_SAFETY_TIMEOUT" ||
      status === "ABORTED_USER_CANCEL" ||
      status === "FAILED_INTERNAL"
    );
  }
}
