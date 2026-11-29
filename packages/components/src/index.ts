import { PARADOX_CORE_VERSION } from "@paradox/core";
import { FAULTS_PACKAGE_INFO } from "@paradox/faults";
import { TRACE_PACKAGE_INFO } from "@paradox/trace";

export const COMPONENTS_PACKAGE_INFO = {
  packageName: "@paradox/components",
  coreVersion: PARADOX_CORE_VERSION,
  faultsPackage: FAULTS_PACKAGE_INFO.packageName,
  tracePackage: TRACE_PACKAGE_INFO.packageName
} as const;
