import {stat} from "node:fs/promises";
import path from "node:path";
import {phase0} from "@lodestar/types";
import {fromHex, toHex} from "@lodestar/utils";
import {atomicWrite, removePartFiles} from "../../../db/flatFileStore/atomicWrite.js";
import {ensureDir, readFile, readFileNames, removeFile} from "../../../util/file.js";
import {CHECKPOINT_KEY_LENGTH, DATASTORE_KEY_LENGTH, getLatestSafeDatastoreKey, toDatastoreKey} from "./db.js";
import {CPStateDatastore, DatastoreKey} from "./types.js";

const CHECKPOINT_STATES_FOLDER = "checkpoint_states";
/** `0x` prefixed hex of a key */
const CHECKPOINT_FILE_NAME_LENGTHS = [CHECKPOINT_KEY_LENGTH, DATASTORE_KEY_LENGTH].map((length) => 2 + 2 * length);

/**
 * Implementation of CPStateDatastore using file system, this is beneficial for debugging.
 */
export class FileCPStateDatastore implements CPStateDatastore {
  private readonly folderPath: string;

  constructor(dataDir: string) {
    // service deployment: `/beacon/checkpoint_states`
    // docker deployment: `/data/checkpoint_states`
    this.folderPath = path.join(dataDir, CHECKPOINT_STATES_FOLDER);
  }

  async init(): Promise<void> {
    try {
      await ensureDir(this.folderPath);
      await removePartFiles(this.folderPath);
    } catch (_) {
      // do nothing
    }
  }

  async write(cpKey: phase0.Checkpoint, stateRoot: Uint8Array, stateBytes: Uint8Array): Promise<DatastoreKey> {
    const key = toDatastoreKey(cpKey, stateRoot);
    const filePath = path.join(this.folderPath, toHex(key));
    const exists = await stat(filePath).then(
      () => true,
      () => false
    );
    // Atomic since the next run may reuse the file
    if (!exists) await atomicWrite(filePath, stateBytes);
    return key;
  }

  async remove(key: DatastoreKey): Promise<void> {
    const filePath = path.join(this.folderPath, toHex(key));
    await removeFile(filePath);
  }

  async read(key: DatastoreKey): Promise<Uint8Array | null> {
    const filePath = path.join(this.folderPath, toHex(key));
    return readFile(filePath);
  }

  async readLatestSafe(): Promise<Uint8Array | null> {
    const allKeys = await this.readKeys();
    if (allKeys.length === 0) return null;

    return getLatestSafeDatastoreKey(allKeys, this.read.bind(this));
  }

  async readKeys(): Promise<DatastoreKey[]> {
    const fileNames = await readFileNames(this.folderPath);
    return fileNames
      .filter((fileName) => fileName.startsWith("0x") && CHECKPOINT_FILE_NAME_LENGTHS.includes(fileName.length))
      .map((fileName) => fromHex(fileName));
  }
}
