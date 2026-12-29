"""Random configs and start states: validators, builders, queues and registrations in every part of their life.

A state that no chain can reach is a false alarm sooner or later. So the fields are set in the order in which a chain
sets them, and each function makes its fields fit to the ones that are already there."""

from functools import cache, partial

from eth_consensus_specs.test.helpers.fulu.state import initialize_proposer_lookahead
from eth_consensus_specs.test.helpers.genesis import create_genesis_state
from eth_consensus_specs.test.helpers.gloas.state import initialize_ptc_window
from eth_consensus_specs.test.helpers.keys import get_vrf_root, xmss_builder_pubkeys, xmss_pubkeys

from specs import FAR, FORKS, SLOTS, SPECS, G

# The test keys from here on belong to nobody in the start state, validators register them instead of their own
OTHER_KEYS = 256


def address(index):
    return b"\x11" * 12 + int(index).to_bytes(8, "big")


def pq_data(index):
    return xmss_pubkeys[index] + get_vrf_root(index)


def random_config(r, epoch, validators):
    """The fork to start with at epoch and a config. Its limits and delays are so small that they show an effect
    within a few epochs. Most cases end in the newest fork and cross the upgrade to it."""
    last = r.choice([len(FORKS) - 1] * 5 + list(range(len(FORKS))))
    first = max(0, last - r.choice([0, 1, 1]))
    config = {f"{name}_FORK_EPOCH": 0 for name in ("ALTAIR", "BELLATRIX", "CAPELLA", "DENEB", "ELECTRA", "FULU")}
    fork_epoch = 0
    for index, fork in enumerate(FORKS[: last + 1]):
        if index > first:
            fork_epoch = max(fork_epoch, epoch) + r.choice([1, 1, 2, 3])
        config[f"{fork.upper()}_FORK_EPOCH"] = fork_epoch
    config |= {
        "CORE_SIZE": r.choice([8, 16, 24, 24, validators // 2, validators, 2 * validators]),
        "ORBIT_SIZE": r.choice([1, 4, 8, 16, 32]),
        "SHARD_COMMITTEE_PERIOD": r.choice([1, 2, 4, 64]),
        "MIN_VALIDATOR_WITHDRAWABILITY_DELAY": r.choice([1, 2, 2, 4, 256]),
        "UNREGISTERED_VALIDATOR_WITHDRAWABILITY_DELAY": r.choice([1, 3, 8, 16384]),
        "MIN_BUILDER_WITHDRAWABILITY_DELAY": r.choice([1, 2]),
        "CONSOLIDATION_CHURN_LIMIT_QUOTIENT": r.choice([1, 1, 1, 2, 8, 32, 64, 1024]),
        "CHURN_LIMIT_QUOTIENT_GLOAS": r.choice([2, 16, 64]),
        "MIN_PER_EPOCH_CHURN_LIMIT_ELECTRA": r.choice([64, 64, 128, 1000]) * G,
        "MAX_PER_EPOCH_ACTIVATION_CHURN_LIMIT_GLOAS": r.choice([128, 1000]) * G,
        "MAX_BLOBS_PER_BLOCK_ELECTRA": r.choice([0, 6, 21]),
        "INACTIVITY_SCORE_BIAS": r.choice([4, 4, 100]),
        "INACTIVITY_SCORE_RECOVERY_RATE": r.choice([16, 16, 1]),
    }
    return FORKS[first], config


@cache  # slow, and from epoch 1 on everything in it that depends on the config is replaced
def _old_genesis(spec, validators):
    return create_genesis_state(spec, [32 * G] * validators, 32 * G)


def start_state(r, fork, validators, epoch, blocks):
    """The state of fork at the first slot of epoch, before the block of that slot. blocks makes the deposits and the
    requests of the last payload."""
    if epoch == 0:
        spec = SPECS[fork]
        state = create_genesis_state(spec, [32 * G] * validators, 32 * G)
        if fork == "heze":
            for index, v in enumerate(state.validators):
                v.withdrawal_credentials = b"\1" + bytes(11) + address(index)
            _registrations(r, spec, state, epoch)
        return state

    base = "heze" if fork == "izar" else fork
    spec = SPECS[base]
    state = _old_genesis(spec, validators).copy()
    bid = spec.ExecutionPayloadBid(parent_block_hash=r.randbytes(32), block_hash=r.randbytes(32), gas_limit=30_000_000)
    bid.builder_index = spec.BUILDER_INDEX_SELF_BUILD
    _history(r, spec, state, epoch)
    _validators(r, spec, state, epoch)
    _builders(r, spec, state, epoch, bid)
    _queues(r, spec, state, epoch, lambda: blocks.deposit(base, state))
    for index, v in enumerate(state.validators):  # the consolidations moved some exits into the past
        if v.exit_epoch < epoch:
            state.previous_epoch_participation[index] = 0
    if base == "heze":
        _registrations(r, spec, state, epoch)
    bid.slot = state.latest_block_header.slot
    bid.parent_block_root = state.latest_block_header.parent_root
    state.latest_execution_payload_bid = bid
    state.latest_block_hash = bid.parent_block_hash
    if fork == "izar":
        spec = SPECS[fork]
        state = spec.upgrade_to_izar(state)
        state.fork.epoch = 0
        _izar(r, spec, state, epoch, lambda: blocks.deposit(fork, state))
    state.proposer_lookahead = initialize_proposer_lookahead(spec, state)
    state.ptc_window = initialize_ptc_window(spec, state)
    blocks.requests = blocks.make_requests(fork, state)
    state.latest_execution_payload_bid.execution_requests_root = blocks.requests.hash_tree_root()
    return state


def _history(r, spec, state, epoch):
    """Roots with skipped slots, delivered payloads, and checkpoints as usual, one epoch late or in a leak."""
    slot = epoch * SLOTS
    state.slot = slot
    state.randao_mixes = spec.RandaoMixes(data=[r.randbytes(32) for _ in state.randao_mixes])
    header = spec.BeaconBlockHeader(
        slot=slot - r.choice([1, 1, 1, 1, 1, 2, 3, 9, 20]),
        proposer_index=r.randrange(len(state.validators)),
        parent_root=r.randbytes(32),
        state_root=r.randbytes(32),
        body_root=r.randbytes(32),
    )
    state.latest_block_header = header
    roots, available = [None] * 64, [False] * 64
    root = r.randbytes(32)
    skipped = r.choice([0, 0.1, 0.5])
    for past in range(slot - 64, slot):
        if past == header.slot:
            root = bytes(header.hash_tree_root())
        elif past < header.slot and r.random() >= skipped:
            root = r.randbytes(32)
            available[past % 64] = r.random() < 0.8 and past > slot - 64  # the oldest one is where the next one goes
        roots[past % 64] = root
    state.block_roots = spec.BlockRoots(data=roots)
    state.state_roots = spec.StateRoots(data=[r.randbytes(32) for _ in range(64)])
    state.execution_payload_availability = spec.ExecutionPayloadAvailability(data=available)

    justified, previous, finalized, bits = r.choice([(1, 2, 2, "1111")] * 3 + [(2, 2, 3, "0110"), (6, 6, 7, "0000")])
    state.current_justified_checkpoint, state.previous_justified_checkpoint, state.finalized_checkpoint = (
        spec.Checkpoint(epoch=epoch - past, root=roots[(epoch - past) * SLOTS % 64])
        for past in (justified, previous, finalized)
    )
    state.justification_bits = spec.JustificationBits(data=[bit == "1" for bit in bits])


def _validators(r, spec, state, epoch):
    """Validators in every part of their life, with their balances, votes and inactivity scores."""
    delay = int(spec.config.MIN_VALIDATOR_WITHDRAWABILITY_DELAY)
    finalized = int(state.finalized_checkpoint.epoch)
    healthy, voting = r.choice([0.7, 0.85, 0.95]), r.choice([0.3, 0.7, 0.9, 1.0])
    scores = [0, 4, 40, 400] if epoch - finalized > 5 else [0, 0, 0, 0, 1, 4, 17]
    balances, flags = [], []
    for index, v in enumerate(state.validators):
        kind = r.choice([0, 1, 1, 1, 1, 2, 2, 2, 2])
        if kind:
            v.withdrawal_credentials = bytes([kind]) + bytes(11) + address(index)
        normal = [32] * 12 + [31, 24, 17, 16]
        v.effective_balance = r.choice([32, 32, 33, 40, 64, 100, 500, 1024, 2047, 2048] if kind == 2 else normal) * G
        # The last two are just not enough to change the effective balance
        excess = [0, 0, r.randrange(-G // 4, G // 4), r.randrange(5 * G // 4), 30 * G, -G // 4, 5 * G // 4]
        balance = int(v.effective_balance) + r.choice(excess)

        others = ["new", "waiting", "queued", "exiting", "exited", "withdrawable", "withdrawn", "slashed"]
        life = "active" if r.random() < healthy else r.choice([*others, "exiting", "slashed"])
        v.activation_eligibility_epoch = v.activation_epoch = 0
        if life == "active" and r.random() < 0.25:
            activated = max(0, epoch - r.randrange(8))
            v.activation_eligibility_epoch, v.activation_epoch = max(0, activated - 8), activated
        elif life == "new":
            v.activation_eligibility_epoch = v.activation_epoch = FAR
        elif life == "waiting":
            v.activation_eligibility_epoch = r.choice([finalized, finalized + 1, epoch])
            v.activation_epoch = FAR
        elif life == "queued":
            v.activation_eligibility_epoch = finalized - 1
            v.activation_epoch = epoch + r.choice([1, 2, 4])
        elif life == "exiting":
            v.exit_epoch = epoch + r.choice([1, 1, 2, 3, 5])
            v.withdrawable_epoch = v.exit_epoch + delay
        elif life in ("exited", "withdrawable", "withdrawn"):
            v.exit_epoch = max(1, epoch - r.choice([0, 1, 2]) - (0 if life == "exited" else delay))
            v.withdrawable_epoch = v.exit_epoch + delay
            if life == "withdrawn" and v.withdrawable_epoch <= epoch:
                v.effective_balance = balance = r.choice([0, 0, G])
        elif life == "slashed":
            slashed = max(0, epoch - r.choice([0, 1, 2, 29, 30, 31, 32, 33, 34, 61, 62, 63]))
            v.slashed = True
            v.exit_epoch = slashed + 5
            v.withdrawable_epoch = max(slashed + 64, slashed + 5 + delay)
            state.slashings[slashed % 64] += v.effective_balance
            balance -= balance // 4096 + r.choice([0, 0, G])
        balances.append(balance)
        voted = v.activation_epoch < epoch <= v.exit_epoch and not v.slashed and r.random() < voting
        flags.append(r.choice([7, 7, 7, 3, 2, 1]) if voted else 0)
    state.balances = spec.Balances(data=balances)
    state.previous_epoch_participation = spec.EpochParticipation(data=flags)
    state.inactivity_scores = spec.InactivityScores(data=[r.choice(scores) for _ in balances])
    exits = [int(v.exit_epoch) for v in state.validators if v.exit_epoch != FAR]
    state.earliest_exit_epoch = max([epoch + 5, *exits])
    state.exit_balance_to_consume = r.choice([0, 0, r.randrange(64 * G)])


def _builders(r, spec, state, epoch, bid):
    """Builders in every part of their life and what they owe. bid, the one in the last block, can be of one of them."""
    if r.random() < 0.04:
        state.builders = spec.Builders()
        return
    finalized = int(state.finalized_checkpoint.epoch)
    for b in state.builders:
        b.balance = r.choice([0, 1, 3, 40, 1000]) * G + r.choice([0, r.randrange(G)])
        b.deposit_epoch = r.choice([0, 0, 0, finalized - 1, finalized, epoch])
        b.withdrawable_epoch = r.choice([FAR] * 4 + [epoch - 1, epoch, epoch + 1, epoch + 2])
        b.version = 1 if r.random() < 0.02 else 0
    free = [max(0, int(b.balance) - G) for b in state.builders]

    def withdrawal():
        index = r.randrange(len(free))
        amount = min(r.choice([1, G // 2, 3 * G, 100 * G]), free[index])
        free[index] -= amount
        return spec.BuilderPendingWithdrawal(fee_recipient=r.randbytes(20), amount=amount, builder_index=index)

    def payment(slot, weight, proposer):
        owed = withdrawal()
        if owed.amount:
            entry = spec.BuilderPendingPayment(weight=weight * G, withdrawal=owed, proposer_index=proposer)
            state.builder_pending_payments[slot % SLOTS] = entry
        return owed

    slot, header = int(state.slot), state.latest_block_header
    for past in range(slot - SLOTS, slot):
        if past != header.slot and r.random() < 0.4:
            payment(past, r.choice([0, 0, 200, 100_000]), r.randrange(len(state.validators)))
    if header.slot >= slot - SLOTS and r.random() < 0.6:
        owed = payment(int(header.slot), 0, header.proposer_index)
        if owed.amount:
            bid.builder_index, bid.value, bid.fee_recipient = owed.builder_index, owed.amount, owed.fee_recipient
    for _ in range(r.choice([0, 0, 1, 3, 9])):
        owed = withdrawal()
        if owed.amount:
            state.builder_pending_withdrawals.append(owed)
    state.next_withdrawal_builder_index = r.randrange(len(free))


def _queues(r, spec, state, epoch, make_deposit):
    """Pending deposits, partial withdrawals and consolidations."""
    slot = int(state.slot)
    small = r.random() < 0.15  # then their number is what limits an epoch, not the churn
    for past in sorted(r.randrange(slot - 80, slot) for _ in range(25 if small else r.choice([0, 1, 3, 8, 8]))):
        d = make_deposit()
        amount = min(int(d.amount), G) if small else d.amount
        entry = dict(pubkey=d.pubkey, withdrawal_credentials=d.withdrawal_credentials, signature=d.signature)
        state.pending_deposits.append(spec.PendingDeposit(**entry, amount=amount, slot=max(0, past)))
    state.deposit_balance_to_consume = r.choice([0, 0, r.randrange(100 * G)])
    state.next_withdrawal_validator_index = r.randrange(len(state.validators))

    active = [i for i, v in enumerate(state.validators) if v.activation_epoch <= epoch and v.exit_epoch == FAR]
    if spec.fork == "izar":
        large = [i for i in active if state.validators[i].max_effective_balance > 32 * G]
    else:
        large = [i for i in active if state.validators[i].withdrawal_credentials[:1] == b"\2"]
    if len(large) < 2:
        return
    r.shuffle(large)
    free = 64 - len(state.pending_partial_withdrawals)
    count = r.choice([0, 0, 0, 1, 1, 1, 3, 3, 3, 6, 6, 6, free])
    for withdrawable in sorted(epoch + r.randrange(4) for _ in range(min(count, free))):
        index = large[0] if count > 6 else r.choice(large)  # a full queue of one validator, the others stay free
        entry = dict(validator_index=index, amount=r.choice([1, G, 5 * G, 3000 * G]), withdrawable_epoch=withdrawable)
        state.pending_partial_withdrawals.append(spec.PendingPartialWithdrawal(**entry))

    delay = int(spec.config.MIN_VALIDATOR_WITHDRAWABILITY_DELAY)
    withdrawing = {int(w.validator_index) for w in state.pending_partial_withdrawals}
    for exit_epoch in sorted(epoch + r.choice([-2, -1, 0, 1, 2]) for _ in range(r.choice([0, 1, 2, 4]))):
        staying = [i for i in active if state.validators[i].exit_epoch == FAR]
        target = r.choice([i for i in large if i in staying] or [None])
        busy = withdrawing | {int(c.target_index) for c in state.pending_consolidations} | {target}
        sources = [i for i in staying if i not in busy and state.validators[i].activation_epoch < exit_epoch]
        if target is None or not sources:
            break
        source = r.choice(sources)
        state.pending_consolidations.append(spec.PendingConsolidation(source_index=source, target_index=target))
        state.earliest_consolidation_epoch = max(state.earliest_consolidation_epoch, exit_epoch)
        v = state.validators[source]
        v.exit_epoch, v.withdrawable_epoch = exit_epoch, exit_epoch + delay
        event = r.random()
        if event < 0.2:  # the source is slashed after the request
            v.slashed, v.withdrawable_epoch = True, max(exit_epoch + delay, epoch + 63)
            state.slashings[(epoch - 1) % 64] += v.effective_balance
        elif event < 0.35:  # the target exits after the request
            v = state.validators[target]
            v.exit_epoch = epoch + r.choice([3, 4, 5])
            v.withdrawable_epoch = v.exit_epoch + delay


def _registrations(r, spec, state, epoch):
    """PQ registrations before and after finality: the own key, another one, or the balance to another validator."""
    finalized = int(state.finalized_checkpoint.epoch) * SLOTS
    slots = [0] * 6 + ([finalized - 1, finalized, finalized + 1, int(state.slot) - 1] if epoch else [])
    rate = r.choice([0.6, 0.9, 1.0, 1.0])
    thresholds = [0, 0, 0, 1, 31, 32, 33, 64, 2048, 4096, 8192, 8193, 65535]
    found = []
    for index, v in enumerate(state.validators):
        may_register = spec.has_execution_withdrawal_credential(v) and (v.exit_epoch == FAR or r.random() < 0.5)
        if may_register and r.random() < rate:
            key = OTHER_KEYS + index if r.random() < 0.08 else index
            entry = dict(validator_index=index, target_index=index, pq_data=pq_data(key))
            found.append(dict(**entry, sweep_threshold=r.choice(thresholds), slot=r.choice(slots)))
    staying = [x for x in found if state.validators[x["validator_index"]].exit_epoch == FAR]
    r.shuffle(staying)
    if r.random() < 0.5:  # what is queued for a withdrawal does not move with the balance
        withdrawing = {int(w.validator_index) for w in state.pending_partial_withdrawals}
        staying.sort(key=lambda x: x["validator_index"] not in withdrawing)
    for x in staying[: r.choice([0, 0, 2, 5]) if len(staying) > 20 else 0]:
        target = r.choice(staying)["validator_index"]
        if target != x["validator_index"]:
            x.update(target_index=target, pq_data=bytes(80), sweep_threshold=0)
    r.shuffle(found)
    state.validator_pq_registrations = spec.ValidatorPQRegistrations(
        data=[spec.ValidatorPQRegistration(**x) for x in found]
    )
    for index, b in enumerate(state.builders):
        if r.random() < 0.6:
            entry = dict(builder_pubkey=b.pubkey, pq_data=xmss_builder_pubkeys[index], slot=r.choice(slots))
            state.builder_pq_registrations.append(spec.BuilderPQRegistration(**entry))


def _izar(r, spec, state, epoch, make_deposit):
    """Turn the state right after the upgrade into one of a later epoch."""
    for v in state.validators:
        if r.random() < 0.2:
            v.max_effective_balance = max(int(v.effective_balance), r.choice([32, 33, 64, 64, 2048, 4096, 8192]) * G)
    _queues(r, spec, state, epoch, make_deposit)

    core_size = int(spec.config.CORE_SIZE)
    admitted = r.choice([1, 0.8, 0.5])  # below 1 some of the highest ranks still wait for their entry
    core = None
    for set_epoch in map(spec.Epoch, (epoch - 1, epoch, epoch + 1)):
        candidates = spec.get_attesting_candidates(state, set_epoch)
        ranked = sorted(candidates, key=partial(spec.get_core_rank, state, set_epoch))
        if core is None or r.random() < 0.3:
            core = [i for i in ranked if r.random() < admitted][:core_size]
        core = [i for i in ranked if i in core]
        others = [i for i in candidates if i not in core]
        orbit = spec.compute_orbit_indices(state, set_epoch, others)
        entry = spec.AttestingSet(epoch=set_epoch, core=core, orbit=orbit, orbit_candidate_count=len(others))
        state.attesting_sets[set_epoch % 3] = entry

    # The budget for entries to the core: nothing, something, or exactly what the first one costs
    waiting = spec.get_attesting_candidates(state, spec.Epoch(epoch + 2))
    waiting = [state.validators[i] for i in waiting if i not in core and state.validators[i].exit_epoch == FAR]
    displaced = 2 * int(state.validators[core[-1]].effective_balance) if len(core) == core_size else 0
    first = max((int(v.effective_balance) for v in waiting), default=0) + displaced
    exact = max(0, first - int(spec.get_core_entry_churn_limit(state)))
    state.core_entry_balance = r.choice([0, r.randrange(3 * 8192) * G, exact])

    leak = epoch - int(state.finalized_checkpoint.epoch) > 5
    if len(waiting) > 8 and r.random() < (0.5 if leak else 0.03):  # everybody leaves the core
        for v in (state.validators[i] for i in core):
            v.exit_epoch = min(v.exit_epoch, epoch + 2)
            v.withdrawable_epoch = v.exit_epoch + int(spec.config.MIN_VALIDATOR_WITHDRAWABILITY_DELAY)
    voters = state.attesting_sets[(epoch - 1) % 3]
    voters = {*voters.core, *voters.orbit}
    for index in range(len(state.validators)):
        if index not in voters:
            state.previous_epoch_participation[index] = 0
