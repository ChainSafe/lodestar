// Export generic RestApi server for CLI

export {ServiceNotReady} from "./api/impl/errors.js";
export type {RestApiServerMetrics, RestApiServerModules, RestApiServerOpts} from "./api/rest/base.js";
export {RestApiServer} from "./api/rest/base.js";
export {persistAnchorState} from "./chain/index.js";
export {OrbitDutyTelemetry} from "./chain/pq/telemetry/duty.js";
export {
  type OtlpEnv,
  OtlpPqTelemetryExporter,
  createPqTelemetryMetrics,
  logOtelDiagnostics,
  readOtlpEnv,
} from "./chain/pq/telemetry/exporter.js";
export {TelemetrySession} from "./chain/pq/telemetry/session.js";
export {UNKNOWN_DEPLOYMENT_REF} from "./chain/pq/telemetry/types.js";
export {parseVoteSlotPositions} from "./chain/pq/telemetry/votes.js";
export {DbCPStateDatastore} from "./chain/stateCache/datastore/db.js";
export {FileCPStateDatastore} from "./chain/stateCache/datastore/file.js";
export {BeaconDb, type IBeaconDb} from "./db/index.js";
// Export execution engine to make it usable by builder
export {
  ExecutionEngineError,
  ExecutionEngineErrorCode,
  ExecutionPayloadStatus,
  initializeExecutionEngine,
} from "./execution/index.js";
// Export metrics utilities to de-duplicate validator metrics
export {
  type HttpMetricsServer,
  RegistryMetricCreator,
  collectNodeJSMetrics,
  getHttpMetricsServer,
} from "./metrics/index.js";
// Export monitoring service to make it usable by validator
export {MonitoringService} from "./monitoring/index.js";
export {type NodeJsLibp2pOpts, createNodeJsLibp2p} from "./network/index.js";
export * from "./node/index.js";
// Export type util for CLI - TEMP move to lodestar-types eventually
export {getStateSlotFromBytes, getStateTypeFromBytes} from "./util/multifork.js";
