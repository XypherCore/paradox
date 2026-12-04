export {
  AppReadRoutingPolicySchema,
  ApplicationServerConfigSchema,
  ApplicationServerNodeSchema,
  ClientConfigSchema,
  ClientNodeSchema,
  DatabaseConfigSchema,
  DatabaseNodeSchema,
  EXPERIMENT_SCHEMA_VERSION,
  EXPERIMENT_SCHEMA_VERSION_1_1,
  EXPERIMENT_SCHEMA_VERSIONS,
  ExperimentDefinitionV1Schema,
  ExperimentMetadataSchema,
  FaultDirectionSchema,
  LinkDirectionConfigSchema,
  LoadBalancerConfigSchema,
  LoadBalancerNodeSchema,
  NetworkLinkSchema,
  NodeSchema,
  PositionSchema,
  REPLICATION_ENGINE_COMPATIBILITY,
  RESILIENCE_ENGINE_COMPATIBILITY,
  RecordedCommandSchema,
  ReplicatedPrimaryConfigSchema,
  ReplicatedPrimaryNodeSchema,
  ReplicatedReplicaConfigSchema,
  ReplicatedReplicaNodeSchema,
  ReplicationConsistencyModeSchema,
  ResourceLimitsOverrideSchema,
  SUPPORTED_ENGINE_COMPATIBILITY,
  ScheduledFaultSchema,
  TerminationSchema,
  type ApplicationServerNode,
  type ClientNode,
  type DatabaseNode,
  type ExperimentDefinition,
  type ExperimentDefinitionV1,
  type ExperimentLink,
  type ExperimentNode,
  type ExperimentScheduledFault,
  type ExperimentSchemaVersion,
  type LinkDirectionConfig,
  type LoadBalancerNode,
  type ReplicatedPrimaryNode,
  type ReplicatedReplicaNode
} from "./experiment-schema.js";
export {
  createNodeComponent,
  hydrateExperiment,
  type CreateNodeComponentContext,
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
  hasReplicationFeatures,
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
  version: "0.4.0"
} as const;
