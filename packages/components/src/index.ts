export {
  ApplicationServerComponent,
  type AppReadRoutingPolicy,
  type ApplicationServerOptions
} from "./app-server.js";
export {
  ClientWorkloadComponent,
  type ClientWorkloadOptions,
  type SessionWatermarkEntry
} from "./client.js";
export { DatabaseComponent, type DatabaseOptions } from "./database.js";
export { LoadBalancerComponent, type LoadBalancerOptions } from "./load-balancer.js";
export {
  MessageQueueComponent,
  type DeadLetterRecord,
  type DlqRetentionPolicy,
  type InFlightDeliveryEntry,
  type MessageQueueOptions,
  type QueueDeliveryGuarantee,
  type QueueDurabilityMode,
  type QueueOverflowPolicy,
  type QueueProducerAckMode,
  type QueuedMessageItem
} from "./message-queue.js";
export {
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  cloneAndValidateEnvelope,
  sendOverLink,
  type ClientReplicationObservation,
  type ClientReplicationSink,
  type InFlightMessageTelemetry,
  type LinkDirectionTelemetry,
  type LinkTelemetrySnapshot,
  type MessageKind,
  type NetworkEnvelope,
  type NetworkTransmitter,
  type NodeTelemetrySnapshot,
  type OperationKind,
  type ReplicationConsistencyMode,
  type ReplicationEnvelopeMeta,
  type ReplicationLogEntryMeta,
  type SimulationMetricsSink
} from "./messages.js";
export { COMPONENT_MODEL_DOCS, type ComponentModelDoc } from "./model-docs.js";
export {
  BidirectionalNetworkLinkComponent,
  type BidirectionalNetworkLinkOptions,
  type LinkDirectionOptions
} from "./network-link.js";

export const COMPONENTS_PACKAGE_INFO = {
  packageName: "@paradox/components",
  version: "0.5.0"
} as const;
