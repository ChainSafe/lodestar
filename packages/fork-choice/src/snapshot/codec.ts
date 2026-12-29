import {DataAvailabilityStatus} from "@lodestar/state-transition";
import {RootHex} from "@lodestar/types";
import {LodestarError, fromHex, toRootHex} from "@lodestar/utils";
import {CheckpointWithHex} from "../forkChoice/store.js";
import {ExecutionStatus, NULL_VOTE_INDEX, PayloadStatus} from "../protoArray/interface.js";
import {CheckpointWithBalances, ForkChoiceSnapshot, PtcVotesSnapshot, SnapshotNode} from "./types.js";

/**
 * Binary layout version of `ForkChoiceSnapshot`. Bump on any layout change, a reader rejects other versions and the
 * node falls back to starting from the finalized state.
 */
export const FORK_CHOICE_SNAPSHOT_VERSION = 2;

export enum ForkChoiceSnapshotErrorCode {
  UNSUPPORTED_VERSION = "FORK_CHOICE_SNAPSHOT_ERROR_UNSUPPORTED_VERSION",
  MALFORMED = "FORK_CHOICE_SNAPSHOT_ERROR_MALFORMED",
}

export type ForkChoiceSnapshotErrorType =
  | {code: ForkChoiceSnapshotErrorCode.UNSUPPORTED_VERSION; version: number}
  | {code: ForkChoiceSnapshotErrorCode.MALFORMED; reason: string};

export class ForkChoiceSnapshotError extends LodestarError<ForkChoiceSnapshotErrorType> {}

const EXECUTION_STATUSES = [
  ExecutionStatus.Valid,
  ExecutionStatus.Syncing,
  ExecutionStatus.PreMerge,
  ExecutionStatus.Invalid,
] as const;
const DATA_AVAILABILITY_STATUSES = [
  DataAvailabilityStatus.PreData,
  DataAvailabilityStatus.OutOfRange,
  DataAvailabilityStatus.Available,
  DataAvailabilityStatus.NotRequired,
] as const;
const PAYLOAD_STATUSES = [PayloadStatus.PENDING, PayloadStatus.EMPTY, PayloadStatus.FULL] as const;

const FLAG_TIMELINESS = 1;
const FLAG_PTC_TIMELINESS = 2;
const FLAG_IMPORTED_TIMELY = 4;
const FLAG_HAS_PARENT_BLOCK_HASH = 8;
const FLAG_HAS_EXECUTION_PAYLOAD = 16;

const NO_PARENT = 0xffffffff;
/** Validators whose latest message is the same (node, slot) pair share one dictionary entry */
const MAX_U16_VOTE_IDS = 0xffff;

export function encodeForkChoiceSnapshot(snapshot: ForkChoiceSnapshot): Uint8Array {
  const w = new Writer(estimateSize(snapshot));
  w.u32(FORK_CHOICE_SNAPSHOT_VERSION);
  w.u64(snapshot.currentSlot);
  w.checkpoint(snapshot.justified.checkpoint);
  w.u16Array(snapshot.justified.balances);
  // Most of the time the unrealized justified checkpoint is the justified one, skip its balances then
  const sharedBalances = snapshot.unrealizedJustified.balances === snapshot.justified.balances;
  w.checkpoint(snapshot.unrealizedJustified.checkpoint);
  w.u8(sharedBalances ? 1 : 0);
  if (!sharedBalances) w.u16Array(snapshot.unrealizedJustified.balances);
  w.checkpoint(snapshot.finalized);
  const roots = snapshot.finalizedBlockDependentRoots;
  w.u8(roots === null ? 0 : 1);
  if (roots !== null) {
    w.root(roots.blockRoot);
    w.root(roots.previous);
    w.root(roots.current);
  }
  w.checkpoint(snapshot.unrealizedFinalized);

  w.u32(snapshot.equivocatingIndices.length);
  for (const index of snapshot.equivocatingIndices) w.u32(index);

  w.u32(snapshot.nodes.length);
  for (const node of snapshot.nodes) writeNode(w, node);

  w.u32(snapshot.ptcVotes.length);
  for (const ptc of snapshot.ptcVotes) {
    w.root(ptc.blockRoot);
    w.bytes(ptc.timeliness);
    w.bytes(ptc.dataAvailability);
    w.bytes(ptc.attested);
  }

  writeVotes(w, snapshot.voteNextIndices, snapshot.voteNextSlots);
  return w.finish();
}

