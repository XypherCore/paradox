export {
  FAULT_EVENT_KIND,
  FAULT_TARGET_SCOPE_BY_TYPE,
  buildTimedRestorePayload,
  classifyFaultTargetScope,
  externalCommandToFaultPayload,
  faultInputToExternalCommand,
  isRestoreFaultDispatch,
  normalizeFaultDirection,
  type ClockSkewFault,
  type ClockSkewResetFault,
  type DiskFailureFault,
  type DiskFailureFaultMode,
  type DiskIoFaultScope,
  type DiskRecoverFault,
  type DiskSlowIoFault,
  type DiskSlowIoRestoreFault,
  type FaultDirection,
  type FaultDispatchPayload,
  type FaultTargetScope,
  type FaultType,
  type LinkDisconnectFault,
  type LinkFaultType,
  type LinkLatencySpikeFault,
  type LinkPacketLossFault,
  type LinkReconnectFault,
  type LiveFaultInput,
  type NodeCrashFault,
  type NodeFaultType,
  type NodeRecoverFault,
  type ScheduledFault
} from "./fault-types.js";
export {
  FAULT_SCHEDULER_ID,
  FaultSchedulerComponent,
  scheduleCommandRestoreIfNeeded,
  type FaultSchedulerSnapshot
} from "./fault-scheduler.js";

export const FAULTS_PACKAGE_INFO = {
  packageName: "@paradox/faults",
  version: "0.5.0"
} as const;
