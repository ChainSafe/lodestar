import {phase0} from "@lodestar/types";

/**
 * Serialized checkpoint followed by the root of its state, so that the bytes can be verified once loaded. The root is
 * missing in keys written by older versions.
 */
export type DatastoreKey = Uint8Array;

// Make this generic to support testing
export interface CPStateDatastore {
  write: (cpKey: phase0.Checkpoint, stateRoot: Uint8Array, stateBytes: Uint8Array) => Promise<DatastoreKey>;
  remove: (key: DatastoreKey) => Promise<void>;
  read: (key: DatastoreKey) => Promise<Uint8Array | null>;
  readLatestSafe: () => Promise<Uint8Array | null>;
  readKeys: () => Promise<DatastoreKey[]>;
  init?: () => Promise<void>;
}
