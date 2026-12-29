import {LevelDbControllerMetrics} from "@lodestar/db";
import {Slot} from "@lodestar/types";
import type {IDataColumnStore} from "./dataColumnStore.js";
import type {FlatFileStoreMetrics} from "./flatFileStore/metrics.js";
import {CheckpointStateRepository} from "./repositories/checkpointState.js";
import {CustodyUpdateRepository} from "./repositories/custodyUpdate.js";
import {EarliestAvailableSlotRepository} from "./repositories/earliestAvailableSlot.js";
import {
  AttesterSlashingRepository,
  BLSToExecutionChangeRepository,
  BestLightClientUpdateRepository,
  BlobSidecarsArchiveRepository,
  BlobSidecarsRepository,
  BlockArchiveRepository,
  BlockRepository,
  CheckpointHeaderRepository,
  DataColumnSidecarArchiveRepository,
  DataColumnSidecarRepository,
  ExecutionPayloadEnvelopeArchiveRepository,
  ExecutionPayloadEnvelopeRepository,
  ProposerPreferencesRepository,
  ProposerSlashingRepository,
  StateArchiveRepository,
  SyncCommitteeRepository,
  SyncCommitteeWitnessRepository,
  VoluntaryExitRepository,
} from "./repositories/index.js";

/**
 * The DB service manages the data layer of the beacon chain
 * The exposed methods do not refer to the underlying data engine,
 * but instead expose relevant beacon chain objects
 */
export interface IBeaconDb {
  // unfinalized blocks
  block: BlockRepository;
  // finalized blocks
  blockArchive: BlockArchiveRepository;

  blobSidecars: BlobSidecarsRepository;
  blobSidecarsArchive: BlobSidecarsArchiveRepository;
  dataColumnSidecar: DataColumnSidecarRepository;
  dataColumnSidecarArchive: DataColumnSidecarArchiveRepository;

  executionPayloadEnvelope: ExecutionPayloadEnvelopeRepository;
  executionPayloadEnvelopeArchive: ExecutionPayloadEnvelopeArchiveRepository;

  // finalized states
  stateArchive: StateArchiveRepository;
  // checkpoint states
  checkpointState: CheckpointStateRepository;
  earliestAvailableSlot: EarliestAvailableSlotRepository;
  custodyUpdate: CustodyUpdateRepository;

  // op pool
  voluntaryExit: VoluntaryExitRepository;
  proposerSlashing: ProposerSlashingRepository;
  proposerPreferences: ProposerPreferencesRepository;
  attesterSlashing: AttesterSlashingRepository;
  blsToExecutionChange: BLSToExecutionChangeRepository;

  // lightclient
  bestLightClientUpdate: BestLightClientUpdateRepository;
  checkpointHeader: CheckpointHeaderRepository;
  syncCommittee: SyncCommitteeRepository;
  syncCommitteeWitness: SyncCommitteeWitnessRepository;

  dataColumns: IDataColumnStore;
  /** Highest legacy column slot at startup; later archival writes the block-root index first. */
  readonly lastLegacyArchiveSlot: Slot | null;
  init(): Promise<void>;

  compactLegacyDataColumns(prunedBeforeSlot: Slot, minSizeBytes?: number): Promise<void>;

  pruneHotDb(opts?: {keepBlobSidecars?: boolean}): Promise<void>;

  deleteDeprecatedEth1Data(): Promise<void>;

  /**  Close the connection to the db instance and close the db store. */
  close(): Promise<void>;
  /** To inject metrics after CLI initialization */
  setMetrics(metrics: LevelDbControllerMetrics, flatFileStoreMetrics?: FlatFileStoreMetrics | null): void;
}
