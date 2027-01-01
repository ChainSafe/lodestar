"""Random blocks: every operation and execution request in random combinations.

Nothing here decides what is valid, that is the pyspec's job. The operations are built from the state so that most of
them are accepted or have an effect, mutate.py then breaks them."""

from functools import cache

from eth_consensus_specs.test.helpers.bls_to_execution_changes import get_signed_address_change
from eth_consensus_specs.test.helpers.keys import (
    builder_privkeys,
    builder_pubkey_to_privkey,
    builder_pubkeys,
    get_vrf_proof,
    get_vrf_root,
    privkeys,
    pubkey_to_privkey,
    pubkeys,
    xmss_builder_pubkeys,
    xmss_pubkeys,
)
from eth_consensus_specs.test.helpers.signatures import sign
from eth_consensus_specs.test.helpers.voluntary_exits import sign_voluntary_exit
from eth_consensus_specs.utils import bls

from specs import FAR, SLOTS, SPECS, G, deposit_signatures
from states import OTHER_KEYS, address, pq_data

PRIVKEYS = {**pubkey_to_privkey, **builder_pubkey_to_privkey}
NEW_VALIDATOR, NEW_BUILDER = 128, 16  # the first test keys that only deposits use
OPERATIONS = ["proposer_slashings", "attester_slashings", "voluntary_exits", "bls_changes", "payload_attestations"]
REQUESTS = ["deposits", "withdrawals", "consolidations", "builder_deposits", "builder_exits"]
REGISTRATIONS = ["validator_pq_registrations", "builder_pq_registrations"]


def privkey(record):
    """The key of a validator or builder, a wrong one if nobody has it."""
    return PRIVKEYS.get(bytes(record.pubkey), 1)


def can_sign(record):
    return not bls.bls_active or bytes(record.pubkey) in PRIVKEYS


@cache
def vrf_keys():
    return {get_vrf_root(index): index for index in range(2 * OTHER_KEYS)}


@cache
def deposit_signature(spec, domain, key, pubkey, credentials, amount):
    message = spec.DepositMessage(pubkey=pubkey, withdrawal_credentials=credentials, amount=amount)
    root = spec.compute_signing_root(message, spec.compute_domain(domain))
    with deposit_signatures():
        return bls.Sign(key, root)