export function decodeForkChoiceSnapshot(bytes: Uint8Array): ForkChoiceSnapshot {
  const r = new Reader(bytes);
  const version = r.u32();
  if (version !== FORK_CHOICE_SNAPSHOT_VERSION) {
    throw new ForkChoiceSnapshotError({code: ForkChoiceSnapshotErrorCode.UNSUPPORTED_VERSION, version});
  }
  const currentSlot = r.u64();
  const justified: CheckpointWithBalances = {checkpoint: r.checkpoint(), balances: r.u16Array()};
  const unrealizedJustifiedCheckpoint = r.checkpoint();
  const unrealizedJustified: CheckpointWithBalances = {
    checkpoint: unrealizedJustifiedCheckpoint,
    balances: readFlag(r, "shared balances") ? justified.balances : r.u16Array(),
  };
  const finalized = r.checkpoint();
  const finalizedBlockDependentRoots = readFlag(r, "finalized dependent roots")
    ? {blockRoot: r.root(), previous: r.root(), current: r.root()}
    : null;
  const unrealizedFinalized = r.checkpoint();

  const equivocatingIndices = new Array<number>(r.length(4));
  for (let i = 0; i < equivocatingIndices.length; i++) equivocatingIndices[i] = r.u32();

  const nodes = new Array<SnapshotNode>(r.length(NODE_MIN_SIZE));
  for (let i = 0; i < nodes.length; i++) {
    const node = readNode(r);
    if (node.parent !== undefined && node.parent >= i) malformed(`node ${i} has parent ${node.parent} not before it`);
    nodes[i] = node;
  }

  const ptcVotes = new Array<PtcVotesSnapshot>(r.length(32 + 3 * 4));
  for (let i = 0; i < ptcVotes.length; i++) {
    ptcVotes[i] = {blockRoot: r.root(), timeliness: r.bytes(), dataAvailability: r.bytes(), attested: r.bytes()};
  }

  const {voteNextIndices, voteNextSlots} = readVotes(r, nodes.length);
  if (!r.done()) malformed(`${bytes.length - r.offset} trailing bytes`);

  return {
    currentSlot,
    justified,
    unrealizedJustified,
    finalized,
    finalizedBlockDependentRoots,
    unrealizedFinalized,
    equivocatingIndices,
    nodes,
    ptcVotes,
    voteNextIndices,
    voteNextSlots,
  };
}

function readFlag(r: Reader, name: string): boolean {
  const flag = r.u8();
  if (flag > 1) malformed(`${name} flag ${flag}`);
  return flag === 1;
}

/** slot + 4 roots + 4 checkpoints + flags + proposer + 3 enums + parent */
const NODE_MIN_SIZE = 8 + 4 * 32 + 4 * 40 + 1 + 4 + 3 + 4;

