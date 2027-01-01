"""One chain in the pyspec and in Lodestar, compared after every step, and the files of a failed one."""

import json
import re
import traceback
from collections import Counter

import specs
from lodestar import Crashed, Lodestar, Rejected
from specs import SPECS


INVALID = (AssertionError, IndexError, ValueError)  # how the pyspec rejects something, others are bugs of this test


class Difference(Exception):
    """The two sides disagree. key is the same whenever they do so in the same way, detail is for the reader."""

    def __init__(self, key, detail):
        super().__init__(f"{key}\n{detail}")
        self.key = key
        self.detail = detail


def differences(ours, theirs, path=""):
    """Path and both values of every field that differs between two SSZ values of one type."""
    if hasattr(ours, "_FIELD_TYPES"):
        for name, _ in ours._FIELD_TYPES:
            yield from differences(getattr(ours, name), getattr(theirs, name), f"{path}.{name}".lstrip("."))
    elif isinstance(ours, (int, bytes)):
        if ours != theirs:
            yield path, ours, theirs
    else:
        if len(ours) != len(theirs):
            yield f"{path}.length", len(ours), len(theirs)
        for index, (a, b) in enumerate(zip(ours, theirs)):
            yield from differences(a, b, f"{path}[{index}]")


def spec_line(error):
    """Function and source line in the pyspec that raised error."""
    frames = [f for f in traceback.extract_tb(error.__traceback__) if "eth_consensus_specs" in f.filename]
    return f"{frames[-1].name}: {frames[-1].line}" if frames else repr(error)


class Chain:
    """state is the pyspec's state after the last kept step, Lodestar's current state is the same one."""

    def __init__(self, config, signing, fork, state):
        specs.configure(config, signing)
        self.config, self.signing = config, signing
        self.fork, self.state = fork, state
        self.start = (fork, state.encode_bytes())
        self.steps = []
        self.blocks = Counter()  # how many valid blocks the chain has in each fork
        self.ahead = None  # what at() returned last
        self.lodestar = Lodestar()
        self.lodestar.call("config", "".join(f"{key} {value}\n" for key, value in config.items()).encode())

    def run(self, kind, *arguments):
        """One step on both sides. Returns False if both reject it."""
        self.steps.append((kind, *arguments))
        return getattr(self, kind)(*arguments)

    # The steps

    def load(self):
        """Lodestar reads the current state again from its bytes, without the caches of the one before."""
        root = self.ask(self.fork, f"load {self.fork}", self.state.encode_bytes(), lambda: None)[1]
        self.compare("load", self.fork, self.state, root)

    def slots(self, slot):
        """Empty slots up to slot."""
        return self.transition(self.fork, f"slots {slot}", b"", lambda: self.at(slot), keep=True)

    def block(self, fork, signed_block, keep):
        """A block on the current state. keep: whether the state after it becomes the current one."""
        spec = SPECS[fork]

        def process():
            signed = spec.SignedBeaconBlock.decode_bytes(signed_block)
            state = self.at(int(signed.message.slot))[1].copy()
            assert not self.signing or spec.verify_block_signature(state, signed)
            spec.process_block(state, signed.message)
            return fork, state

        command = f"block {fork} {'verify' if self.signing else 'skip'}"
        return self.transition(fork, command, signed_block, process, keep)

    def unrealized(self):
        """The checkpoints that fork choice computes from the state in the middle of an epoch."""

        def justify():
            state = self.state.copy()
            SPECS[self.fork].process_justification_and_finalization(state)
            checkpoints = (state.current_justified_checkpoint, state.finalized_checkpoint)
            return " ".join(f"{int(c.epoch)} {bytes(c.root).hex()}" for c in checkpoints)

        answers = self.ask(self.fork, "unrealized", b"", justify)
        if answers and answers[0] != answers[1].decode():
            raise Difference(f"{self.fork} unrealized checkpoints differ", "pyspec {}\nLodestar {}".format(*answers))

    # How they are compared

    def at(self, slot):
        """The fork and the pyspec's state at slot if the slots before it are empty. Do not change the state."""
        if self.ahead is None or self.ahead[1].slot != slot:
            self.ahead = specs.advance(self.fork, self.state.copy(), slot)
        return self.ahead

    def transition(self, fork, command, payload, ours, keep):
        answers = self.ask(fork, command, payload, ours)
        if answers is None:
            return False
        (fork, state), root = answers
        self.compare(command.split()[0], fork, state, root)
        if keep:
            self.ask(fork, "keep", b"", lambda: None)
            self.fork, self.state, self.ahead = fork, state, None
        return True

    def ask(self, fork, command, payload, ours):
        """What the function ours returns and what Lodestar answers, None if both reject."""
        what = f"{fork} {command.split()[0]}"
        result = answer = error = rejected = None
        try:
            result = ours()
        except INVALID as e:
            error = e
        try:
            answer = self.lodestar.call(command, payload)
        except Rejected as e:
            rejected = e
        except Crashed as e:
            place = re.search(r"src/state_transition/\S+?:\d+", str(e))
            raise Difference(f"{what}: Lodestar crashes at {place and place[0]}", str(e)[-10_000:]) from None
        if error and rejected:
            return None
        if error:
            raise Difference(f"{what}: only the pyspec rejects at {spec_line(error)}", repr(error))
        if rejected:
            raise Difference(f"{what}: only Lodestar rejects with {str(rejected).split()[0]}", str(rejected))
        return result, answer

    def compare(self, what, fork, state, root):
        ours = bytes(state.hash_tree_root())
        if root == ours:
            return
        try:
            theirs = type(state).decode_bytes(self.lodestar.call("state"))
        except Exception as error:
            raise Difference(f"{fork} {what}: root differs and the state can't be read", repr(error)) from error
        # The roots of blocks and states only follow from another field
        found = sorted(differences(state, theirs), key=lambda difference: "_root" in difference[0])
        found = found or [("only the root", ours.hex(), root.hex())]
        names = list(dict.fromkeys(re.sub(r"\d+", "", path) for path, _, _ in found))
        lines = [f"{path}: pyspec {mine}, Lodestar {other}" for path, mine, other in found[:30]]
        raise Difference(f"{fork} {what}: {names[0]} differs", "\n".join([f"all fields: {', '.join(names)}", *lines]))


