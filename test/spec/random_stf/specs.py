"""The pyspec modules of the tested forks, minimal preset."""

import importlib
from contextlib import contextmanager

from eth_consensus_specs.utils import bls, xmss

from lodestar import Lodestar

_lodestar = Lodestar()
FORKS = _lodestar.call("forks").decode().split()  # from Gloas on, as far as Lodestar runs the spec tests
_lodestar.close()

SPECS = {fork: importlib.import_module(f"eth_consensus_specs.{fork}.minimal") for fork in FORKS}
DEFAULT_CONFIGS = {fork: spec.config for fork, spec in SPECS.items()}
SLOTS = 8  # per epoch
G = 10**9
FAR = 2**64 - 1


def configure(config, signing):
    """The minimal config with the changes in config. signing: whether signatures are made and verified."""
    bls.bls_active = xmss.xmss_active = signing
    for fork, spec in SPECS.items():
        default = DEFAULT_CONFIGS[fork]
        known = {key: value for key, value in config.items() if hasattr(default, key)}
        spec.config = default._replace(**{key: type(getattr(default, key))(value) for key, value in known.items()})


@contextmanager
def deposit_signatures():
    """Deposit signatures are real in every case. A wrong one does not make a block invalid, so that Lodestar has no
    option to skip them."""
    signing, bls.bls_active = bls.bls_active, True
    try:
        yield
    finally:
        bls.bls_active = signing


for _spec in SPECS.values():
    for _name in ("is_valid_deposit_signature", "is_valid_builder_deposit_signature"):
        if hasattr(_spec, _name):
            setattr(_spec, _name, deposit_signatures()(getattr(_spec, _name)))


def advance(fork, state, slot):
    """Empty slots up to slot with the upgrades on the way. Returns the fork and the state."""
    for next_fork in FORKS[FORKS.index(fork) + 1 :]:
        fork_slot = int(getattr(SPECS[next_fork].config, f"{next_fork.upper()}_FORK_EPOCH")) * SLOTS
        if not state.slot < fork_slot <= slot:
            break
        SPECS[fork].process_slots(state, SPECS[fork].Slot(fork_slot))
        state = getattr(SPECS[next_fork], f"upgrade_to_{next_fork}")(state)
        fork = next_fork
    if state.slot < slot:
        SPECS[fork].process_slots(state, SPECS[fork].Slot(slot))
    return fork, state