function writeNode(w: Writer, node: SnapshotNode): void {
  const hasExecutionPayload = node.executionPayloadBlockHash !== null;
  let flags = 0;
  if (node.timeliness) flags |= FLAG_TIMELINESS;
  if (node.ptcTimeliness) flags |= FLAG_PTC_TIMELINESS;
  if (node.importedTimely) flags |= FLAG_IMPORTED_TIMELY;
  if (node.parentBlockHash !== null) flags |= FLAG_HAS_PARENT_BLOCK_HASH;
  if (hasExecutionPayload) flags |= FLAG_HAS_EXECUTION_PAYLOAD;

  w.u64(node.slot);
  w.root(node.blockRoot);
  w.root(node.parentRoot);
  w.root(node.stateRoot);
  w.root(node.targetRoot);
  w.epochRoot(node.justifiedEpoch, node.justifiedRoot);
  w.epochRoot(node.finalizedEpoch, node.finalizedRoot);
  w.epochRoot(node.unrealizedJustifiedEpoch, node.unrealizedJustifiedRoot);
  w.epochRoot(node.unrealizedFinalizedEpoch, node.unrealizedFinalizedRoot);
  w.u8(flags);
  w.u32(node.proposerIndex);
  w.u8(PAYLOAD_STATUSES.indexOf(node.payloadStatus));
  w.u8(EXECUTION_STATUSES.indexOf(node.executionStatus));
  w.u8(DATA_AVAILABILITY_STATUSES.indexOf(node.dataAvailabilityStatus));
  w.u32(node.parent ?? NO_PARENT);
  if (node.parentBlockHash !== null) w.root(node.parentBlockHash);
  if (node.executionPayloadBlockHash !== null) {
    w.root(node.executionPayloadBlockHash);
    w.u64(node.executionPayloadNumber);
    w.u64(node.executionPayloadGasLimit);
  }
}

function readNode(r: Reader): SnapshotNode {
  const slot = r.u64();
  const blockRoot = r.root();
  const parentRoot = r.root();
  const stateRoot = r.root();
  const targetRoot = r.root();
  const [justifiedEpoch, justifiedRoot] = r.epochRoot();
  const [finalizedEpoch, finalizedRoot] = r.epochRoot();
  const [unrealizedJustifiedEpoch, unrealizedJustifiedRoot] = r.epochRoot();
  const [unrealizedFinalizedEpoch, unrealizedFinalizedRoot] = r.epochRoot();
  const flags = r.u8();
  const proposerIndex = r.u32();
  const payloadStatus = r.enumValue(PAYLOAD_STATUSES, "payloadStatus");
  const executionStatus = r.enumValue(EXECUTION_STATUSES, "executionStatus");
  const dataAvailabilityStatus = r.enumValue(DATA_AVAILABILITY_STATUSES, "dataAvailabilityStatus");
  const parentIndex = r.u32();
  const parentBlockHash = flags & FLAG_HAS_PARENT_BLOCK_HASH ? r.root() : null;

  const common = {
    slot,
    blockRoot,
    parentRoot,
    stateRoot,
    targetRoot,
    justifiedEpoch,
    justifiedRoot,
    finalizedEpoch,
    finalizedRoot,
    unrealizedJustifiedEpoch,
    unrealizedJustifiedRoot,
    unrealizedFinalizedEpoch,
    unrealizedFinalizedRoot,
    timeliness: (flags & FLAG_TIMELINESS) !== 0,
    ptcTimeliness: (flags & FLAG_PTC_TIMELINESS) !== 0,
    importedTimely: (flags & FLAG_IMPORTED_TIMELY) !== 0,
    proposerIndex,
    payloadStatus,
    parentBlockHash,
    parent: parentIndex === NO_PARENT ? undefined : parentIndex,
  };

  if (flags & FLAG_HAS_EXECUTION_PAYLOAD) {
    if (executionStatus === ExecutionStatus.PreMerge) malformed(`PreMerge node ${blockRoot} has a payload`);
    return {
      ...common,
      executionPayloadBlockHash: r.root(),
      executionPayloadNumber: r.u64(),
      executionPayloadGasLimit: r.u64(),
      executionStatus,
      dataAvailabilityStatus,
    };
  }
  if (executionStatus !== ExecutionStatus.PreMerge || dataAvailabilityStatus !== DataAvailabilityStatus.PreData) {
    malformed(`node ${blockRoot} without a payload is not PreMerge`);
  }
  return {
    ...common,
    executionPayloadBlockHash: null,
    executionStatus: ExecutionStatus.PreMerge,
    dataAvailabilityStatus: DataAvailabilityStatus.PreData,
  };
}

/**
 * Votes are dictionary encoded: the distinct (node index, slot) pairs, then one id per validator. Validators vote for
 * few distinct pairs, so the ids fit in 16 bits and compress well.
 */
