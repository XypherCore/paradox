export { ApplicationServerComponent, type ApplicationServerOptions } from "./app-server.js";
export { ClientWorkloadComponent, type ClientWorkloadOptions } from "./client.js";
export { DatabaseComponent, type DatabaseOptions } from "./database.js";
export { LoadBalancerComponent, type LoadBalancerOptions } from "./load-balancer.js";
export {
  LinkDirectory,
  NODE_DELIVERY_EVENT_KIND,
  sendOverLink,
  type InFlightMessageTelemetry,
  type LinkDirectionTelemetry,
  type LinkTelemetrySnapshot,
  type MessageKind,
  type NetworkEnvelope,
  type NetworkTransmitter,
  type NodeTelemetrySnapshot,
  type OperationKind,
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
  version: "0.3.0"
} as const;
