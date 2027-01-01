# ePBS (gloas) Adversarial Node: Potential Features

Status: catalog. Seventeen features shipped so far (Tier 1 #1, #1b, #2, #2b, #2c, #3, #3b,
#4, #4b, #4c, #4d, Tier 2 #6, #6b, and Tier 3 #10b, #12b, #12c, #13, see Conventions); the
rest are planned. #1b has no effect any more, the spec forbids its blocks.

Purpose: a list of adversarial behaviors we could build into a test-only "deathstar"
Lodestar build to stress the gloas (ePBS) fork on a devnet, find consensus
safety/liveness weaknesses, and harden the spec before mainnet. This is the same
category of work as attacknet, beacon-fuzz, and the equivocation/fork-choice
attack tests every CL client maintains. All of it is intended for isolated
devnets (Kurtosis / local), never against a public network.

## Conventions (apply to every feature here)

Every adversarial behavior MUST be:

1. Individually toggleable via a CLI flag, and DEFAULT OFF so focused tests can
   enable only the behavior under test with
   `--adversarial.<topic>.<behavior>=true`. Flags are
   grouped by attack topic under a dedicated `adversarial.*` namespace. Beacon-node
   flags are defined in `packages/cli/src/options/beaconNodeOptions/adversarial.ts`
   and consumed into the chain options bag by `chain.parseArgs`; validator-duty
   flags are defined in `packages/cli/src/cmds/validator/options.ts` and consumed
   into `ValidatorOptions`. Mark the option `hidden: true`, and prefix the
   description with "ADVERSARIAL (devnet test only)".
2. Parameterized via CLI thresholds wherever the behavior has a tunable knob
   (probability, delay or timing offset, value cutoff, count, target subset),
   each with a sensible default. Never hardcode the knob.
3. Active only in the slots of `--adversarial.activeSlots=<from>-<to>` (inclusive on
   both ends, all slots if unset). The beacon node and the validator client both take the
   flag, outside of the range they are honest. Check it with `isAdversarialSlot` and the
   slot of the block, envelope or duty that the behavior changes, not with the current
   slot. A run needs it to start with a clean chain and to show that the network recovers.
4. Logged with one line per real action, so that a run can prove that the attack
   happened: `ADVERSARIAL: <topic>.<behavior> slot=.., root=..`, at level `warn`, by the
   process that acts. `root` is the own block or, for `ptc.*`, the attested block. Log only
   if the behavior changed something: nothing is logged if the honest rule gives the same
   result, e.g. with `reorg.buildOnEmpty` if the parent has no payload to reorg. Any other
   line with the prefix `ADVERSARIAL: ` (`Failed to ..`, `Skipping ..`) is an action that
   did not work.

Naming: `adversarial.<topic>.<behavior>`, one sub-namespace per attack topic
(`reorg`, `withhold`, `ptc`, `equivocate`, `censor`, `bid`, `fork`, ...). The internal
`IChainOptions` field is the flattened topic-prefixed camelCase name, e.g.
`adversarial.reorg.buildOnEmpty` -> `adversarialReorgBuildOnEmpty`.

Default-OFF wiring: beacon-node features set the default `false` in
`defaultChainOptions` (`packages/beacon-node/src/chain/options.ts`); validator
features set it in their CLI option and when constructing `Validator`. In
`chain.parseArgs`, map plain `args["adversarial.<topic>.<behavior>"]` so an unset
beacon-node flag is stripped by `removeUndefinedRecursive` and the default
survives the merge, while `=true` enables it. Keep the lib consumer a plain
truthy check (`if (this.opts?.<field>)`) so shared-lib unit tests built with no
opts stay OFF and do not break.

First feature shipped this way: `--adversarial.reorg.buildOnEmpty` (Tier 1 #4,
always build on the EMPTY parent variant; default false). It is binary, so it has
no threshold. Second: `--adversarial.reorg.omitPtcAttestations` (Tier 1 #4b, omit
the reorged slot's PTC attestations when building on empty; default false, also binary).
Third: `--adversarial.reorg.delayLastSlotProposal` (Tier 1 #4c, delay the final
slot's block until `--adversarial.reorg.lastSlotProposalDelayBps`, default 4000
basis points into the slot). Fourth:
`--adversarial.reorg.buildOnParentInLastSlot` (Tier 1 #4d, make the final-slot
proposer build on the current head's parent even when the head is strong; default
false). Fifth: `--adversarial.equivocate.blockProposal` (Tier 2 #6, when the
proposer selects an external builder bid, split the network into two disjoint peer
sets, gossiping a valid self-built block to the majority and the builder block to
the minority so the view splits and resolves to the self-built block, sized by
`--adversarial.equivocate.builderBlockPeersBps` (default 4000 = 40%); default false).
`--adversarial.equivocate.blockCount` (default 2) raises the number of conflicting
blocks: every block beyond the first two is another self-built sibling with its own
share of the minority peers. `--adversarial.equivocate.revealSiblingPayloads`
(default false) also reveals the payload of those siblings.
Sixth: `--adversarial.withhold.executionPayload` (Tier 1 #1, publish a self-built
beacon block but never its execution payload envelope; default false). Seventh:
`--adversarial.delay.executionPayload` (Tier 1 #2, publish a self-built beacon
block immediately but hold its envelope until
`--adversarial.delay.executionPayloadBps`, default 8000 basis points into the
slot, more than 10000 is after it; default false). Eighth and ninth: `--adversarial.bid.blockHashEqualsParentStall` and
`--adversarial.bid.blockHashEqualsParentMisclassify` (Tier 1 #1b, two beacon-node
chain flags that set a self-built bid's `block_hash` equal to its
`parent_block_hash`, differing only in the committed `execution_requests_root` —
a non-empty sentinel to stall the branch, or the empty root to let the honest
child import and misclassify the parent; both binary, default false, stall wins
if both are set; pair with `--adversarial.withhold.executionPayload`; no effect any more
except that the proposer misses its slot, see the spec status of #1b). Tenth:
`--adversarial.ptc.attestAtDeadline` (Tier 1 #3b, as a PTC member always wait for
the PTC deadline before attesting instead of attesting as soon as the payload is
available; binary, default false). Eleventh:
`--adversarial.fork.envelopeOnNextForkTopic=before|instead` (Tier 3 #12b, gossip own
envelopes on the topic of the next fork with the types of that fork; default off).
Twelfth: `--adversarial.ptc.vote=flip|silent` (Tier 1 #3, as a PTC member vote the
opposite of what was observed or do not vote; default off). Thirteenth:
`--adversarial.equivocate.selfBuilt` (Tier 2 #6b, the same equivocation as #6 for a
proposer that selects its own payload, all conflicting blocks are self-built; default
false). It uses the other `equivocate.*` flags of #6. Fourteenth:
`--adversarial.delay.blockBps` (Tier 1 #2b, publish own blocks at this time of the slot, in
basis points, more than 10000 is after it; default off). Fifteenth:
`--adversarial.delay.firstPeersBps` (Tier 1 #2c, gossip own blocks and envelopes to this
share of the peers first and to all others at `--adversarial.delay.otherPeersBps`, default
8000; default off). Sixteenth:
`--adversarial.block.invalidBody=wrongStateRoot|wrongVoteSignature` (Tier 3 #12c, propose
blocks that pass gossip validation and are invalid; default off). Seventeenth:
`--adversarial.reqresp.wrongResponse=<mode>` (Tier 3 #13, answer a share of the block,
envelope and column requests of peers wrongly, sized by
`--adversarial.reqresp.wrongResponseBps`, default 10000 = all; default off).

Log lines that differ from the scheme in 4:

- `reorg.buildOnParentInLastSlot` and `bid.blockHashEqualsParent*` act before the own block
  exists, their lines have the `parentRoot` it is built on instead of `root`.
- `delay.firstPeersBps` is logged once for the block and once for its envelope (`message`).
- `delay.blockAfterEnvelope` is logged when the block is gossiped, `envelopeFirst=false`
  means that no envelope was revealed in time.
- `equivocate.blockProposal` and `equivocate.selfBuilt` are logged by the beacon node, which
  knows how many peers got each block, although their flags belong to the validator client.
- `reqresp.wrongResponse` is logged once per wrong answer, with the `slots` that are wrong in
  it, the `method`, and the `peer` that asked.

## Heze and Izar

All features run on Heze and Izar blocks as well. The PTC, the envelope and the slot
deadlines are the ones of Gloas, except for the following:

- Heze has no inclusion lists, FOCIL (EIP-7805) is not part of the fork. Nothing changes
  for the features here.
- #12c swaps two vote signatures on Izar and uses the RANDAO reveal as a vote signature
  before it.
- #13 negates a BLS signature, and changes the last byte of an XMSS signature.
- Izar blocks carry no payload attestations, PTC votes only reach other nodes over gossip.
  `--adversarial.reorg.omitPtcAttestations` (#4b) has no effect there.
- In Izar all proposer messages are signed with XMSS keys. Each block and each envelope of
  an equivocation (#6) is signed at a new leaf of the key, as the spec requires. The leaf
  store does not stop a second block, only slashing protection does, which the siblings
  bypass. The same root can be signed at two leaves, so two signatures of one block are not
  an equivocation. Slashings with XMSS signatures are included in Izar blocks.
- `--adversarial.equivocate.blockProposal` (#6) only activates when the block selects an
  external builder bid. The validator client requests no bids through the builder API from
  Izar on, only gossiped bids are left, and those need a builder with an XMSS key. Without
  such a builder use `--adversarial.equivocate.selfBuilt` (#6b).
- Both `--adversarial.bid.*` flags (#1b) make the proposer miss its slot on every fork,
  see their spec status.
- The votes of the last slot before Izar do not count in its fork choice. If the payload of
  the second to last block is revealed late (#2), nodes switch to its FULL variant at the
  fork and orphan the last block before it, even if every attester voted for that block.

## How ePBS changes the threat model

Pre-gloas a block was atomic: header and payload shipped together as one signed
gossip object, and equivocation meant two blocks. Gloas splits this into a
pipeline of independently gossiped, independently signed messages:

```
proposer_preferences -> execution_payload_bid -> beacon_block (commits to bid)
  -> execution_payload (envelope, builder-signed) -> payload_attestation (PTC: timely?)
```

Every arrow is a new place to withhold, equivocate, delay, or lie. Three things
are genuinely new attack surfaces:

1. The execution payload is now a separate gossip object (`execution_payload`),
   revealed after the block, so it can be withheld, delayed, or equivocated
   independently of the block.
2. The Payload Timeliness Committee (PTC) vote feeds directly into the
   EMPTY-vs-FULL fork-choice decision, gated at exactly 50 percent
   (`PAYLOAD_TIMELY_THRESHOLD = PTC_SIZE / 2`). A threshold pinned at half the
   committee is the single richest adversarial lever in the fork.
3. The builder bid / payment / balance market is new economic state
   (`builders`, `builderPendingPayments`, `builderPendingWithdrawals`) that can
   be manipulated.

## Key parameters and thresholds

- `PTC_SIZE`: PTC members per slot (mainnet 512, minimal 2).
- `PAYLOAD_TIMELY_THRESHOLD = floor(PTC_SIZE / 2)`: >50 percent YES PTC votes
  marks a payload timely.
- `DATA_AVAILABILITY_TIMELY_THRESHOLD = floor(PTC_SIZE / 2)`: same for blob DA.
- `PAYLOAD_ATTESTATION_DUE_BPS`: when in the slot PTC members attest.
- `MAXIMUM_GOSSIP_CLOCK_DISPARITY`: timing tolerance to straddle.
- `BUILDER_INDEX_SELF_BUILD = UINT64_MAX`: proposer self-build sentinel,
  represented as `Infinity` by Lodestar's uint64 number type.
- `BUILDER_INDEX_FLAG = 2^40`: withdrawal index flag for builders.

---

## Tier 1: Core ePBS safety / liveness (highest impact, most spec-relevant)

### 1. Payload withholding (the canonical ePBS attack)

Implemented as the validator-client flag
`--adversarial.withhold.executionPayload`. It applies only to self-built Gloas
blocks and returns after publishing the signed beacon block, before retrieving,
signing, or publishing its envelope.

Publish the beacon block and winning bid, then never publish the
`SignedExecutionPayloadEnvelope`.

- Injection point: skip `network.publishSignedExecutionPayloadEnvelope` in
  `packages/beacon-node/src/api/impl/beacon/blocks/index.ts` (around the publish
  fan-out), and the validator path in
  `packages/validator/src/services/block.ts`.
- Effect: block stays PENDING then resolves EMPTY; `processWithdrawals`
  early-exits and skips all withdrawals for that slot; PTC votes not-timely; the
  next proposer is forced to build on the empty variant. Exercises
  builder-payment forfeiture (`processBuilderPendingPayments` quorum should deny
  payment to a withholding builder) and empty-slot handling end to end.
- Variants: always / probabilistic / only when self-built / only above a
  bid-value threshold (maximize grief per slot).

### 1b. Bid block_hash equals parent_block_hash (ambiguous EMPTY/FULL parent)

Implemented as two beacon-node chain flags,
`--adversarial.bid.blockHashEqualsParentStall` and
`--adversarial.bid.blockHashEqualsParentMisclassify`. For self-built Gloas blocks
both set `bid.block_hash = bid.parent_block_hash` at bid construction in
`produceBlockBody.ts` (instead of the real `executionPayload.blockHash`). They
differ only in the committed `execution_requests_root`: the stall flag commits a
non-empty sentinel root, the misclassify flag commits the empty root. If both are
set, stall wins.

A winning bid with `block_hash == parent_block_hash` whose payload is withheld
makes every honest child ambiguous: the child must set `parent_block_hash =
latest_block_hash`, which now equals the malicious parent bid's `block_hash`, so
`get_parent_payload_status` / `process_parent_execution_payload` classify the
parent as FULL even though its payload was EMPTY. The child can never
unambiguously encode that the parent was EMPTY.

- Injection point: bid assembly in
  `packages/beacon-node/src/chain/produceBlock/produceBlockBody.ts` (self-build
  branch), gated on `this.opts?.adversarialBidBlockHashEqualsParentStall` /
  `...Misclassify`.
- The requests root selects the outcome. The honest child builds on EMPTY, so it
  carries empty `parentExecutionRequests`, but the `block_hash == parent_block_hash`
  collision routes its state transition into the FULL branch of
  `process_parent_execution_payload`, which asserts
  `hash_tree_root(child.parentExecutionRequests) == parent_bid.execution_requests_root`.
  - Stall (non-empty sentinel root): the assert fails, so the honest proposer
    throws during state-root computation and cannot produce the child. Spec-literal
    clients reject even earlier: `on_block` asserts `is_payload_verified` for a FULL
    parent, which never holds for a withheld payload. No child of the malicious
    block can be produced or imported, and the branch stalls until reorged out. A
    sentinel is used rather than the real payload's requests root because a payload
    with zero execution requests hashes to the empty root, collapsing into the
    misclassify case.
  - Misclassify (empty root): the assert passes, so the child IMPORTS and then
    silently mis-settles the withheld parent (builder payment, availability bit,
    dropped withdrawals batch). This is the dangerous, spec-relevant path.
- Cross-client split (misclassify): Lodestar's fork choice resolves the parent to
  EMPTY by variant-hash lookup and keeps importing children, while its state
  transition still treats the parent as FULL, so a mixed network diverges between
  Lodestar and spec-literal clients.
- Pair with `--adversarial.withhold.executionPayload` (validator flag) so the
  proposer never attempts the doomed envelope reveal. The bid flag alone still
  reproduces the shape, since the committed hash is unverifiable either way;
  withholding just keeps the run quiet.
- Spec status: closed. Since v1.7.0-beta.0 `process_execution_payload_bid` and bid gossip
  reject a bid with `block_hash == parent_block_hash`. Lodestar has the check in its state
  transition, so with either flag the own block production fails (`BidBlockHashEqualsParent`)
  and the proposer misses its slot. Sending such a block to test clients without the check
  would need a bypass in the native state transition.

### 2. Late payload reveal (timing straddle)

Implemented as `--adversarial.delay.executionPayload`, with the target publish
time selected by `--adversarial.delay.executionPayloadBps`. The target is a
fraction of the slot, not an additional sleep, so production time is accounted
for. Set it after `PAYLOAD_DUE_BPS` and before 10000 to make honest PTC members
vote `payloadPresent=false` while still giving the next proposer time to receive
the late payload. The envelope may arrive before `PAYLOAD_ATTESTATION_DUE_BPS`;
timeliness is determined from its recorded arrival time against
`PAYLOAD_DUE_BPS`. A target at or after `PAYLOAD_ATTESTATION_DUE_BPS` additionally
exercises the race where PTC members vote before the envelope arrives.

- Injection point: configurable delay before the publish call in #1.
- Effect: after `PAYLOAD_DUE_BPS`, honest PTC members vote NO and the next
  proposer should extend EMPTY even though the late FULL payload remains locally
  available. Targets near either timing boundary can additionally stress
  inconsistent arrival views across nodes.
- A target of 10000 or more reveals the payload after the slot, when the next block may
  already build on the EMPTY variant. The validator client fetches and signs the envelope
  before it waits. The beacon node takes the blobs of the payload from its cache of the last
  few produced blocks, so a payload with blobs can not be revealed any more after about four
  further proposals of the same node.

### 2b. Late block

Implemented as the validator-client flag `--adversarial.delay.blockBps`. The block is
produced and signed as usual and published at this time of the slot, also after the slot
with 10000 or more. Its payload is revealed right after it, or at the time of #2 if that is
later. All blocks of an equivocation (#6, #6b) are published at this time. For a delay of
only the last block of an epoch see #4c, it holds back the unsigned block instead.

- Injection point: before the publish call in `packages/validator/src/services/block.ts`.
- Effect: after `ATTESTATION_DUE_BPS` the attesters of the slot vote for the parent and the
  block gets no proposer boost, so the next proposer may orphan it. The PTC can only vote on
  a block that arrives before `PAYLOAD_ATTESTATION_DUE_BPS`. The own validators do not see
  the block earlier either, because the own beacon node gets it at the same time.

### 2c. Delivery to a part of the peers

Implemented as the beacon node flag `--adversarial.delay.firstPeersBps`. Own blocks and
envelopes first go to this share of the peers, rounded down, and to all others at
`--adversarial.delay.otherPeersBps`, unless that time is already over. The first peers are
always the same ones as long as the peers do not change. The time of the first send comes
from #2 and #2b.

- Injection point: `publishToFirstPeers` in
  `packages/beacon-node/src/network/gossip/gossipsub.ts`. The node does not advertise the
  message to the other peers before it sends it to them.
- Honest peers forward the message at once, so the others get it one hop later. The view of
  the network splits if a deadline lies between the first send and that hop, so choose a time
  of #2 or #2b shortly before `ATTESTATION_DUE_BPS` or `PAYLOAD_DUE_BPS`. The hop takes 5 to
  40 ms on a local network: blocks and envelopes sent 10 to 25 ms before the deadline split
  the votes in some slots. Compare the arrival times in the debug logs.
- `--adversarial.delay.firstPeersBps=0` with a late `otherPeersBps` sends the block or
  envelope to no peer before that time, but its own validators already vote for it. This
  does not hide a block: peers see its data columns and the attestations of the own
  validators and request it by root. Use #2b for a block that has to be late.
- Data columns still go to all peers at once. The blocks of an equivocation and a block held
  back by `--adversarial.delay.blockAfterEnvelope` do not use it.

### 3. Dishonest PTC voting

Implemented as the validator-client flag `--adversarial.ptc.vote=flip|silent`. `flip` sets
both `payloadPresent` and `blobDataAvailable` to the opposite of what the own beacon node
reports, `silent` does not sign a vote at all. Without a block in the slot there is nothing
to vote on and both modes are honest. A key signs one vote per slot at most.

- Injection point: `runPtcTasks` in `packages/validator/src/services/ptc.ts`, before
  signing. The time of the vote does not change, combine it with #3b for a late vote.
- Effect: with enough malicious PTC seats this flips `shouldExtendPayload` and
  `shouldBuildOnFull`, forcing EMPTY when the payload was present or FULL when it was late.
  A withheld payload can not become FULL, no node has it.
- What the attacker may win depends on its seats and not on its validators: a validator can
  have several seats of a PTC. If all other votes are honest and in time, the next proposer
  builds on EMPTY only if more than half of the seats say no. To overrule a proposer that
  builds on EMPTY anyway, more than half of the seats have to say yes, from Izar on with a
  margin over the no votes of `PROPOSER_SCORE_BOOST` percent of the seats.
- No mode sends different votes to different peers. That needs two votes of one validator.

### 3b. PTC attestation at the deadline

Implemented as the validator-client flag `--adversarial.ptc.attestAtDeadline`.
As a PTC member Lodestar attests as soon as the payload of the canonical block is
available, and at `PAYLOAD_ATTESTATION_DUE_BPS` if it is not. With the flag it
always waits for the deadline. The vote itself stays honest.

- Injection point: `runPtcTasks` in `packages/validator/src/services/ptc.ts`
  only sleeps until the deadline instead of racing it against the payload
  becoming available.
- Effect: the vote reflects the node's view at the deadline and reaches peers as
  late as an honest vote can, as with clients that attest at the deadline.

### 4. Payload-withholding reorg (builder + proposer self-collusion)

At slot N, as the builder, withhold the payload. At slot N+1, as the proposer,
deliberately build on the EMPTY variant of N, orphaning N's would-be full block.

- Injection point: force the `shouldBuildOnFull` / `bidParentBlockHash` branch in
  `packages/beacon-node/src/api/impl/validator/index.ts` (`produceBlockV4`) to
  select the empty parent. Implemented in `shouldBuildOnFull` of both fork choice
  implementations (`forkChoice.ts` and `nativeForkChoice.ts`).
- Effect: exercises the new payload-status reorg resistance and its interaction
  with proposer boost. The ePBS analog of an ex-ante reorg. Composes with #1.

### 4b. Omit PTC attestations when building on empty (withhold reorg evidence)

When building on the EMPTY parent variant (#4), also drop the parent slot's
`payload_attestations` from the produced block — exactly the votes that prove the
orphaned payload was timely. A reorging proposer naturally would not advertise the
evidence against its own reorg.

- Injection point: gate the `getPayloadAttestationsForBlock` call on the
  build-on-empty branch in
  `packages/beacon-node/src/chain/produceBlock/produceBlockBody.ts` (both the
  builder-bid `!isExtendingPayload` and self-build `!isBuildingOnFull` paths) and
  pack `[]` instead.
- Effect: consumers that tally PTC timeliness from the on-chain aggregate's bits
  WITHOUT self-expanding a validator's vote to all its positions (e.g. Prysm:
  `process_block.go handleBlockPayloadAttestations`, gossip + own production are
  1-bit/validator) fall back to their gossip-only count (~committee size, below
  `PAYLOAD_TIMELY_THRESHOLD`) and treat the genuinely timely payload as
  not-timely, so they FOLLOW the reorg instead of rejecting it. Clients that
  self-expand from gossip (Lodestar #5222) still reject it. Composes with #4: it
  turns #4 from a self-defeating "dumb" reorg (the reorg block ships the proof
  against itself) into one that flips non-self-expanding clients.

### 4c. Delayed final-slot proposal (epoch-boundary late head)

When proposing the final slot of an epoch, produce the block normally but delay
returning it to the validator until late in the slot. This lets the block become
head shortly before the next epoch begins and gives the slot 0 proposer a chance
to orphan it.

- Injection point: delay the `produceBlockV4` response in
  `packages/beacon-node/src/api/impl/validator/index.ts`.
- Timing: `--adversarial.reorg.lastSlotProposalDelayBps` selects the target time
  as a fraction of the slot duration. It defaults to 4000 basis points, after
  Gloas's 2500-basis-point attestation deadline and Lighthouse's observed
  one-third-slot late-block threshold, leaving 60% of the slot for the late
  block to become the network head before the epoch boundary.
- Effect: exercises late-head handling and dependent-root changes at an epoch
  boundary. Payload-only withholding is insufficient because it does not remove
  the beacon block that supplies the dependent root.

### 4d. Build the final-slot block on the current head's parent

When proposing the final slot of an epoch and the current head is from the
previous slot, deliberately use that head's parent as the proposer head even when
the current head is strong.

- Injection point: adversarial override at the start of `getProposerHead` in
  `packages/fork-choice/src/forkChoice/forkChoice.ts` and `nativeForkChoice.ts`.
- Effect: the final-slot block is built beside the current head instead of on
  top of it, forcing a single-slot reorg immediately before the epoch boundary.
- Modes: use this independently from #4c. The delayed-proposal mode lets another
  client's slot 0 proposer decide whether to reorg the weak final-slot head.

---

## Tier 2: Equivocation and split-view

### 5. Envelope equivocation

Produce two different signed envelopes (different `blockHash`) for the same
beacon-block root and flood them to disjoint peer subsets.

- Note: gossip dedups envelopes by block root (`ENVELOPE_ALREADY_KNOWN` -> IGNORE
  in `chain/validation/executionPayloadEnvelope.ts`), so first-seen-wins per
  peer. There is currently no builder-equivocation slashing, so the network
  should partition on payload content.
- Injection point: build two envelopes; use per-peer targeted publish on the
  `network.ts` gossip methods.

### 6. Proposer equivocation (ePBS-flavored)

Produce two valid beacon blocks for slot N committing to different bids or
parents and split the network's view of which is canonical. The implemented
variant activates when the primary block selects an external builder bid: the
proposer produces a self-built sibling on the same parent, then the beacon node
partitions its peers into two disjoint sets and, in one operation, gossips the
self-built (canonical) block to the majority and the builder block to the minority
(`builderBlockPeersBps`, default 40%) back to back. Each set observes its own block
one hop before the other block's two-hop relay arrives, and because honest nodes
IGNORE and do not relay a second block from the same proposer (REPEAT_PROPOSAL),
the split is stable: the minority follows the builder block (so the builder, if
among them, reveals its payload) while the majority follows the self-built block.
Since the minority stays below half, the self-built block wins fork choice and the
split heals to it over later slots. Publishing both blocks simultaneously to
disjoint sets is essential: publishing either block first lets it relay network-
wide and win outright (an earlier flood-then-seed version failed for exactly this
reason, see git history).

More than two blocks: `blockCount` (default 2) is the total number of conflicting
blocks. Each block beyond the self-built and the builder block is one more
self-built sibling on the same parent that differs only in graffiti (`#3 <graffiti>`,
`#4 <graffiti>`, ...), signed without slashing protection. The minority peers
(`builderBlockPeersBps` of all peers, rounded down) are dealt round-robin to the
builder block and the extra siblings, so every non-canonical block gets its own
disjoint peer set and the self-built block keeps the rest. A block that gets no
peer is not published, so the node needs at least `blockCount - 1` minority peers
to get all of them out: with 5 blocks and the default 40% that is 10 peers, with
few peers raise `builderBlockPeersBps`. The siblings are produced one after the
other before anything is published, so each one delays the proposal by one block
production.

Sibling payloads: by default only the canonical self-built block reveals its
payload, so a slot where a sibling wins fork choice stays EMPTY. With
`--adversarial.equivocate.revealSiblingPayloads` the validator also signs and
publishes the envelope of every sibling, after the canonical one. The beacon node
then imports the siblings locally as well (`importExtraBlocks` of
`publishBlockEquivocation`), which it needs to publish their envelopes.
`--adversarial.withhold.executionPayload` still withholds all of them, and
`--adversarial.delay.executionPayload` delays all of them.

- Effect: tests block dedup, proposer slashing, split-view fork choice (a real
  competing fork that must lose), and how the bid-to-envelope binding copes with a
  revealed-but-orphaned builder payload.
- Injection point: produce the self-built sibling through `produceBlockV4` with a
  zero builder boost factor and sign the builder block bypassing slashing
  protection in `packages/validator/src/services/block.ts`; both blocks are handed
  to the hidden `lodestar.publishBlockEquivocation` route, which imports the
  self-built block locally (required so its payload envelope can be revealed) and
  drives the disjoint dual-publish via `publishPartition` in
  `packages/beacon-node/src/network/gossip/gossipsub.ts`.
- Caveat: reaching the actual builder is best-effort (no builderIndex->peerId
  mapping); a larger minority fraction raises the odds the builder is in it but
  must stay below half or the builder fork wins. Peer-fraction approximates
  attester-weight-fraction only when validators are spread evenly across nodes.

### 6b. Proposer equivocation without a builder

Implemented as the validator-client flag `--adversarial.equivocate.selfBuilt`. #6 does
nothing if the block commits to the own payload, which is always the case without builders.
With this flag such a block stays the canonical one, and the blocks up to
`--adversarial.equivocate.blockCount` are self-built siblings on the same parent with the
same payload that differ in graffiti (`#2 <graffiti>`, `#3 <graffiti>`, ...). They share
the `--adversarial.equivocate.builderBlockPeersBps` fraction of the peers, all other peers
get the canonical block. `--adversarial.equivocate.revealSiblingPayloads` reveals the
payloads of all siblings. Both equivocation flags can be set, #6 then acts on slots with a
builder bid and #6b on all others.

- Injection point: `produceEquivocationSiblings` in
  `packages/validator/src/services/block.ts`, published over the route of #6.
- Effect: honest nodes import at most one second block of a proposer and do not forward it,
  and one of them includes a proposer slashing. Only one of the blocks becomes canonical. If
  the votes are split so far that the block is weak, the next proposer builds on its parent
  and orphans all of them. If it builds on the weak block instead, its own block gets no
  proposer boost.
- A slashed validator gets no new proposals and misses the ones that are already in the
  proposer lookahead, so the attacker loses one proposer per attacked slot. A long run
  needs enough validators.

### 7. PTC vote splitting / withholding

Withhold or split PTC votes to pin a block exactly at the timeliness threshold,
maximizing per-node disagreement about EMPTY vs FULL.

### 8. Proposer-preference censorship

A builder bid is IGNORED unless a matching `proposer_preferences` exists
(`NO_MATCHING_PROPOSER_PREFERENCES` in `chain/validation/executionPayloadBid.ts`).
A malicious proposer that simply never publishes its preferences blocks all
external builder bids for its slot, forcing self-build or empty.

- Effect: a clean liveness / censorship lever that emits no malformed messages at
  all (purely an omission).

---

## Tier 3: Market manipulation, resource exhaustion, fuzz

### 9. Bid overbidding

Gossip bids whose value exceeds the builder balance (bypass `canBuilderCoverBid`).
Honest nodes IGNORE at gossip (`BID_TOO_HIGH`); useful combined with a colluding
proposer to drive the `processExecutionPayloadBid` balance and pending-payment
accounting.

### 10. Bid spam / topic flooding

Flood `execution_payload_bid` with max-blob bids (1024 FIFO queue, one BLS verify
per bid) for validation DoS and dropped legitimate bids. Generalize to all four
new topics: `execution_payload`, `payload_attestation_message`,
`execution_payload_bid`, `proposer_preferences`.

### 10b. Unknown-root envelopes ahead of an early envelope

Implemented as two beacon node features, usable alone or together:

- `--adversarial.delay.blockAfterEnvelope`: for own self-built proposals, import
  the block locally but hold back its gossip until the envelope was gossiped,
  then publish it after `--adversarial.delay.blockAfterEnvelopeMs` (default
  500). Direct peers receive the envelope before its block, so it waits in their
  queue of envelopes for an unknown block. The block is published anyway if no
  envelope is revealed within 2 seconds.
- `--adversarial.spam.unknownRootEnvelopes`: right before gossiping an own
  envelope, send copies of it with a random `beacon_block_root` to the target
  peers only (`--adversarial.spam.unknownRootEnvelopesCount`, default 64). The
  copies are never added to the message cache, so this node does not advertise
  or serve them to other peers. Targets are set at runtime, because peer ids
  are not known at launch:
  `curl -X POST "$BN/eth/v1/lodestar/adversarial/envelope_spam?peer_id=<id>&count=16"`.
  An empty `peer_id` list stops it.

- Effect: the copies take the queue capacity, so the real envelope is dropped on
  arrival and the target misses the payload even though the PTC votes it
  present. Without blobs no data column triggers a fetch, so only a
  PTC-triggered lookup can recover it before the target's next proposal.

### 11. Bid flip-flop

Many bids for the same slot, then reveal a payload for a non-winning bid.
Stresses bid-pool best-bid selection and dedup
(`chain/opPools/executionPayloadBidPool.ts`, `seenCache/seenExecutionPayloadBids.ts`).

### 12. Invalid / mismatched envelope

Corrupt `blockHash`, `builderIndex`, or `executionRequestsRoot` so they disagree
with the committed bid. Honest nodes REJECT
(`chain/blocks/verifyExecutionPayloadEnvelope.ts`); good for fuzzing the verify
path and confirming peer-scoring penalties fire.

### 12b. Envelope on the topic of the next fork

Implemented as the beacon node flag
`--adversarial.fork.envelopeOnNextForkTopic=before|instead`. Nodes subscribe to the topics
of a fork two epochs early. In these two epochs the node re-encodes each own envelope with
the types of the next fork and gossips it on that topic, `before` the genuine envelope or
`instead` of it. Fields that only exist in the next fork get their default value, a
signature is cut or padded with zeros to the length of the next fork. All other values are
the ones of the genuine envelope.

- Injection point: `publishExecutionPayloadEnvelope` in
  `packages/beacon-node/src/api/impl/beacon/blocks/index.ts`, the conversion is in
  `publishSignedExecutionPayloadEnvelopeOnNextForkTopic` of
  `packages/beacon-node/src/network/network.ts`.
- Effect: tests that a message is checked against the fork of its slot and not only against
  the fork of its topic. Honest nodes REJECT it and may penalize the sender. With `before`
  the payload is FULL everywhere. With `instead` nobody gets the genuine envelope, the own
  node does not import it either, so the payload is EMPTY everywhere.
- Outside of the two epochs, and at a blob schedule boundary, which keeps the types, the
  node is honest in both modes.
- Before Izar the envelope never has a valid signature, because the signature type changes.
  Lodestar bans a peer for one invalid signature and then drops its messages, also the
  genuine envelope that follows with `before`. So expect the payload of the first attacked
  slot to be EMPTY and the node to lose its Lodestar peers. A run that needs more than one
  attacked slot should use the Heze fork.
- `instead` still publishes the data columns, so that a client that wrongly takes the
  envelope can import the payload and shows it as FULL. With
  `--adversarial.delay.blockAfterEnvelope` the block is released by its 2 seconds fallback.

### 12c. Invalid block that passes gossip validation

Implemented as the beacon node flag
`--adversarial.block.invalidBody=wrongStateRoot|wrongVoteSignature`. The proposer signs the
invalid block, so its signature is genuine. Nodes forward a block after they checked the
proposer and before they import it, so the block reaches every node.

- `wrongStateRoot`: all bits of the state root are inverted.
- `wrongVoteSignature`: a genuine signature that does not belong to the vote. From Izar on
  two votes of the block swap their signatures. An Izar block with less than two votes stays
  valid. Before Izar the first attestation gets the RANDAO reveal of the block as its
  signature, because blocks often have a single aggregate only.
- Injection point: `produceBlockWrapper` in `packages/beacon-node/src/chain/chain.ts`, the
  signatures are changed by `chain/produceBlock/adversarialInvalidBody.ts`. The line is
  logged when the block is produced.
- Effect: no client may import the block, the next proposer builds on its parent. The own node
  does not import it either, so publishing fails after the gossip and the validator client
  does not reveal the payload.
- Penalties: Lodestar takes 10 points from the peer that delivered the block first, also from
  an honest one that only forwarded it, and disconnects below -20. An attacker connected
  to everybody loses its peers after three blocks. With `--adversarial.delay.firstPeersBps`
  (#2c) the honest first peers deliver the block to all others and lose their peers instead.
  So check in each run that the honest nodes stay connected to each other.

### 13. Wrong req/resp answers

Implemented as the beacon node flag `--adversarial.reqresp.wrongResponse=<mode>`. The node
serves its honest answer with some chunks changed or left out. Everything else about it stays
honest (status, metadata, gossip, all other requests), so a peer can only hold the wrong
answers against it. The target is a node that syncs: it has to find out which peer lied, ask
another one, and must not blame the honest peers or keep the wrong data.

| Mode                | Requests                          | Wrong in the answer                                                           |
| ------------------- | --------------------------------- | ----------------------------------------------------------------------------- |
| `envelopeSignature` | envelopes by range, by root       | signature of each envelope                                                    |
| `envelopeGasLimit`  | envelopes by range, by root       | gas limit of each payload is 1 too high                                       |
| `missingEnvelope`   | envelopes by range                | one envelope that is neither the first nor the last of the answer is left out |
| `blockSignature`    | blocks by range, by root, by head | proposer signature of each block                                              |
| `missingColumns`    | columns by range, by root         | the first requested column of each block is left out                          |
- Only blocks, envelopes and columns of a slot in `--adversarial.activeSlots` are wrong, the
  time of the request does not matter. A range of a single slot gives one wrong chunk in an
  otherwise correct answer. A client can have imported a part of the batch before it fails.
- `--adversarial.reqresp.wrongResponseBps` is the share of the requests that are answered
  wrongly, in basis points. It is drawn for each request, so a peer that asks again can get
  the correct answer.
- Wrong signatures still decode, only their verification fails. The block root and the block
  hash stay the same, so all checks that compare the chunks with each other pass. The changed
  gas limit fails against the bid and in the execution client, and makes the signature wrong
  as well.
- The genesis block is never changed. It has no signature, and a client that can not decode
  the changed one bans the peer at once (Lighthouse), before it checks any signature.
- Injection point: `getReqRespHandlers` in
  `packages/beacon-node/src/network/reqresp/handlers/index.ts`, the answers are changed by
  `adversarialWrongResponse.ts` next to it.
- By root an envelope may be missing in an honest answer, so `missingEnvelope` leaves these
  requests alone. A missing envelope is only an error if the next block builds on the payload.
- `missingColumns` needs blocks with blobs. A client that asks for a single column per peer
  gets an empty answer.
- The node must have the slots that are asked for: a finalized envelope is rebuilt with the
  payload body of the own execution client.

Not implemented: never answer, or answer so slowly that the peer runs into its timeout.

---

## Tier 4: Accounting edge cases (need a colluding proposer to land on-chain)

### 14. Builder-payment manipulation

Exploit the two-epoch payment window plus quorum in
`processBuilderPendingPayments`. Confirm a withholding builder is correctly denied
payment, and probe double-counting between pending payments and pending
withdrawals.

### 15. Withdrawal-ordering edge cases

Probe the gloas withdrawal order (builder payments, then partial withdrawals,
then builder sweep, then validator sweep), the EMPTY early-exit in
`processWithdrawals`, and the `BUILDER_INDEX_FLAG` encoding.

---

## Suggested architecture (for when we build)

A single `adversarial` options namespace plumbed into `BeaconChain` and the
validator client, gated behind an obvious test-only, hidden `--adversarial.*` CLI
namespace so it can never ship. Most behaviors require
bypassing Lodestar's own outbound correctness (the node will not normally sign an
invalid envelope or skip a duty), so the clean injection layer is production plus
publish, not the inbound validation functions:

- Block / bid production: `chain/produceBlock/produceBlockBody.ts`,
  `api/impl/validator/index.ts` (`produceBlockV4`).
- Envelope reveal: `api/impl/beacon/blocks/index.ts`,
  `validator/src/services/block.ts` (delay / skip / duplicate / corrupt).
- PTC duty: `validator/src/services/ptc.ts` (flip flags / withhold).
- Gossip fan-out: the `network.ts` publish methods (per-peer targeting for
  equivocation).
- Optional: a switch to disable the proposer / builder self-checks so the node
  emits deliberately invalid messages.

Each feature is roughly one flag plus one guarded branch at these sites, and they
compose (for example #1 plus #4 gives the collusion reorg).

## Suggested priority

Start with Tier 1. It is the smallest amount of code (mostly skip / delay / flip
at three sites) for the largest, most spec-relevant impact. Features #1 and #3
together already reproduce the headline ePBS failure modes on a Kurtosis devnet.

## Reference: key files

- Fork choice: `packages/fork-choice/src/protoArray/protoArray.ts`
  (`shouldExtendPayload`, `shouldBuildOnFull`, `isPayloadTimely`,
  `getPayloadStatusTiebreaker`, `notifyPtcMessages`).
- State transition: `packages/state-transition/src/block/`
  (`processExecutionPayloadBid.ts`, `processParentExecutionPayload.ts`,
  `processPayloadAttestation.ts`, `processWithdrawals.ts`) and
  `epoch/processBuilderPendingPayments.ts`, `epoch/processPtcWindow.ts`.
- Gossip validation: `packages/beacon-node/src/chain/validation/`
  (`executionPayloadEnvelope.ts`, `payloadAttestationMessage.ts`,
  `executionPayloadBid.ts`, `proposerPreferences.ts`).
- Envelope verify / import: `packages/beacon-node/src/chain/blocks/`
  (`verifyExecutionPayloadEnvelope.ts`, `payloadEnvelopeProcessor.ts`).
- Production / duties: `packages/beacon-node/src/api/impl/validator/index.ts`,
  `packages/validator/src/services/block.ts`,
  `packages/validator/src/services/ptc.ts`.
- Network publish + req/resp: `packages/beacon-node/src/network/network.ts`,
  `packages/beacon-node/src/network/reqresp/handlers/executionPayloadEnvelopesBy*.ts`.
