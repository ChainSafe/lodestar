import {XMSS_SIGNATURE_SIZE} from "@lodestar/params";
import {
  computeEpochAtSlot,
  createIndexedSignatureSetFromComponents,
  getPayloadAttestationDataSigningRoot,
  isStatePostGloas,
} from "@lodestar/state-transition";
import {RootHex, gloas, ssz} from "@lodestar/types";
import {toRootHex} from "@lodestar/utils";
import {GossipAction, PayloadAttestationError, PayloadAttestationErrorCode} from "../errors/index.js";
import {IBeaconChain} from "../index.js";
import {verifyXmssSignatureSet} from "../xmss.js";

export type PayloadAttestationValidationResult = {
  attDataRootHex: RootHex;
  validatorCommitteeIndices: number[];
};

export async function validateApiPayloadAttestationMessage(
  chain: IBeaconChain,
  payloadAttestationMessage: gloas.PayloadAttestationMessage
): Promise<PayloadAttestationValidationResult> {
  const prioritizeBls = true;
  return validatePayloadAttestationMessage(chain, payloadAttestationMessage, prioritizeBls);
}

export async function validateGossipPayloadAttestationMessage(
  chain: IBeaconChain,
  payloadAttestationMessage: gloas.PayloadAttestationMessage
): Promise<PayloadAttestationValidationResult> {
  return validatePayloadAttestationMessage(chain, payloadAttestationMessage);
}

async function validatePayloadAttestationMessage(
  chain: IBeaconChain,
  payloadAttestationMessage: gloas.PayloadAttestationMessage,
  prioritizeBls = false
): Promise<PayloadAttestationValidationResult> {
  const {data, validatorIndex} = payloadAttestationMessage;
  // [Modified in PQ:EIP8530] Izar payload attestations carry leanXMSS signatures
  const isIzarMessage = payloadAttestationMessage.signature.length === XMSS_SIGNATURE_SIZE;

  // [REJECT] The payload attestation slot is at or after the Gloas fork.
  if (computeEpochAtSlot(data.slot) < chain.config.GLOAS_FORK_EPOCH) {
    throw new PayloadAttestationError(GossipAction.REJECT, {
      code: PayloadAttestationErrorCode.PRE_GLOAS_SLOT,
      slot: data.slot,
    });
  }

  // [Modified in PQ:EIP8558]
  // [REJECT] The payload attestation's slot is at or after the Izar fork
  if (isIzarMessage && computeEpochAtSlot(data.slot) < chain.config.IZAR_FORK_EPOCH) {
    throw new PayloadAttestationError(GossipAction.REJECT, {
      code: PayloadAttestationErrorCode.PRE_IZAR_SLOT,
      slot: data.slot,
    });
  }

  // [IGNORE] The message's slot is for the current slot (with a `MAXIMUM_GOSSIP_CLOCK_DISPARITY` allowance), i.e. `data.slot == current_slot`.
  if (!chain.clock.isCurrentSlotGivenGossipDisparity(data.slot)) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.NOT_CURRENT_SLOT,
      currentSlot: chain.clock.currentSlot,
      slot: data.slot,
    });
  }

  // [IGNORE] The `payload_attestation_message` is the first valid message received
  // for the slot from the validator with index `payload_attestation_message.validator_index`.
  if (chain.seenPayloadAttesters.isKnown(data.slot, validatorIndex)) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.PAYLOAD_ATTESTATION_ALREADY_KNOWN,
      validatorIndex,
      slot: data.slot,
      blockRoot: toRootHex(data.beaconBlockRoot),
    });
  }

  // [IGNORE] The message's block `data.beacon_block_root` has been seen (via
  // gossip or non-gossip sources) (a client MAY queue attestation for processing
  // once the block is retrieved. Note a client might want to request payload after).
  const block = chain.forkChoice.getBlockDefaultStatus(data.beaconBlockRoot);
  if (!block) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.UNKNOWN_BLOCK_ROOT,
      blockRoot: toRootHex(data.beaconBlockRoot),
    });
  }

  // [IGNORE] The block referenced by `data.beacon_block_root` is at slot `data.slot`,
  // i.e. the block has `block.slot == data.slot`.
  if (block.slot !== data.slot) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.INVALID_BLOCK_SLOT,
      blockRoot: toRootHex(data.beaconBlockRoot),
      blockSlot: block.slot,
      slot: data.slot,
    });
  }

  // [REJECT] The message's block `data.beacon_block_root` passes validation.
  // TODO GLOAS: implement this. Technically if we cannot get proto block from fork choice,
  // it is possible that the block didn't pass the validation

  // block.slot === data.slot is enforced above, so use the block's post-state directly to avoid
  // getting through regen queue
  const state = chain.regen.getStateSync(block.stateRoot);
  if (state == null) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.UNKNOWN_BLOCK_ROOT,
      blockRoot: toRootHex(data.beaconBlockRoot),
    });
  }

  if (!isStatePostGloas(state)) {
    throw new Error(`Expected gloas+ state for payload attestation validation, got fork=${state.forkName}`);
  }

  // [REJECT] The message's validator index is within the payload committee in
  // `get_ptc(state, data.slot)`. The `state` is the post-state of the attested block,
  // so the committee is the one of the block's branch, as in fork choice.
  // The validator may occupy multiple PTC positions because `compute_ptc` samples
  // by effective balance — collect all of them so duplicate votes are counted.
  const validatorCommitteeIndices = state.getIndicesInPayloadTimelinessCommittee(validatorIndex, data.slot);

  if (validatorCommitteeIndices.length === 0) {
    throw new PayloadAttestationError(GossipAction.REJECT, {
      code: PayloadAttestationErrorCode.INVALID_ATTESTER,
      attesterIndex: validatorIndex,
    });
  }

  // [REJECT] `payload_attestation_message.signature` is valid with respect to the validator's public key.
  const signatureSet = createIndexedSignatureSetFromComponents(
    validatorIndex,
    getPayloadAttestationDataSigningRoot(chain.config, data),
    payloadAttestationMessage.signature
  );

  const isValid = isIzarMessage
    ? verifyXmssSignatureSet(chain.pubkeyCache, signatureSet)
    : await chain.bls.verifySignatureSets([signatureSet], {batchable: true, priority: prioritizeBls});
  if (!isValid) {
    throw new PayloadAttestationError(GossipAction.REJECT, {
      code: PayloadAttestationErrorCode.INVALID_SIGNATURE,
    });
  }

  // Re-check after the await: concurrent messages from the same validator all pass the check above
  if (chain.seenPayloadAttesters.isKnown(data.slot, validatorIndex)) {
    throw new PayloadAttestationError(GossipAction.IGNORE, {
      code: PayloadAttestationErrorCode.PAYLOAD_ATTESTATION_ALREADY_KNOWN,
      validatorIndex,
      slot: data.slot,
      blockRoot: toRootHex(data.beaconBlockRoot),
    });
  }

  // Valid
  chain.seenPayloadAttesters.add(data.slot, validatorIndex);

  return {
    attDataRootHex: toRootHex(ssz.gloas.PayloadAttestationData.hashTreeRoot(data)),
    validatorCommitteeIndices,
  };
}
