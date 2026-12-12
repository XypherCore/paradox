import {
  EventPriority,
  ParadoxError,
  addSimTimeUs,
  assertSafeJsonStructure,
  deepCloneJson,
  msToUs,
  type RecordedCommand,
  type SimulationComponent,
  type SimulationContext,
  type SimulationEvent
} from "@paradox/core";
import {
  FAULT_EVENT_KIND,
  externalCommandToFaultPayload,
  scheduleCommandRestoreIfNeeded,
  type FaultDispatchPayload
} from "@paradox/faults";
import {
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type LinkDirectory,
  type NetworkEnvelope,
  type NodeTelemetrySnapshot,
  type SimulationMetricsSink
} from "./messages.js";

export interface LoadBalancerOptions {
  readonly id: string;
  readonly targets: readonly string[];
  readonly routingPolicy: "round_robin";
  readonly healthCheck: {
    readonly enabled: boolean;
    readonly intervalMs: number;
    readonly timeoutMs: number;
    readonly unhealthyThreshold: number;
    readonly healthyThreshold: number;
  };
  readonly noHealthyBackendPolicy: "FAIL_FAST_503";
  readonly links: LinkDirectory;
  readonly metricsSink?: SimulationMetricsSink | undefined;
}

export interface BackendHealthState {
  status: "HEALTHY" | "UNHEALTHY";
  consecutiveFailures: number;
  consecutiveSuccesses: number;
}

export interface ActiveRouteEntry {
  routeKey?: string | undefined;
  seq?: number | undefined;
  requestId: string;
  clientNodeId: string;
  backendId: string;
  correlationTag?: string | undefined;
}

export interface ActiveProbeEntry {
  probeId: string;
  targetId: string;
  timeoutEventId: string;
}

export interface LoadBalancerSerializedSnapshot {
  availability: "HEALTHY" | "CRASHED";
  rrCursor: number;
  probeSeq: number;
  nextProbeTimerId: string | null;
  backendHealth: Record<string, BackendHealthState>;
  activeRoutes: ActiveRouteEntry[];
  activeProbes: ActiveProbeEntry[];
  pendingCommandRestoreIds?: string[];
}

const LB_PROBE_TICK_EVENT = "paradox.lb.health_probe_tick" as const;
const LB_PROBE_TIMEOUT_EVENT = "paradox.lb.health_probe_timeout" as const;

/**
 * Round-robin load balancer with active network health probes and FAIL_FAST_503 handling.
 */
export class LoadBalancerComponent implements SimulationComponent {
  public readonly id: string;
  public readonly kind = "load_balancer";

  private targets: string[];
  private healthCheckEnabled: boolean;
  private intervalUs: number;
  private probeTimeoutUs: number;
  private unhealthyThreshold: number;
  private healthyThreshold: number;
  private readonly links: LinkDirectory;
  private readonly metricsSink: SimulationMetricsSink | undefined;

  private availability: "HEALTHY" | "CRASHED" = "HEALTHY";
  private rrCursor = 0;
  private probeSeq = 0;
  private routeSeq = 0;
  private nextProbeTimerId: string | null = null;
  private readonly backendHealth = new Map<string, BackendHealthState>();
  private readonly activeRoutes = new Map<string, ActiveRouteEntry>();
  private readonly activeProbes = new Map<string, ActiveProbeEntry>();
  private readonly pendingCommandRestoreIds = new Set<string>();

  public constructor(options: LoadBalancerOptions) {
    this.id = options.id;
    this.targets = [...options.targets];
    this.healthCheckEnabled = options.healthCheck.enabled;
    this.intervalUs = msToUs(options.healthCheck.intervalMs);
    this.probeTimeoutUs = msToUs(options.healthCheck.timeoutMs);
    this.unhealthyThreshold = options.healthCheck.unhealthyThreshold;
    this.healthyThreshold = options.healthCheck.healthyThreshold;
    this.links = options.links;
    this.metricsSink = options.metricsSink;
    this.resetBackendHealth();
  }

