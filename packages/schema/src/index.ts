export {
  ApplicationServerConfigSchema,
  ApplicationServerNodeSchema,
  ClientConfigSchema,
  ClientNodeSchema,
  DatabaseConfigSchema,
  DatabaseNodeSchema,
  EXPERIMENT_SCHEMA_VERSION,
  ExperimentDefinitionV1Schema,
  ExperimentMetadataSchema,
  FaultDirectionSchema,
  LinkDirectionConfigSchema,
  LoadBalancerConfigSchema,
  LoadBalancerNodeSchema,
  NetworkLinkSchema,
  NodeSchema,
  PositionSchema,
  RecordedCommandSchema,
  ResourceLimitsOverrideSchema,
  SUPPORTED_ENGINE_COMPATIBILITY,
  ScheduledFaultSchema,
  TerminationSchema,
  type ApplicationServerNode,
  type ClientNode,
  type DatabaseNode,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode,
  type ExperimentScheduledFault,
  type LinkDirectionConfig,
  type LoadBalancerNode
} from "./experiment-schema.js";
export {
  hydrateExperiment,
  type HydrateOptions,
  type HydratedNodeComponent,
  type HydratedSimulation
} from "./hydrator.js";
export {
  MAX_IMPORT_BYTES,
  MAX_JSON_DEPTH,
  assertSafeParsedJson,
  safeParseExperimentJson,
  utf8ByteLength
} from "./security.js";
export {
  assessExperimentEngineCompatibility,
  migrateLegacyExperimentToCurrentEngine,
  parseAndValidateExperimentJson,
  serializeExperiment,
  validateExperiment,
  type EngineCompatibilityAssessment,
  type ValidationIssue,
  type ValidationResult,
  type ValidationSeverity
} from "./validator.js";

export const SCHEMA_PACKAGE_INFO = {
  packageName: "@paradox/schema",
  version: "0.3.0"
} as const;
