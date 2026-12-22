import {createCipheriv} from "node:crypto";
import {bench, describe} from "@chainsafe/benchmark";
import {SerializedList} from "@chainsafe/ssz";
import {BYTES_PER_CELL, ForkName} from "@lodestar/params";
import {ssz} from "@lodestar/types";
import {GossipEncoding, GossipTopic, GossipType} from "../../../../src/network/gossip/index.js";
import {sszDeserialize} from "../../../../src/network/gossip/topic.js";

/**
 * Deserialization cost of the gossip topics that opt into `reuseBytes`
 * (https://github.com/ChainSafe/lodestar/issues/8870): the default copies every byte field out of
 * the message buffer, `reuseBytes` returns views into it instead.
 *
 * Run with: pnpm benchmark:files 'packages/beacon-node/test/perf/network/gossip/deserialize.test.ts'
 */
describe("network / gossip / sszDeserialize", () => {
  const encoding = GossipEncoding.ssz_snappy;
  const transactions = Array.from({length: 1000}, (_, index) => deterministicBytes(1024, 1, index));
  // A full mainnet column since BLOB_SCHEDULE epoch 419072 raised the limit to 21 blobs
  const blobsPerBlock = 21;

  const blockTopic: GossipTopic = {
    type: GossipType.beacon_block,
    boundary: {fork: ForkName.fulu, epoch: 0},
    encoding,
  };
  const block = ssz.fulu.SignedBeaconBlock.defaultValue();
  block.message.slot = 1;
  block.message.body.executionPayload.transactions = SerializedList.fromArray(transactions);
  const blockBytes = ssz.fulu.SignedBeaconBlock.serialize(block);

  const sidecarTopic: GossipTopic = {
    type: GossipType.data_column_sidecar,
    subnet: 0,
    boundary: {fork: ForkName.gloas, epoch: 0},
    encoding,
  };
  const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
  sidecar.slot = 1;
  sidecar.column = Array.from({length: blobsPerBlock}, (_, index) => deterministicBytes(BYTES_PER_CELL, 1, index));
  sidecar.kzgProofs = Array.from({length: blobsPerBlock}, (_, index) => deterministicBytes(48, 1, 512 + index));
  const sidecarBytes = ssz.gloas.DataColumnSidecar.serialize(sidecar);

  const payloadTopic: GossipTopic = {
    type: GossipType.execution_payload,
    boundary: {fork: ForkName.gloas, epoch: 0},
    encoding,
  };
  const envelope = ssz.gloas.SignedExecutionPayloadEnvelope.defaultValue();
  envelope.message.payload.slotNumber = 1;
  envelope.message.payload.transactions = SerializedList.fromArray(transactions);
  const envelopeBytes = ssz.gloas.SignedExecutionPayloadEnvelope.serialize(envelope);

  for (const {id, topic, bytes} of [
    {id: "beacon_block", topic: blockTopic, bytes: blockBytes},
    {id: "data_column_sidecar", topic: sidecarTopic, bytes: sidecarBytes},
    {id: "execution_payload", topic: payloadTopic, bytes: envelopeBytes},
  ]) {
    bench({
      id: `${id} - deserialize`,
      fn: () => {
        sszDeserialize(topic, bytes);
      },
    });

    bench({
      id: `${id} - deserialize reuseBytes`,
      fn: () => {
        sszDeserialize(topic, bytes, {reuseBytes: true});
      },
    });
  }
});

function deterministicBytes(length: number, slot: number, index: number): Uint8Array {
  const iv = Buffer.alloc(16);
  iv.writeUInt32LE(slot, 0);
  iv.writeUInt32LE(index, 4);
  return new Uint8Array(createCipheriv("aes-256-ctr", Buffer.alloc(32), iv).update(Buffer.alloc(length)));
}