function writeVotes(w: Writer, indices: Uint32Array, slots: Uint32Array): void {
  const idBySlotByIndex = new Map<number, Map<number, number>>();
  const ids = new Uint32Array(indices.length);
  const distinct: number[] = [];
  for (let i = 0; i < indices.length; i++) {
    const index = indices[i];
    // A NULL vote keeps its slot, newer votes are still compared against it
    const slot = slots[i];
    let idBySlot = idBySlotByIndex.get(index);
    if (idBySlot === undefined) {
      idBySlot = new Map();
      idBySlotByIndex.set(index, idBySlot);
    }
    let id = idBySlot.get(slot);
    if (id === undefined) {
      id = distinct.length / 2;
      idBySlot.set(slot, id);
      distinct.push(index, slot);
    }
    ids[i] = id;
  }

  const distinctCount = distinct.length / 2;
  w.u32(distinctCount);
  for (const value of distinct) w.u32(value);
  w.u32(ids.length);
  if (distinctCount <= MAX_U16_VOTE_IDS) {
    w.u8(2);
    for (const id of ids) w.u16(id);
  } else {
    w.u8(4);
    for (const id of ids) w.u32(id);
  }
}

function readVotes(r: Reader, nodeCount: number): {voteNextIndices: Uint32Array; voteNextSlots: Uint32Array} {
  const distinctCount = r.length(8);
  const distinctIndices = new Uint32Array(distinctCount);
  const distinctSlots = new Uint32Array(distinctCount);
  for (let i = 0; i < distinctCount; i++) {
    const nodeIndex = r.u32();
    if (nodeIndex !== NULL_VOTE_INDEX && nodeIndex >= nodeCount) malformed(`vote for node ${nodeIndex} out of range`);
    distinctIndices[i] = nodeIndex;
    distinctSlots[i] = r.u32();
  }

  const validatorCount = r.length(2);
  const idSize = r.u8();
  if (idSize !== 2 && idSize !== 4) malformed(`vote id size ${idSize}`);
  const voteNextIndices = new Uint32Array(validatorCount);
  const voteNextSlots = new Uint32Array(validatorCount);
  for (let i = 0; i < validatorCount; i++) {
    const id = idSize === 2 ? r.u16() : r.u32();
    if (id >= distinctCount) malformed(`vote id ${id} out of range`);
    voteNextIndices[i] = distinctIndices[id];
    voteNextSlots[i] = distinctSlots[id];
  }
  return {voteNextIndices, voteNextSlots};
}

/** Encoded size for the common case, so the writer allocates once. It grows when votes are unusually spread out */
function estimateSize(snapshot: ForkChoiceSnapshot): number {
  // parentBlockHash, then execution payload hash, number and gas limit
  const nodeOptionalFields = 32 + 32 + 8 + 8;
  let ptcSize = 0;
  for (const ptc of snapshot.ptcVotes) {
    ptcSize += 32 + 3 * 4 + ptc.timeliness.length + ptc.dataAvailability.length + ptc.attested.length;
  }
  const fixedFields = 1024;
  return (
    fixedFields +
    2 * (snapshot.justified.balances.length + snapshot.unrealizedJustified.balances.length) +
    4 * snapshot.equivocatingIndices.length +
    (NODE_MIN_SIZE + nodeOptionalFields) * snapshot.nodes.length +
    ptcSize +
    2 * snapshot.voteNextIndices.length
  );
}

function malformed(reason: string): never {
  throw new ForkChoiceSnapshotError({code: ForkChoiceSnapshotErrorCode.MALFORMED, reason});
}

class Writer {
  private buf: Uint8Array;
  private view: DataView;
  private offset = 0;

  constructor(initialSize: number) {
    this.buf = new Uint8Array(initialSize);
    this.view = new DataView(this.buf.buffer);
  }

  u8(value: number): void {
    this.reserve(1);
    this.view.setUint8(this.offset, value);
    this.offset += 1;
  }

  u16(value: number): void {
    this.reserve(2);
    this.view.setUint16(this.offset, value, true);
    this.offset += 2;
  }

  u32(value: number): void {
    this.reserve(4);
    this.view.setUint32(this.offset, value, true);
    this.offset += 4;
  }

