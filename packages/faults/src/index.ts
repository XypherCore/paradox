export {
  FAULT_EVENT_KIND,
  FAULT_TARGET_SCOPE_BY_TYPE,
  classifyFaultTargetScope,
  externalCommandToFaultPayload,
  faultInputToExternalCommand,
  normalizeFaultDirection,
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
  scheduleCommandRestoreIfNeeded
} from "./fault-scheduler.js";

export const FAULTS_PACKAGE_INFO = {
  packageName: "@paradox/faults",
  version: "0.4.0"
} as const;
