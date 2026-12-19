import {ApiError} from "@lodestar/api/server";

export {ApiError};

export class StateNotFound extends ApiError {
  constructor() {
    super(404, "State not found");
  }
}
export class DataNotAvailable extends ApiError {
  constructor() {
    super(404, "Requested data cannot be served");
  }
}

export class ValidationError extends ApiError {
  dataPath?: string;
  constructor(message?: string, dataPath?: string) {
    super(400, message);
    this.dataPath = dataPath;
  }
}

// Spec requires 503 - https://github.com/ethereum/beacon-APIs/blob/e68a954e1b6f6eb5421abf4532c171ce301c6b2e/types/http.yaml#L62
export class NodeIsSyncing extends ApiError {
  constructor(statusMsg: string) {
    super(503, `Node is syncing - ${statusMsg}`);
  }
}

/**
 * From Izar an aggregator has nothing to broadcast when an aggregate it has received includes all of its attesters
 * https://github.com/ethereum/consensus-specs/blob/4aa9b2e5dcb4062f6314ec48a780c80ff5673287/specs/_features/pq/validator.md#broadcast-aggregate
 */
export class AggregateAlreadySeen extends ApiError {
  constructor(message: string) {
    super(404, message);
  }
}

/**
 * A service that is not ready to serve the request yet, e.g. while it is starting up. Expected to happen for every
 * request until it is ready, the REST API server logs it at debug instead of as a warning
 */
export class ServiceNotReady extends ApiError {
  constructor(message: string) {
    super(503, message);
  }
}

// Error thrown by beacon node APIs that are only supported by distributed validator middleware clients
// For example https://github.com/ethereum/beacon-APIs/blob/f087fbf2764e657578a6c29bdf0261b36ee8db1e/apis/validator/beacon_committee_selections.yaml
export class OnlySupportedByDVT extends ApiError {
  constructor() {
    super(501, "Only supported by distributed validator middleware clients");
  }
}

// Error thrown when processing multiple items failed - https://github.com/ethereum/beacon-APIs/blob/e7f7d70423b0abfe9d9f33b701be2ec03e44eb02/types/http.yaml#L175
export class IndexedError extends ApiError {
  failures: FailureList;

  constructor(message: string, failures: FailureList) {
    super(400, message);

    this.failures = failures.sort((a, b) => a.index - b.index);
  }
}

export type FailureList = {index: number; message: string}[];
