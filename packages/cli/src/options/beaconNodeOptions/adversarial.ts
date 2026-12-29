import {defaultOptions} from "@lodestar/beacon-node";
import {BASIS_POINTS} from "@lodestar/params";
import {CliCommandOptions} from "@lodestar/utils";
import {YargsError} from "../../util/index.js";

const DEFAULT_LAST_SLOT_PROPOSAL_DELAY_BPS = 4_000;

type AdversarialChainDefaults = {
  adversarialReorgDelayLastSlotProposal?: boolean;
  adversarialReorgLastSlotProposalDelayBps?: number;
  adversarialReorgBuildOnParentInLastSlot?: boolean;
};

const chainDefaults = defaultOptions.chain as typeof defaultOptions.chain & AdversarialChainDefaults;

// ADVERSARIAL (devnet test only): malicious ePBS behaviors for the deathstar build, grouped by
// attack topic (adversarial.<topic>.<behavior>). Flags are hidden, default OFF via defaultChainOptions,
// and consumed into the chain options bag by chain.parseArgs. This build must never touch a real network.
export type AdversarialArgs = {
  "adversarial.activeSlots"?: string;
  "adversarial.reorg.buildOnEmpty"?: boolean;
  "adversarial.reorg.omitPtcAttestations"?: boolean;
  "adversarial.reorg.delayLastSlotProposal"?: boolean;
  "adversarial.reorg.lastSlotProposalDelayBps"?: number;
  "adversarial.reorg.buildOnParentInLastSlot"?: boolean;
  "adversarial.bid.blockHashEqualsParentStall"?: boolean;
  "adversarial.bid.blockHashEqualsParentMisclassify"?: boolean;
  "adversarial.delay.blockAfterEnvelope"?: boolean;
  "adversarial.delay.blockAfterEnvelopeMs"?: number;
  "adversarial.delay.firstPeersBps"?: number;
  "adversarial.delay.otherPeersBps"?: number;
  "adversarial.spam.unknownRootEnvelopes"?: boolean;
  "adversarial.spam.unknownRootEnvelopesCount"?: number;
  "adversarial.fork.envelopeOnNextForkTopic"?: "before" | "instead";
  "adversarial.block.invalidBody"?: "wrongStateRoot" | "wrongVoteSignature";
  "adversarial.reqresp.wrongResponse"?:
    | "envelopeSignature"
    | "envelopeGasLimit"
    | "missingEnvelope"
    | "blockSignature"
    | "missingColumns";
  "adversarial.reqresp.wrongResponseBps"?: number;
};