def save(chain, difference, seed, directory):
    """Write the last step and the state before it, or the whole chain if that step alone does not fail in the same
    way because the reason is an older one, for example in a cache. Returns the folder, None if it exists already."""
    folder = directory / re.sub(r"[^A-Za-z0-9]+", "-", difference.key)[:120]
    try:
        folder.mkdir(parents=True)
    except FileExistsError:
        return None
    fork, state, steps = chain.fork, chain.state.encode_bytes(), [("load",), chain.steps[-1]]
    again = rerun(chain.config, chain.signing, fork, state, steps)
    if again is None or again.key != difference.key:
        (fork, state), steps = chain.start, chain.steps
    (folder / "pre.ssz").write_bytes(state)
    listed = []
    for number, step in enumerate(steps):
        if step[0] == "block":
            (folder / f"block_{number}.ssz").write_bytes(step[2])
            step = ("block", step[1], f"block_{number}.ssz", step[3])
        listed.append(step)
    case = {"key": difference.key, "detail": difference.detail.split("\n"), "seed": seed}
    case |= {"config": chain.config, "signing": chain.signing, "fork": fork, "steps": listed}
    (folder / "case.json").write_text(json.dumps(case, indent=1) + "\n")
    return folder


def replay(folder):
    """Run a saved case. Returns the Difference or None."""
    case = json.loads((folder / "case.json").read_text())
    steps = []
    for step in case["steps"]:
        if step[0] == "block":
            step[2] = (folder / step[2]).read_bytes()
        steps.append(step)
    return rerun(case["config"], case["signing"], case["fork"], (folder / "pre.ssz").read_bytes(), steps)


def rerun(config, signing, fork, state, steps):
    chain = Chain(config, signing, fork, SPECS[fork].BeaconState.decode_bytes(state))
    try:
        for step in steps:
            chain.run(*step)
    except Difference as difference:
        return difference
    finally:
        chain.lodestar.close()