class Blocks:
    """Makes the blocks of one chain."""

    def __init__(self, r):
        self.r = r
        self.rates = {name: r.choice([0, 0.15, 0.5]) for name in [*OPERATIONS, *REQUESTS, *REGISTRATIONS, "bids"]}
        self.participation = r.choice([0, 0.5, 0.8, 0.95, 1, 1, 1])
        self.delivered = r.choice([0, 0.5, 0.9, 1, 1])  # how often the payload of the parent arrives
        self.requests = None  # those of the last block's payload

    def happens(self, name):
        return self.r.random() < self.rates[name]

    def some(self, ready, everybody, most):
        """Up to most of ready, or rarely of everybody."""
        found = everybody if self.r.random() < 0.02 else ready
        return self.r.sample(found, min(len(found), self.r.randint(1, most)))

    # Signatures

    def sign(self, spec, state, keys, message, domain, epoch=None):
        """The signature of all keys, which is a single one with XMSS."""
        if not bls.bls_active:
            return spec.XMSSSignature() if spec.fork == "izar" else bls.G2_POINT_AT_INFINITY
        root = spec.compute_signing_root(message, spec.get_domain(state, domain, epoch))
        return sign(spec, sum(keys) % bls.CURVE_ORDER, root)

    def sign_votes(self, spec, state, voters, data):
        keys = [privkey(state.validators[i]) for i in voters]
        domain, epoch = spec.DOMAIN_BEACON_ATTESTER, data.target.epoch
        if spec.fork != "izar":
            return self.sign(spec, state, keys, data, domain, epoch)
        return spec.XMSSSignatures(data=[self.sign(spec, state, [key], data, domain, epoch) for key in keys])

    def sign_block(self, spec, state, block):
        key = privkey(state.validators[state.proposer_lookahead[state.slot % SLOTS]])
        signature = self.sign(spec, state, [key], block, spec.DOMAIN_BEACON_PROPOSER)
        return spec.SignedBeaconBlock(message=block, signature=signature).encode_bytes()

    # Operations

    def attestations(self, spec, state):
        r = self.r
        izar = spec.fork == "izar"
        slot = int(state.slot)
        limit = int(spec.MAX_ATTESTATIONS_IZAR if izar else spec.MAX_ATTESTATIONS_ELECTRA)
        slots = [slot - 1, slot - 2, slot - 3]
        slots += [r.randrange(slot - 16, slot) for _ in range(r.choice([0, 0, 1, 4, limit - 3]))]
        # The signatures that a block can have from the core and the orbit, or one more. Mostly less, to save time
        core_left = r.choice([48] * 18 + [112, 113, 128, 129])
        orbit_left = r.choice([16] * 9 + [17])
        found = []
        for voted in slots:
            if not int(spec.get_previous_epoch(state)) * SLOTS <= voted < slot:
                continue
            epoch = spec.compute_epoch_at_slot(voted)
            committees = [
                [int(v) for v in spec.get_beacon_committee(state, spec.Slot(voted), spec.CommitteeIndex(index))]
                for index in range(spec.get_committee_count_per_slot(state, epoch))
            ]
            everybody = [v for committee in committees for v in committee]
            voters = {v for v in everybody if r.random() < self.participation and can_sign(state.validators[v])}
            if izar:
                orbit = voters & set(spec.get_attesting_set(state, epoch).orbit)
                core = sorted(voters - orbit)[:core_left]
                orbit = sorted(orbit)[:orbit_left]
                core_left -= len(core)
                orbit_left -= len(orbit)
                voters = {*core, *orbit}
            if voters:
                found.append(self.attestation(spec, state, spec.Slot(voted), committees, voters))
        return found

    def attestation(self, spec, state, slot, committees, voters):
        r = self.r
        epoch = spec.compute_epoch_at_slot(slot)
        current = epoch == spec.get_current_epoch(state)
        source = state.current_justified_checkpoint if current else state.previous_justified_checkpoint
        head = spec.get_block_root_at_slot(state, slot)
        same_slot = slot == 0 or head != spec.get_block_root_at_slot(state, slot - 1)
        payload = int(state.execution_payload_availability[state.latest_block_header.slot % 64])
        data = spec.AttestationData(
            slot=slot,
            index=0 if same_slot else r.choice([payload, payload, 1 - payload]),
            beacon_block_root=head,
            source=source.copy(),
            target=spec.Checkpoint(epoch=epoch, root=spec.get_block_root(state, epoch)),
        )
        if r.random() < 0.05:
            data.beacon_block_root = r.randbytes(32)
        if r.random() < 0.05:
            data.target.root = r.randbytes(32)
        voting = [committee if voters & set(committee) else [] for committee in committees]
        committee_bits = [bool(committee) for committee in voting] + [False] * int(spec.MAX_COMMITTEES_PER_SLOT)
        return spec.Attestation(
            aggregation_bits=spec.AggregationBits(data=[v in voters for committee in voting for v in committee]),
            data=data,
            signature=self.sign_votes(spec, state, sorted(voters), data),
            committee_bits=spec.CommitteeBits(data=committee_bits[: int(spec.MAX_COMMITTEES_PER_SLOT)]),
        )

    def slashable(self, spec, state, most):
        """Validators to slash, mostly without the next proposers, because a chain without blocks tests little."""
        epoch = spec.get_current_epoch(state)
        ready = [i for i, v in enumerate(state.validators) if spec.is_slashable_validator(v, epoch) and can_sign(v)]
        if self.r.random() < 0.85:
            ready = [i for i in ready if i not in set(state.proposer_lookahead[state.slot % SLOTS :])]
        return self.some(ready, self.with_known_key(state), most)

    def with_known_key(self, state):
        """All validators, with real signatures only the activated ones. The native signature checks don't know the keys
        of the others. The client is not affected, it verifies slashings in TypeScript and reads them from the state."""
        everybody = enumerate(state.validators)
        return [i for i, v in everybody if not bls.bls_active or v.activation_epoch != FAR]

    def proposer_slashing(self, spec, state, index):
        r = self.r
        slot = max(0, int(state.slot) - r.randrange(20))
        signed = []
        for _ in range(2):
            header = spec.BeaconBlockHeader(slot=slot, proposer_index=index, body_root=r.randbytes(32))
            key, epoch = privkey(state.validators[index]), spec.compute_epoch_at_slot(header.slot)
            signature = self.sign(spec, state, [key], header, spec.DOMAIN_BEACON_PROPOSER, epoch)
            signed.append(spec.SignedBeaconBlockHeader(message=header, signature=signature))
        return spec.ProposerSlashing(signed_header_1=signed[0], signed_header_2=signed[1])

    def attester_slashing(self, spec, state, indices):
        """A double vote or a surround vote of indices, together with others that are only in one of the two votes."""
        r = self.r
        epoch = int(spec.get_current_epoch(state))
        source, target = max(0, epoch - 3), max(0, epoch - 1)
        inner = (source + 1, target - 1) if epoch >= 4 and r.random() < 0.5 else (source, target)
        sizes = [len(indices) + r.choice([0, 0, 1, 5]) for _ in range(2)]
        if spec.fork == "izar" and r.random() < 0.05:  # as many signatures as a block can have, or one more
            sizes = [32, r.choice([32, 33])]
        others = [i for i in self.with_known_key(state) if i not in indices and can_sign(state.validators[i])]
        votes = []
        for (source_epoch, target_epoch), size in zip([(source, target), inner], sizes):
            data = spec.AttestationData(
                slot=target_epoch * SLOTS,
                beacon_block_root=r.randbytes(32),
                source=spec.Checkpoint(epoch=source_epoch),
                target=spec.Checkpoint(epoch=target_epoch),
            )
            voters = sorted(indices + r.sample(others, min(len(others), size - len(indices))))
            signature = self.sign_votes(spec, state, voters, data)
            votes.append(spec.IndexedAttestation(attesting_indices=voters, data=data, signature=signature))
        return spec.AttesterSlashing(attestation_1=votes[0], attestation_2=votes[1])

    def voluntary_exits(self, spec, state):
        epoch = int(spec.get_current_epoch(state))
        latest = epoch - int(spec.config.SHARD_COMMITTEE_PERIOD)
        withdrawing = {w.validator_index for w in state.pending_partial_withdrawals}
        staying = [i for i, v in enumerate(state.validators) if v.exit_epoch == FAR and i not in withdrawing]
        ready = [i for i in staying if state.validators[i].activation_epoch <= latest]
        exits = []
        for index in self.some(ready, range(len(state.validators)), 3):
            message = spec.VoluntaryExit(epoch=max(0, epoch - self.r.choice([0, 0, 1])), validator_index=index)
            exits.append(sign_voluntary_exit(spec, state, message, privkey(state.validators[index])))
        return exits

    def bls_changes(self, spec, state):
        ready = [i for i, v in enumerate(state.validators) if v.withdrawal_credentials[:1] == b"\0"]
        chosen = self.some(ready, range(len(state.validators)), 3)
        return [get_signed_address_change(spec, state, i, to_execution_address=address(i)) for i in chosen]

    def sync_aggregate(self, spec, state):
        r = self.r
        rate = r.choice([1, 1, 0.3, 0, self.participation])
        bits = [r.random() < rate for _ in range(int(spec.SYNC_COMMITTEE_SIZE))]
        signature = bls.G2_POINT_AT_INFINITY
        if any(bits):
            slot = spec.Slot(state.slot - 1)
            keys = [PRIVKEYS[bytes(key)] for key, bit in zip(state.current_sync_committee.pubkeys, bits) if bit]
            root, epoch = spec.get_block_root_at_slot(state, slot), spec.compute_epoch_at_slot(slot)
            signature = self.sign(spec, state, keys, root, spec.DOMAIN_SYNC_COMMITTEE, epoch)
        return spec.SyncAggregate(sync_committee_bits=bits, sync_committee_signature=signature)

    def payload_attestation(self, spec, state):
        r = self.r
        slot = spec.Slot(state.slot - 1)
        ptc = spec.get_ptc(state, slot)
        bits = [r.random() < 0.6 for _ in ptc]
        data = spec.PayloadAttestationData(
            beacon_block_root=state.latest_block_header.hash_tree_root(),
            slot=slot,
            payload_present=r.random() < 0.5,
            blob_data_available=r.random() < 0.5,
        )
        keys = [privkey(state.validators[i]) for i, bit in zip(ptc, bits) if bit]
        signature = self.sign(spec, state, keys, data, spec.DOMAIN_PTC_ATTESTER, spec.compute_epoch_at_slot(slot))
        return spec.PayloadAttestation(aggregation_bits=bits, data=data, signature=signature)

    # Execution requests

    def request_pubkey(self, fork, record):
        """How a request names a validator or builder. Sometimes a key that nobody has."""
        unknown = self.r.random() < 0.04
        if fork != "izar":
            return pubkeys[OTHER_KEYS] if unknown else record.pubkey
        if unknown:
            return self.r.choice([pubkeys[0], bytes(8) + self.r.randbytes(40)])
        return bytes(8) + record.pubkey

    def source(self, record):
        """The address that may make requests for a validator or builder, sometimes another one."""
        if self.r.random() < 0.05:
            return self.r.randbytes(20)
        return record.execution_address if hasattr(record, "execution_address") else record.withdrawal_credentials[12:]

    def deposit(self, fork, state):
        r = self.r
        spec = SPECS[fork]
        existing = r.random() < 0.5
        index = r.randrange(len(state.validators)) if existing else NEW_VALIDATOR + r.randrange(20)
        prefix = r.choices([0, 1, 2, 3], [1, 4, 5, 1])[0]
        threshold = r.choice([0, 0, 0, 31, 32, 40, 8192, 9000]) if fork == "izar" else 0
        credentials = bytes([prefix]) + threshold.to_bytes(2, "little") + bytes(9) + address(index)
        amount = r.choice([1, G, 31 * G, 32 * G, 32 * G, 33 * G, 64 * G, 100 * G, 2048 * G, 5000 * G])
        xmss = r.random() < (0.85 if fork == "izar" else 0.05)
        pubkey = bytes(8) + xmss_pubkeys[index] if xmss else pubkeys[index]
        if existing:
            pubkey = self.request_pubkey(fork, state.validators[index])
        signature = r.randbytes(96)
        if xmss:
            signature = get_vrf_root(index) + r.randbytes(56)
        elif not existing and r.random() < 0.85:
            key = privkeys[index]
            signature = deposit_signature(SPECS["gloas"], spec.DOMAIN_DEPOSIT, key, pubkey, credentials, amount)
        entry = dict(withdrawal_credentials=credentials, amount=amount, signature=signature)
        return spec.DepositRequest(pubkey=pubkey, **entry)

    def withdrawal(self, fork, state):
        v = self.r.choice(state.validators)
        amount = self.r.choice([0, 0, 1, G, 5 * G, 100 * G, FAR])
        pubkey = self.request_pubkey(fork, v)
        return SPECS[fork].WithdrawalRequest(source_address=self.source(v), validator_pubkey=pubkey, amount=amount)

    def consolidation(self, fork, state):
        r = self.r
        source = r.choice(state.validators)
        if fork == "izar":
            targets = [v for v in state.validators if v.max_effective_balance > 33 * G]
        else:
            targets = [v for v in state.validators if v.withdrawal_credentials[:1] == b"\2"]
        target = r.choice(targets if targets and r.random() < 0.9 else state.validators)
        staying = [i for i, v in enumerate(state.validators) if v.exit_epoch == FAR]
        kind = r.random()
        if kind < 0.2:  # to itself, which makes it a compounding validator before Izar
            target = source
        elif kind < 0.6 and fork == "izar" and len(staying) > 1:  # together about as much as the target can hold
            index = r.choice(staying)
            sums = {i: int(state.balances[i] + state.balances[index]) for i in staying if i != index}
            fits = min(sums, key=lambda i: abs(int(state.validators[i].max_effective_balance) + G - sums[i]))
            source, target = state.validators[index], state.validators[fits]
        return SPECS[fork].ConsolidationRequest(
            source_address=self.source(source),
            source_pubkey=self.request_pubkey(fork, source),
            target_pubkey=self.request_pubkey(fork, target),
        )

    def builder_deposit(self, fork, state):
        r = self.r
        spec = SPECS[fork]
        index = NEW_BUILDER + r.randrange(8)
        xmss = r.random() < (0.75 if fork == "izar" else 0)
        prefix = b"\1" if r.random() < 0.08 else bytes(spec.BUILDER_WITHDRAWAL_PREFIX)
        credentials = prefix + bytes(11) + (address(index) if r.random() < 0.8 else r.randbytes(20))
        amount = r.choice([1, G, 2 * G, 50 * G])
        pubkey = bytes(8) + xmss_builder_pubkeys[index] if xmss else builder_pubkeys[index]
        signature = r.randbytes(96)
        if len(state.builders) and r.random() < 0.5:
            pubkey = self.request_pubkey(fork, r.choice(state.builders))
        elif r.random() < 0.85:
            key, domain = builder_privkeys[index], spec.DOMAIN_BUILDER_DEPOSIT
            signature = deposit_signature(SPECS["gloas"], domain, key, pubkey, credentials, amount)
        entry = dict(withdrawal_credentials=credentials, amount=amount, signature=signature)
        return spec.BuilderDepositRequest(pubkey=pubkey, **entry)

    def builder_exit(self, fork, state):
        b = self.r.choice(state.builders)
        return SPECS[fork].BuilderExitRequest(source_address=self.source(b), pubkey=self.request_pubkey(fork, b))

    def validator_pq_registration(self, fork, state):
        r = self.r
        index = r.randrange(len(state.validators))
        v = state.validators[index]
        if r.random() < 0.65:
            key = r.choice([index] * 8 + [OTHER_KEYS + index, r.randrange(len(state.validators))])
            data, threshold = pq_data(key), r.choice([0, 0, 31, 32, 33, 64, 2048, 8192, 8193, 65535])
        else:  # the balance goes to another validator
            target = r.randrange(len(state.validators))
            registered = [x for x in state.validator_pq_registrations if x.target_index == x.validator_index]
            if registered and r.random() < 0.8:
                target = r.choice(registered).target_index
            data = bytes(32) + self.request_pubkey(fork, state.validators[target])
            threshold = 0 if r.random() < 0.95 else 32
        entry = dict(validator_pubkey=self.request_pubkey(fork, v), pq_data=data, sweep_threshold=threshold)
        return SPECS[fork].ValidatorPQRegistrationRequest(source_address=self.source(v), **entry)

    def builder_pq_registration(self, fork, state):
        r = self.r
        index = r.randrange(len(state.builders))
        key = r.choice([index, index, index, 100 + index, r.randrange(len(state.builders))])
        entry = dict(builder_pubkey=self.request_pubkey(fork, state.builders[index]), pq_data=xmss_builder_pubkeys[key])
        return SPECS[fork].BuilderPQRegistrationRequest(source_address=self.source(state.builders[index]), **entry)

    def make_requests(self, fork, state):
        """The execution requests of a payload that is built on state."""
        requests = SPECS[fork].ExecutionRequests.empty()
        makers = {
            "deposits": (self.deposit, 6),
            "withdrawals": (self.withdrawal, 16),
            "consolidations": (self.consolidation, 2),
            "builder_deposits": (self.builder_deposit, 4),
        }
        if len(state.builders):
            makers["builder_exits"] = (self.builder_exit, 3)
        if fork == "heze":
            makers["validator_pq_registrations"] = (self.validator_pq_registration, 8)
            if len(state.builders):
                makers["builder_pq_registrations"] = (self.builder_pq_registration, 4)
        for name, (make, most) in makers.items():
            if self.happens(name):
                setattr(requests, name, [make(fork, state) for _ in range(self.r.choice([1, 1, 2, most]))])
        return requests

    # The block

    def bid(self, spec, state, full):
        r = self.r
        epoch = spec.get_current_epoch(state)
        bid = spec.ExecutionPayloadBid(
            parent_block_hash=state.latest_execution_payload_bid.block_hash if full else state.latest_block_hash,
            parent_block_root=spec.get_block_root_at_slot(state, spec.Slot(state.slot - 1)),
            block_hash=r.randbytes(32),
            prev_randao=spec.get_randao_mix(state, epoch),
            fee_recipient=r.randbytes(20),
            gas_limit=r.randrange(60_000_000),
            builder_index=spec.BUILDER_INDEX_SELF_BUILD,
            slot=state.slot,
            execution_payment=r.choice([0, 0, 0, G]),
        )
        blobs = int(spec.get_blob_parameters(epoch).max_blobs_per_block)
        for _ in range(r.choice([0, 0, min(1, blobs), blobs])):
            bid.blob_kzg_commitments.append(r.randbytes(48))
        everybody = map(spec.BuilderIndex, range(len(state.builders)))
        ready = [i for i in everybody if spec.is_active_builder(state, i) and can_sign(state.builders[i])]
        ready = [i for i in ready if spec.can_builder_cover_bid(state, i, spec.Gwei(0))]
        if ready and self.happens("bids"):
            index = r.choice(ready)
            owed = int(spec.get_pending_balance_to_withdraw_for_builder(state, index))
            free = max(0, int(state.builders[index].balance) - G - owed)
            bid.builder_index, bid.value = index, min(free, r.choice([0, 1, G, 100 * G, free]))
        return bid

    def build(self, fork, state):
        """An unsigned block for the slot of state and the requests of its payload, which only the next block has. None
        if the proposer cannot or should not make a block."""
        spec = SPECS[fork]
        r = self.r
        proposer = spec.get_beacon_proposer_index(state)
        v = state.validators[proposer]
        if v.slashed and r.random() < 0.9:
            return None
        parent_root = state.latest_block_header.hash_tree_root()
        block = spec.BeaconBlock(slot=state.slot, proposer_index=proposer, parent_root=parent_root)
        body = block.body
        body.graffiti = r.randbytes(32)
        if fork == "izar":
            if bytes(v.vrf_root) not in vrf_keys():
                return None
            body.randao_reveal = spec.VRFProof(data=get_vrf_proof(vrf_keys()[bytes(v.vrf_root)], int(state.slot)))
        else:
            epoch = spec.get_current_epoch(state)
            body.randao_reveal = self.sign(spec, state, [privkey(v)], epoch, spec.DOMAIN_RANDAO)

        waiting = state.latest_execution_payload_bid.block_hash != state.latest_block_hash
        full = waiting and self.requests is not None and r.random() < self.delivered
        bid = self.bid(spec, state, full)
        body.signed_execution_payload_bid.message = bid
        if full:
            # The payload can be from before an upgrade, then the types are others and some requests are new
            types = dict(spec.ExecutionRequests._FIELD_TYPES)
            body.parent_execution_requests = spec.ExecutionRequests(
                **{
                    name: types[name].decode_bytes(getattr(self.requests, name).encode_bytes())
                    for name, _ in self.requests._FIELD_TYPES
                }
            )
        # The operations and requests see the state after the parent's requests and the withdrawals
        after = state.copy()
        spec.process_parent_execution_payload(after, block)
        spec.process_withdrawals(after)

        body.attestations = spec.Attestations(data=self.attestations(spec, state))
        if self.happens("proposer_slashings"):
            chosen = self.slashable(spec, after, 2)
            body.proposer_slashings = [self.proposer_slashing(spec, after, index) for index in chosen]
        if self.happens("attester_slashings"):
            chosen = self.slashable(spec, after, 4)
            if chosen:
                body.attester_slashings = [self.attester_slashing(spec, after, chosen)]
        if fork != "izar":
            body.sync_aggregate = self.sync_aggregate(spec, state)
            if self.happens("voluntary_exits"):
                body.voluntary_exits = self.voluntary_exits(spec, after)
            if self.happens("bls_changes"):
                body.bls_to_execution_changes = self.bls_changes(spec, after)
            if self.happens("payload_attestations"):
                body.payload_attestations = [self.payload_attestation(spec, state) for _ in range(r.choice([1, 2, 4]))]

        requests = self.make_requests(fork, after)
        bid.execution_requests_root = requests.hash_tree_root()
        signature = spec.XMSSSignature() if fork == "izar" else bls.G2_POINT_AT_INFINITY
        if bid.builder_index != spec.BUILDER_INDEX_SELF_BUILD:
            key = privkey(state.builders[bid.builder_index])
            signature = self.sign(spec, state, [key], bid, spec.DOMAIN_BEACON_BUILDER)
        body.signed_execution_payload_bid = spec.SignedExecutionPayloadBid(message=bid, signature=signature)
        return block, requests
