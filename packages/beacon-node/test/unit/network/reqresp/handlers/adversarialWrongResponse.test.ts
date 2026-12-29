import {PeerId} from "@libp2p/interface";
import {beforeEach, describe, expect, it, vi} from "vitest";
import {SecretKey, Signature, verify} from "@lodestar/native/blst";
import {ForkName} from "@lodestar/params";
import {ResponseOutgoing} from "@lodestar/reqresp";
import {ssz, sszTypesFor} from "@lodestar/types";
import {IBeaconChain} from "../../../../../src/chain/index.js";
import {IChainOptions} from "../../../../../src/chain/options.js";
import {withAdversarialWrongResponse} from "../../../../../src/network/reqresp/handlers/adversarialWrongResponse.js";
import {ReqRespMethod} from "../../../../../src/network/reqresp/types.js";

describe("withAdversarialWrongResponse", () => {
  const warn = vi.fn();
  const peerId = {toString: () => "peer"} as PeerId;
  const adversarialActiveSlots = {from: 2, to: 3};

  beforeEach(() => {
    warn.mockClear();
  });

  async function respond(
    opts: Partial<IChainOptions>,
    method: ReqRespMethod,
    fork: ForkName,
    honest: Uint8Array[],
    sent: Uint8Array[] = [],
    error?: Error
  ): Promise<Uint8Array[]> {
    const chain = {opts: {adversarialActiveSlots, ...opts}, logger: {warn}} as unknown as IBeaconChain;
    const handler = withAdversarialWrongResponse(chain, method, async function* () {
      for (const data of honest) yield {data, boundary: {fork, epoch: 0}} satisfies ResponseOutgoing;
      if (error) throw error;
    });
    for await (const {data} of handler({data: new Uint8Array(), version: 1}, peerId, "client")) sent.push(data);
    return sent;
  }

  function envelope(slot: number): Uint8Array {
    const signed = ssz.heze.SignedExecutionPayloadEnvelope.defaultValue();
    signed.message.payload.slotNumber = slot;
    signed.message.payload.gasLimit = 60_000_000;
    return ssz.heze.SignedExecutionPayloadEnvelope.serialize(signed);
  }

  it("changes the gas limit of the envelopes in the active slots", async () => {
    const honest = [1, 2, 3, 4].map(envelope);
    const method = ReqRespMethod.ExecutionPayloadEnvelopesByRange;
    const sent = await respond({adversarialReqrespWrongResponse: "envelopeGasLimit"}, method, ForkName.heze, honest);

    const gasLimits = (chunks: Uint8Array[]) =>
      chunks.map((data) => ssz.heze.SignedExecutionPayloadEnvelope.deserialize(data).message.payload.gasLimit);
    expect(gasLimits(sent)).toEqual([60_000_000, 60_000_001, 60_000_001, 60_000_000]);
    // The served bytes can belong to a cache
    expect(honest).toEqual([1, 2, 3, 4].map(envelope));
    expect(warn).toHaveBeenCalledExactlyOnceWith("ADVERSARIAL: reqresp.wrongResponse", {
      mode: "envelopeGasLimit",
      method,
      peer: "peer",
      client: "client",
      slots: "[2-3]",
    });
  });

  it.each([ForkName.heze, ForkName.izar])("changes nothing but the signature of a %s block", async (fork) => {
    const type = sszTypesFor<ForkName>(fork).SignedBeaconBlock;
    const secretKey = SecretKey.fromBytes(Buffer.alloc(32, 1));
    const message = Buffer.alloc(32, 2);
    const blsSignature = secretKey.sign(message).toBytes();
    const blocks = [1, 2].map((slot) => {
      const block = type.defaultValue();
      block.message.slot = slot;
      block.signature = fork === ForkName.izar ? Uint8Array.from(block.signature).fill(7) : blsSignature;
      return block;
    });

    const sent = await respond(
      {adversarialReqrespWrongResponse: "blockSignature"},
      ReqRespMethod.BeaconBlocksByRoot,
      fork,
      blocks.map((block) => type.serialize(block))
    );

    const [first, second] = sent.map((data) => type.deserialize(data));
    expect(type.equals(first, blocks[0])).toBe(true);
    expect(second.signature).not.toEqual(blocks[1].signature);
    expect(type.equals({...second, signature: blocks[1].signature}, blocks[1])).toBe(true);
    if (fork === ForkName.heze) {
      // Still a point of the group, so clients do not fail to decode it
      const wrongSignature = Signature.fromBytes(second.signature, true);
      expect(verify(message, secretKey.toPublicKey(), wrongSignature)).toBe(false);
    }
  });

  it("does not change the genesis block, which has no signature", async () => {
    const honest = [ssz.gloas.SignedBeaconBlock.serialize(ssz.gloas.SignedBeaconBlock.defaultValue())];
    const opts: Partial<IChainOptions> = {
      adversarialReqrespWrongResponse: "blockSignature",
      adversarialActiveSlots: undefined,
    };
    expect(await respond(opts, ReqRespMethod.BeaconBlocksByRange, ForkName.gloas, honest)).toEqual(honest);
    expect(warn).not.toHaveBeenCalled();
  });

  it.each([
    {served: [1, 2, 3, 4], sent: [1, 3, 4], slots: "[2]"},
    // Neither the first nor the last envelope is left out
    {served: [2, 3, 4], sent: [2, 4], slots: "[3]"},
    {served: [2, 3], sent: [2, 3], slots: null},
  ])("leaves out an envelope in the middle of $served", async ({served, sent, slots}) => {
    const method = ReqRespMethod.ExecutionPayloadEnvelopesByRange;
    const opts: Partial<IChainOptions> = {adversarialReqrespWrongResponse: "missingEnvelope"};
    const honest = served.map(envelope);

    expect(await respond(opts, method, ForkName.heze, honest)).toEqual(sent.map(envelope));
    expect(warn.mock.calls.map(([, context]) => context.slots)).toEqual(slots === null ? [] : [slots]);

    // Not drawn, or another kind of request
    warn.mockClear();
    expect(await respond({...opts, adversarialReqrespWrongResponseBps: 0}, method, ForkName.heze, honest)).toEqual(
      honest
    );
    expect(await respond(opts, ReqRespMethod.ExecutionPayloadEnvelopesByRoot, ForkName.heze, honest)).toEqual(honest);
    expect(warn).not.toHaveBeenCalled();
  });

  it("sends all envelopes before the error of the honest answer", async () => {
    const honest = [4, 5, 6].map(envelope);
    const sent: Uint8Array[] = [];
    const opts: Partial<IChainOptions> = {adversarialReqrespWrongResponse: "missingEnvelope"};
    const method = ReqRespMethod.ExecutionPayloadEnvelopesByRange;
    await expect(respond(opts, method, ForkName.heze, honest, sent, Error("no envelope"))).rejects.toThrow(
      "no envelope"
    );
    expect(sent).toEqual(honest);
  });

  it("leaves out the first column of the blocks in the active slots", async () => {
    const column = (slot: number, index: number): Uint8Array => {
      const sidecar = ssz.gloas.DataColumnSidecar.defaultValue();
      return ssz.gloas.DataColumnSidecar.serialize({...sidecar, slot, index});
    };
    const sent = await respond(
      {adversarialReqrespWrongResponse: "missingColumns"},
      ReqRespMethod.DataColumnSidecarsByRange,
      ForkName.izar,
      [1, 2, 3].flatMap((slot) => [column(slot, 5), column(slot, 9)])
    );
    expect(sent).toEqual([column(1, 5), column(1, 9), column(2, 9), column(3, 9)]);
  });
});