export const options: CliCommandOptions<AdversarialArgs> = {
  "adversarial.activeSlots": {
    hidden: true,
    type: "string",
    description:
      "ADVERSARIAL (devnet test only): inclusive slot range <from>-<to> in which the enabled adversarial behaviors are active, the node is honest in all other slots",
    defaultDescription: "all slots",
    group: "adversarial",
  },

  "adversarial.reorg.buildOnEmpty": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): always build blocks on the EMPTY parent variant, orphaning the parent execution payload regardless of PTC votes",
    defaultDescription: String(defaultOptions.chain.adversarialReorgBuildOnEmpty),
    group: "adversarial",
  },

  "adversarial.reorg.omitPtcAttestations": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): when building on the EMPTY parent variant (reorging its payload), omit that slot's PTC attestations from the block, so consumers that count on-chain aggregate bits without self-expanding (e.g. Prysm) tally below PTC quorum and follow the reorg",
    defaultDescription: String(defaultOptions.chain.adversarialReorgOmitPtcAttestations),
    group: "adversarial",
  },

  "adversarial.reorg.delayLastSlotProposal": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): delay the final-slot block proposal until late in the slot so the next proposer can orphan it across the epoch boundary",
    defaultDescription: String(chainDefaults.adversarialReorgDelayLastSlotProposal ?? false),
    group: "adversarial",
  },

  "adversarial.reorg.lastSlotProposalDelayBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): target time within the final slot for a delayed proposal, in basis points of the slot duration",
    defaultDescription: String(
      chainDefaults.adversarialReorgLastSlotProposalDelayBps ?? DEFAULT_LAST_SLOT_PROPOSAL_DELAY_BPS
    ),
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0 || value >= BASIS_POINTS) {
        throw new YargsError(
          `adversarial.reorg.lastSlotProposalDelayBps must be an integer from 0 to ${BASIS_POINTS - 1}`
        );
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.reorg.buildOnParentInLastSlot": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): when proposing the epoch's final slot, build on the current head's parent even when the head is strong",
    defaultDescription: String(chainDefaults.adversarialReorgBuildOnParentInLastSlot ?? false),
    group: "adversarial",
  },

  "adversarial.bid.blockHashEqualsParentStall": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): for self-built Gloas blocks, set the bid's block_hash equal to its parent_block_hash AND commit a non-empty execution_requests_root. Combined with --adversarial.withhold.executionPayload, no honest child of the block can be produced or imported, stalling the branch until it is reorged out",
    defaultDescription: String(defaultOptions.chain.adversarialBidBlockHashEqualsParentStall),
    group: "adversarial",
  },

  "adversarial.bid.blockHashEqualsParentMisclassify": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): for self-built Gloas blocks, set the bid's block_hash equal to its parent_block_hash AND commit the empty execution_requests_root. Combined with --adversarial.withhold.executionPayload, the honest child imports but silently misclassifies the withheld parent as FULL, mis-settling its builder payment, availability bit, and withdrawals",
    defaultDescription: String(defaultOptions.chain.adversarialBidBlockHashEqualsParentMisclassify),
    group: "adversarial",
  },

  "adversarial.delay.blockAfterEnvelope": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): for own self-built Gloas proposals, import the block locally but gossip it only after its execution payload envelope, so direct peers receive the envelope before the block",
    defaultDescription: String(defaultOptions.chain.adversarialDelayBlockAfterEnvelope),
    group: "adversarial",
  },

  "adversarial.delay.blockAfterEnvelopeMs": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): delay between gossiping the own envelope and its block, in milliseconds",
    defaultDescription: String(defaultOptions.chain.adversarialDelayBlockAfterEnvelopeMs),
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0) {
        throw new YargsError("adversarial.delay.blockAfterEnvelopeMs must be a non-negative integer");
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.delay.firstPeersBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): gossip own Gloas blocks and execution payload envelopes to this share of the peers (basis points) first, and to all others at --adversarial.delay.otherPeersBps",
    defaultDescription: "off",
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0 || value > BASIS_POINTS) {
        throw new YargsError(`adversarial.delay.firstPeersBps must be an integer from 0 to ${BASIS_POINTS}`);
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.delay.otherPeersBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): time at which --adversarial.delay.firstPeersBps gossips to all other peers, in basis points of the slot duration from the start of the slot; 10000 or more is after the slot",
    defaultDescription: String(defaultOptions.chain.adversarialDelayOtherPeersBps),
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0) {
        throw new YargsError("adversarial.delay.otherPeersBps must be a non-negative integer");
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.spam.unknownRootEnvelopes": {
    hidden: true,
    type: "boolean",
    description:
      "ADVERSARIAL (devnet test only): right before gossiping an own execution payload envelope, send copies of it with random beacon_block_root to the target peers set via POST /eth/v1/lodestar/adversarial/envelope_spam, filling their queues of envelopes waiting for an unknown block",
    defaultDescription: String(defaultOptions.chain.adversarialSpamUnknownRootEnvelopes),
    group: "adversarial",
  },

  "adversarial.spam.unknownRootEnvelopesCount": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): number of unknown-root envelope copies sent per reveal, unless overridden at runtime",
    defaultDescription: String(defaultOptions.chain.adversarialSpamUnknownRootEnvelopesCount),
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0) {
        throw new YargsError("adversarial.spam.unknownRootEnvelopesCount must be a non-negative integer");
      }
      return value;
    },
    group: "adversarial",
  },

  "adversarial.fork.envelopeOnNextForkTopic": {
    hidden: true,
    type: "string",
    choices: ["before", "instead"],
    description:
      "ADVERSARIAL (devnet test only): in the two epochs before a fork, gossip own execution payload envelopes on the topic of the next fork with the types of that fork, before the genuine one or instead of it",
    defaultDescription: "off",
    group: "adversarial",
  },

  "adversarial.block.invalidBody": {
    hidden: true,
    type: "string",
    choices: ["wrongStateRoot", "wrongVoteSignature"],
    description:
      "ADVERSARIAL (devnet test only): propose invalid blocks that pass gossip validation, with a wrong state root or with genuine vote signatures that belong to other votes",
    defaultDescription: "off",
    group: "adversarial",
  },

  "adversarial.reqresp.wrongResponse": {
    hidden: true,
    type: "string",
    choices: ["envelopeSignature", "envelopeGasLimit", "missingEnvelope", "blockSignature", "missingColumns"],
    description:
      "ADVERSARIAL (devnet test only): answer req/resp requests of peers wrongly: execution payload envelopes with a wrong signature or gas limit, one envelope left out in the middle of a range, blocks with a wrong proposer signature, or the first requested data column of every block left out",
    defaultDescription: "off",
    group: "adversarial",
  },

  "adversarial.reqresp.wrongResponseBps": {
    hidden: true,
    type: "number",
    description:
      "ADVERSARIAL (devnet test only): share of the requests that --adversarial.reqresp.wrongResponse answers wrongly, in basis points, drawn for each request",
    defaultDescription: String(defaultOptions.chain.adversarialReqrespWrongResponseBps),
    coerce: (value: number): number => {
      if (!Number.isInteger(value) || value < 0 || value > BASIS_POINTS) {
        throw new YargsError(`adversarial.reqresp.wrongResponseBps must be an integer from 0 to ${BASIS_POINTS}`);
      }
      return value;
    },
    group: "adversarial",
  },
};