  u64(value: number): void {
    if (!Number.isSafeInteger(value) || value < 0) throw Error(`Not a u64: ${value}`);
    this.reserve(8);
    this.view.setUint32(this.offset, value % 2 ** 32, true);
    this.view.setUint32(this.offset + 4, Math.floor(value / 2 ** 32), true);
    this.offset += 8;
  }

  root(hex: RootHex): void {
    this.raw(fromHex(hex), 32);
  }

  epochRoot(epoch: number, root: RootHex): void {
    this.u64(epoch);
    this.root(root);
  }

  checkpoint(checkpoint: CheckpointWithHex): void {
    this.epochRoot(checkpoint.epoch, checkpoint.rootHex);
  }

  bytes(data: Uint8Array): void {
    this.u32(data.length);
    this.raw(data, data.length);
  }

  u16Array(data: Uint16Array): void {
    this.u32(data.length);
    this.reserve(2 * data.length);
    for (let i = 0; i < data.length; i++) this.view.setUint16(this.offset + 2 * i, data[i], true);
    this.offset += 2 * data.length;
  }

  finish(): Uint8Array {
    return this.buf.subarray(0, this.offset);
  }

  private raw(data: Uint8Array, expectedLength: number): void {
    if (data.length !== expectedLength) throw Error(`Expected ${expectedLength} bytes, got ${data.length}`);
    this.reserve(data.length);
    this.buf.set(data, this.offset);
    this.offset += data.length;
  }

  private reserve(size: number): void {
    if (this.offset + size <= this.buf.length) return;
    const grown = new Uint8Array(Math.max(this.buf.length * 2, this.offset + size));
    grown.set(this.buf.subarray(0, this.offset));
    this.buf = grown;
    this.view = new DataView(grown.buffer);
  }
}

class Reader {
  offset = 0;
  private readonly view: DataView;

  constructor(private readonly buf: Uint8Array) {
    this.view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  }

  done(): boolean {
    return this.offset === this.buf.length;
  }

  u8(): number {
    this.require(1);
    return this.view.getUint8(this.offset++);
  }

  u16(): number {
    this.require(2);
    const value = this.view.getUint16(this.offset, true);
    this.offset += 2;
    return value;
  }

  u32(): number {
    this.require(4);
    const value = this.view.getUint32(this.offset, true);
    this.offset += 4;
    return value;
  }

  u64(): number {
    const lo = this.u32();
    const hi = this.u32();
    if (hi >= 2 ** 21) malformed("u64 above the safe integer range");
    return hi * 2 ** 32 + lo;
  }

  /** A count of items, bounded by the remaining bytes so a corrupt count cannot trigger a huge allocation */
  length(minItemSize: number): number {
    const count = this.u32();
    if (count * minItemSize > this.buf.length - this.offset) malformed(`count ${count} exceeds remaining bytes`);
    return count;
  }

  root(): RootHex {
    this.require(32);
    const root = toRootHex(this.buf.subarray(this.offset, this.offset + 32));
    this.offset += 32;
    return root;
  }

  epochRoot(): [number, RootHex] {
    return [this.u64(), this.root()];
  }

  checkpoint(): CheckpointWithHex {
    const [epoch, rootHex] = this.epochRoot();
    return {epoch, root: fromHex(rootHex), rootHex};
  }

  bytes(): Uint8Array {
    const length = this.length(1);
    const data = this.buf.slice(this.offset, this.offset + length);
    this.offset += length;
    return data;
  }

  u16Array(): Uint16Array {
    const length = this.length(2);
    const data = new Uint16Array(length);
    for (let i = 0; i < length; i++) data[i] = this.view.getUint16(this.offset + 2 * i, true);
    this.offset += 2 * length;
    return data;
  }

  enumValue<T>(values: readonly T[], name: string): T {
    const index = this.u8();
    if (index >= values.length) malformed(`${name} ${index} out of range`);
    return values[index];
  }

  private require(size: number): void {
    if (this.offset + size > this.buf.length) malformed("unexpected end of data");
  }
}