  public init(ctx: SimulationContext): void {
    this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, this.availability);
    this.scheduleNextProbeTick(ctx);
  }

  public onEvent(event: SimulationEvent, ctx: SimulationContext): void {
    if (event.kind === FAULT_EVENT_KIND) {
      this.pendingCommandRestoreIds.delete(event.eventId);
      this.applyFault(event.payload as FaultDispatchPayload, ctx);
      return;
    }
    if (event.kind === LB_PROBE_TICK_EVENT) {
      this.handleProbeTick(event, ctx);
      return;
    }
    if (event.kind === LB_PROBE_TIMEOUT_EVENT) {
      this.handleProbeTimeout(event.payload as string, event, ctx);
      return;
    }
    if (event.kind === NODE_DELIVERY_EVENT_KIND) {
      this.handleNetworkMessage(event.payload as NetworkEnvelope, event, ctx);
    }
  }

  public onExternalCommand(command: RecordedCommand, ctx: SimulationContext): void {
    const payload = externalCommandToFaultPayload(command);
    const restoreEventId = scheduleCommandRestoreIfNeeded(payload, ctx);
    if (restoreEventId !== null) {
      this.pendingCommandRestoreIds.add(restoreEventId);
    }
    this.applyFault(payload, ctx);
  }

  public getTelemetry(): NodeTelemetrySnapshot {
    const healthyBackends = [...this.backendHealth.values()].filter((b) => b.status === "HEALTHY").length;
    return {
      id: this.id,
      kind: "load_balancer",
      availability: this.availability,
      activeSlots: this.activeRoutes.size,
      maxSlots: 0,
      queueDepth: 0,
      maxQueueDepth: 0,
      extra: {
        healthyBackends,
        totalBackends: this.targets.length,
        backendStatus: Object.fromEntries(
          [...this.backendHealth.entries()].map(([k, v]) => [k, v.status])
        )
      }
    };
  }

  public getPendingTimerEventIds(): readonly string[] {
    const ids: string[] = [];
    if (this.nextProbeTimerId !== null) {
      ids.push(this.nextProbeTimerId);
    }
    for (const probe of this.activeProbes.values()) {
      ids.push(probe.timeoutEventId);
    }
    for (const restoreId of this.pendingCommandRestoreIds) {
      ids.push(restoreId);
    }
    return ids;
  }

  public snapshot(): LoadBalancerSerializedSnapshot {
    const healthOut: Record<string, BackendHealthState> = {};
    for (const id of [...this.backendHealth.keys()].sort()) {
      healthOut[id] = deepCloneJson(this.backendHealth.get(id)!);
    }
    return {
      availability: this.availability,
      rrCursor: this.rrCursor,
      probeSeq: this.probeSeq,
      nextProbeTimerId: this.nextProbeTimerId,
      backendHealth: healthOut,
      activeRoutes: [...this.activeRoutes.values()]
        .sort((a, b) => (a.routeKey ?? a.requestId).localeCompare(b.routeKey ?? b.requestId))
        .map((r) => deepCloneJson(r)),
      activeProbes: [...this.activeProbes.values()]
        .sort((a, b) => a.probeId.localeCompare(b.probeId))
        .map((p) => deepCloneJson(p)),
      ...(this.pendingCommandRestoreIds.size > 0
        ? { pendingCommandRestoreIds: [...this.pendingCommandRestoreIds].sort() }
        : {})
    };
  }

  public restore(state: unknown): void {
    assertSafeJsonStructure(state);
    if (!state || typeof state !== "object" || Array.isArray(state)) {
      throw new ParadoxError("INVALID_STATE", `Invalid LoadBalancer snapshot for ${this.id}`);
    }
    const s = state as Partial<LoadBalancerSerializedSnapshot>;
    if (
      (s.availability !== "HEALTHY" && s.availability !== "CRASHED") ||
      !Number.isSafeInteger(s.rrCursor) ||
      (s.rrCursor as number) < 0 ||
      !Number.isSafeInteger(s.probeSeq) ||
      (s.probeSeq as number) < 0 ||
      (s.nextProbeTimerId !== null && typeof s.nextProbeTimerId !== "string") ||
      !s.backendHealth ||
      typeof s.backendHealth !== "object" ||
      Array.isArray(s.backendHealth) ||
      !Array.isArray(s.activeRoutes) ||
      !Array.isArray(s.activeProbes)
    ) {
      throw new ParadoxError("INVALID_STATE", `Malformed LoadBalancer snapshot fields for ${this.id}`);
    }

    const nextHealth = new Map<string, BackendHealthState>();
    for (const [k, raw] of Object.entries(s.backendHealth)) {
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new ParadoxError("INVALID_STATE", `Invalid backendHealth entry for ${k}`);
      }
      const v = deepCloneJson(raw) as Partial<BackendHealthState>;
      if (
        (v.status !== "HEALTHY" && v.status !== "UNHEALTHY") ||
        !Number.isSafeInteger(v.consecutiveFailures) ||
        (v.consecutiveFailures as number) < 0 ||
        !Number.isSafeInteger(v.consecutiveSuccesses) ||
        (v.consecutiveSuccesses as number) < 0
      ) {
        throw new ParadoxError("INVALID_STATE", `Invalid backendHealth fields for ${k}`);
      }
      nextHealth.set(k, v as BackendHealthState);
    }

    const nextRoutes = new Map<string, ActiveRouteEntry>();
    for (const raw of s.activeRoutes) {
      const r = deepCloneJson(raw) as Partial<ActiveRouteEntry>;
      if (
        !r ||
        typeof r !== "object" ||
        typeof r.requestId !== "string" ||
        typeof r.clientNodeId !== "string" ||
        typeof r.backendId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeRoute in LoadBalancer snapshot for ${this.id}`);
      }
      const routeKey =
        typeof r.routeKey === "string" && r.routeKey.length > 0
          ? r.routeKey
          : typeof r.correlationTag === "string"
            ? `${r.requestId}::${r.correlationTag}`
            : r.requestId;
      nextRoutes.set(routeKey, r as ActiveRouteEntry);
    }

    const nextProbes = new Map<string, ActiveProbeEntry>();
    for (const raw of s.activeProbes) {
      const p = deepCloneJson(raw) as Partial<ActiveProbeEntry>;
      if (
        !p ||
        typeof p !== "object" ||
        typeof p.probeId !== "string" ||
        typeof p.targetId !== "string" ||
        typeof p.timeoutEventId !== "string"
      ) {
        throw new ParadoxError("INVALID_STATE", `Malformed activeProbe in LoadBalancer snapshot for ${this.id}`);
      }
      nextProbes.set(p.probeId, p as ActiveProbeEntry);
    }

    this.availability = s.availability;
    this.rrCursor = s.rrCursor as number;
    this.probeSeq = s.probeSeq as number;
    this.nextProbeTimerId = s.nextProbeTimerId;
    this.backendHealth.clear();
    for (const [k, v] of nextHealth) {
      this.backendHealth.set(k, v);
    }
    this.activeRoutes.clear();
    for (const [k, v] of nextRoutes) {
      this.activeRoutes.set(k, v);
    }
    this.activeProbes.clear();
    for (const [k, v] of nextProbes) {
      this.activeProbes.set(k, v);
    }
    this.pendingCommandRestoreIds.clear();
    let maxRouteSeq = 0;
    for (const r of nextRoutes.values()) {
      if (typeof r.seq === "number" && r.seq > maxRouteSeq) {
        maxRouteSeq = r.seq;
      }
    }
    this.routeSeq = maxRouteSeq;
    if (Array.isArray(s.pendingCommandRestoreIds)) {
      for (const id of s.pendingCommandRestoreIds) {
        if (typeof id === "string") {
          this.pendingCommandRestoreIds.add(id);
        }
      }
    }
  }

  public isIdle(): boolean {
    return this.activeRoutes.size === 0;
  }

  /**
   * Reconfigures load-balancer targets/health-checks while preserving live streaks for retained targets.
   */
  public reconfigure(
    patch: {
      readonly targets?: readonly string[] | undefined;
      readonly healthCheck?:
        | {
            readonly enabled: boolean;
            readonly intervalMs: number;
            readonly timeoutMs: number;
            readonly unhealthyThreshold: number;
            readonly healthyThreshold: number;
          }
        | undefined;
    },
    ctx: SimulationContext
  ): void {
    if (patch.targets !== undefined) {
      const nextTargets = [...patch.targets];
      const nextSet = new Set(nextTargets);
      const nextHealth = new Map<string, BackendHealthState>();
      for (const targetId of nextTargets) {
        const existing = this.backendHealth.get(targetId);
        nextHealth.set(
          targetId,
          existing
            ? { ...existing }
            : { status: "HEALTHY", consecutiveFailures: 0, consecutiveSuccesses: 0 }
        );
      }
      this.backendHealth.clear();
      for (const [k, v] of nextHealth) {
        this.backendHealth.set(k, v);
      }
      for (const [probeId, probe] of this.activeProbes.entries()) {
        if (!nextSet.has(probe.targetId)) {
          ctx.cancel(probe.timeoutEventId);
          this.activeProbes.delete(probeId);
        }
      }
      this.targets = nextTargets;
      this.rrCursor = this.targets.length > 0 ? this.rrCursor % this.targets.length : 0;
    }

    if (patch.healthCheck !== undefined) {
      if (this.nextProbeTimerId !== null) {
        ctx.cancel(this.nextProbeTimerId);
        this.nextProbeTimerId = null;
      }
      this.healthCheckEnabled = patch.healthCheck.enabled;
      this.intervalUs = msToUs(patch.healthCheck.intervalMs);
      this.probeTimeoutUs = msToUs(patch.healthCheck.timeoutMs);
      this.unhealthyThreshold = patch.healthCheck.unhealthyThreshold;
      this.healthyThreshold = patch.healthCheck.healthyThreshold;
      if (!this.healthCheckEnabled) {
        for (const probe of this.activeProbes.values()) {
          ctx.cancel(probe.timeoutEventId);
        }
        this.activeProbes.clear();
      }
      this.scheduleNextProbeTick(ctx);
    }
  }

  /**
   * Prunes routes/probes targeting a removed backend so upstream clients time out cleanly without stalled routes.
   */
  public handleRemovedBackend(backendId: string, ctx: SimulationContext): void {
    const nextTargets = this.targets.filter((t) => t !== backendId);
    if (nextTargets.length !== this.targets.length) {
      this.targets = nextTargets;
      this.backendHealth.delete(backendId);
      this.rrCursor = this.targets.length > 0 ? this.rrCursor % this.targets.length : 0;
    }
    for (const [probeId, probe] of this.activeProbes.entries()) {
      if (probe.targetId === backendId) {
        ctx.cancel(probe.timeoutEventId);
        this.activeProbes.delete(probeId);
      }
    }
    for (const [routeKey, route] of this.activeRoutes.entries()) {
      if (route.backendId === backendId) {
        this.activeRoutes.delete(routeKey);
      }
    }
  }

  /**
   * Cancels health probe timers, drops tracked routes, and freezes availability metrics upon node removal.
   */
  public onRemoved(ctx: SimulationContext): void {
    if (this.nextProbeTimerId !== null) {
      ctx.cancel(this.nextProbeTimerId);
      this.nextProbeTimerId = null;
    }
    for (const probe of this.activeProbes.values()) {
      ctx.cancel(probe.timeoutEventId);
    }
    this.activeProbes.clear();
    for (const restoreId of this.pendingCommandRestoreIds) {
      ctx.cancel(restoreId);
    }
    this.pendingCommandRestoreIds.clear();
    for (const route of this.activeRoutes.values()) {
      ctx.emitTrace({
        type: "BRANCH_MUTATION_ENTITY_REMOVED",
        componentId: this.id,
        requestId: route.requestId,
        causalParentEventId: ctx.currentEventId,
        failureReason: "ENTITY_REMOVED"
      });
    }
    this.activeRoutes.clear();
    this.metricsSink?.markComponentRemoved?.(this.id, ctx.virtualTimeUs);
    ctx.emitTrace({
      type: "BRANCH_MUTATION_ENTITY_REMOVED",
      componentId: this.id,
      causalParentEventId: ctx.currentEventId,
      stateAfter: { removed: true }
    });
  }

  private handleNetworkMessage(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    if (this.availability === "CRASHED") {
      ctx.emitTrace({
        type: "NODE_UNAVAILABLE_DROPPED",
        componentId: this.id,
        requestId: envelope.requestId,
        messageId: envelope.messageId,
        causalParentEventId: event.causalParentEventId,
        failureReason: "NODE_CRASHED_DROP"
      });
      return;
    }

    if (envelope.kind === "HEALTH_PROBE_ACK") {
      this.handleProbeAck(envelope, event, ctx);
      return;
    }

    if (envelope.kind === "CLIENT_REQUEST") {
      const backendId = this.selectNextHealthyBackend();
      if (!backendId) {
        ctx.emitTrace({
          type: "NO_HEALTHY_BACKENDS_503",
          componentId: this.id,
          requestId: envelope.requestId,
          causalParentEventId: event.causalParentEventId,
          failureReason: "NO_HEALTHY_BACKENDS_503"
        });
        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "CLIENT_RESPONSE",
          requestId: envelope.requestId,
          operation: envelope.operation,
          sourceNodeId: this.id,
          targetNodeId: envelope.replyToNodeId,
          replyToNodeId: this.id,
          ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
          ok: false,
          failureReason: "NO_HEALTHY_BACKENDS_503",
          causalParentEventId: event.eventId
        });
        return;
      }

      const routeKey =
        envelope.correlationTag !== undefined
          ? `${envelope.requestId}::${envelope.correlationTag}`
          : envelope.requestId;
      this.routeSeq += 1;
      this.activeRoutes.set(routeKey, {
        routeKey,
        seq: this.routeSeq,
        requestId: envelope.requestId,
        clientNodeId: envelope.replyToNodeId,
        backendId,
        ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {})
      });

      ctx.emitTrace({
        type: "LB_ROUTED_REQUEST",
        componentId: this.id,
        targetId: backendId,
        requestId: envelope.requestId,
        causalParentEventId: event.causalParentEventId
      });

      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "CLIENT_REQUEST",
        requestId: envelope.requestId,
        operation: envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: backendId,
        replyToNodeId: this.id,
        ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
        ...(envelope.meta !== undefined ? { meta: deepCloneJson(envelope.meta) } : {}),
        causalParentEventId: event.eventId
      });
      return;
    }

    if (envelope.kind === "CLIENT_RESPONSE") {
      const exactKey =
        envelope.correlationTag !== undefined
          ? `${envelope.requestId}::${envelope.correlationTag}`
          : envelope.requestId;
      let matchedKey: string | undefined = this.activeRoutes.has(exactKey) ? exactKey : undefined;
      if (matchedKey === undefined && envelope.correlationTag === undefined) {
        if (this.activeRoutes.has(envelope.requestId)) {
          matchedKey = envelope.requestId;
        } else {
          for (const [k, r] of this.activeRoutes.entries()) {
            if (r.requestId === envelope.requestId) {
              matchedKey = k;
              break;
            }
          }
        }
      }
      if (matchedKey === undefined) {
        return;
      }
      const route = this.activeRoutes.get(matchedKey)!;
      this.activeRoutes.delete(matchedKey);
      if (envelope.ok === true) {
        const completedSeq = route.seq ?? 0;
        for (const [k, r] of this.activeRoutes.entries()) {
          if (r.requestId === envelope.requestId && (r.seq ?? 0) < completedSeq) {
            this.activeRoutes.delete(k);
          }
        }
      }
      sendOverLink(ctx, this.links, {
        messageId: ctx.nextEntityId("msg"),
        kind: "CLIENT_RESPONSE",
        requestId: envelope.requestId,
        operation: envelope.operation,
        sourceNodeId: this.id,
        targetNodeId: route.clientNodeId,
        replyToNodeId: this.id,
        ...(envelope.correlationTag !== undefined ? { correlationTag: envelope.correlationTag } : {}),
        ok: envelope.ok,
        failureReason: envelope.failureReason,
        ...(envelope.meta !== undefined ? { meta: deepCloneJson(envelope.meta) } : {}),
        causalParentEventId: event.eventId
      });
    }
  }

  private selectNextHealthyBackend(): string | undefined {
    const count = this.targets.length;
    for (let offset = 0; offset < count; offset++) {
      const idx = (this.rrCursor + offset) % count;
      const candidate = this.targets[idx]!;
      const st = this.backendHealth.get(candidate);
      if (st?.status === "HEALTHY") {
        this.rrCursor = (idx + 1) % count;
        return candidate;
      }
    }
    return undefined;
  }

  private scheduleNextProbeTick(ctx: SimulationContext): void {
    if (!this.healthCheckEnabled || this.availability === "CRASHED") {
      this.nextProbeTimerId = null;
      return;
    }
    try {
      const atUs = addSimTimeUs(ctx.virtualTimeUs, this.intervalUs);
      this.nextProbeTimerId = ctx.schedule({
        timestampUs: atUs,
        priority: EventPriority.LIFECYCLE_HEALTHCHECK,
        kind: LB_PROBE_TICK_EVENT,
        targetComponentId: this.id,
        causalParentEventId: ctx.currentEventId
      });
    } catch {
      this.nextProbeTimerId = null;
    }
  }

  private handleProbeTick(event: SimulationEvent, ctx: SimulationContext): void {
    this.nextProbeTimerId = null;
    if (!this.healthCheckEnabled || this.availability === "CRASHED") {
      return;
    }

    for (const targetId of this.targets) {
      const probeId = `${this.id}-probe-${String(++this.probeSeq)}`;
      try {
        const timeoutAtUs = addSimTimeUs(ctx.virtualTimeUs, this.probeTimeoutUs);
        const timeoutEventId = ctx.schedule({
          timestampUs: timeoutAtUs,
          priority: EventPriority.LIFECYCLE_HEALTHCHECK,
          kind: LB_PROBE_TIMEOUT_EVENT,
          targetComponentId: this.id,
          causalParentEventId: event.eventId,
          payload: probeId
        });
        this.activeProbes.set(probeId, { probeId, targetId, timeoutEventId });

        sendOverLink(ctx, this.links, {
          messageId: ctx.nextEntityId("msg"),
          kind: "HEALTH_PROBE",
          requestId: probeId,
          operation: "READ",
          sourceNodeId: this.id,
          targetNodeId: targetId,
          replyToNodeId: this.id,
          correlationTag: probeId,
          causalParentEventId: event.eventId
        });
      } catch {
        // Probe near MAX_VIRTUAL_TIME_US cannot schedule timeout; skip safely.
      }
    }

    this.scheduleNextProbeTick(ctx);
  }

  private handleProbeAck(envelope: NetworkEnvelope, event: SimulationEvent, ctx: SimulationContext): void {
    const probeId = envelope.correlationTag ?? envelope.requestId;
    const probe = this.activeProbes.get(probeId);
    if (!probe) {
      return;
    }
    this.activeProbes.delete(probeId);
    ctx.cancel(probe.timeoutEventId);

    const state = this.backendHealth.get(probe.targetId);
    if (!state) return;
    state.consecutiveFailures = 0;
    state.consecutiveSuccesses += 1;

    if (state.status === "UNHEALTHY" && state.consecutiveSuccesses >= this.healthyThreshold) {
      state.status = "HEALTHY";
      ctx.emitTrace({
        type: "BACKEND_MARKED_HEALTHY",
        componentId: this.id,
        targetId: probe.targetId,
        causalParentEventId: event.causalParentEventId,
        stateBefore: { backend: probe.targetId, status: "UNHEALTHY" },
        stateAfter: { backend: probe.targetId, status: "HEALTHY" }
      });
    }
  }

  private handleProbeTimeout(probeId: string, event: SimulationEvent, ctx: SimulationContext): void {
    const probe = this.activeProbes.get(probeId);
    if (!probe) {
      return;
    }
    this.activeProbes.delete(probeId);
    if (this.availability === "CRASHED") {
      return;
    }

    const state = this.backendHealth.get(probe.targetId);
    if (!state) return;
    state.consecutiveSuccesses = 0;
    state.consecutiveFailures += 1;

    if (state.status === "HEALTHY" && state.consecutiveFailures >= this.unhealthyThreshold) {
      state.status = "UNHEALTHY";
      ctx.emitTrace({
        type: "BACKEND_MARKED_UNHEALTHY",
        componentId: this.id,
        targetId: probe.targetId,
        causalParentEventId: event.causalParentEventId,
        stateBefore: { backend: probe.targetId, status: "HEALTHY" },
        stateAfter: { backend: probe.targetId, status: "UNHEALTHY" },
        failureReason: "HEALTH_CHECK_FAILED"
      });
    }
  }

  private applyFault(payload: FaultDispatchPayload, ctx: SimulationContext): void {
    if (payload.type === "NODE_CRASH" && this.availability !== "CRASHED") {
      this.availability = "CRASHED";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "CRASHED");
      if (this.nextProbeTimerId !== null) {
        ctx.cancel(this.nextProbeTimerId);
        this.nextProbeTimerId = null;
      }
      for (const probe of this.activeProbes.values()) {
        ctx.cancel(probe.timeoutEventId);
      }
      const droppedRoutes = this.activeRoutes.size;
      this.activeProbes.clear();
      this.activeRoutes.clear();
      this.resetBackendHealth();
      ctx.emitTrace({
        type: "NODE_CRASHED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "HEALTHY" },
        stateAfter: { availability: "CRASHED" },
        details: { faultId: payload.faultId, lostRoutes: droppedRoutes }
      });
    } else if (payload.type === "NODE_RECOVER" && this.availability !== "HEALTHY") {
      this.availability = "HEALTHY";
      this.metricsSink?.recordComponentAvailability?.(this.id, ctx.virtualTimeUs, "HEALTHY");
      this.resetBackendHealth();
      this.scheduleNextProbeTick(ctx);
      ctx.emitTrace({
        type: "NODE_RECOVERED",
        componentId: this.id,
        causalParentEventId: ctx.currentEventId,
        stateBefore: { availability: "CRASHED" },
        stateAfter: { availability: "HEALTHY" },
        details: { faultId: payload.faultId }
      });
    }
  }

  private resetBackendHealth(): void {
    this.backendHealth.clear();
    for (const target of this.targets) {
      this.backendHealth.set(target, {
        status: "HEALTHY",
        consecutiveFailures: 0,
        consecutiveSuccesses: 0
      });
    }
  }
}
