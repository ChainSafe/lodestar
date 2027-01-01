"""Random chains in the pyspec and in Lodestar's native state transition, see README.md."""

import argparse
import random
import sys
import time
import traceback
from collections import Counter
from concurrent.futures import ProcessPoolExecutor
from pathlib import Path

from blocks import Blocks
from chain import Chain, Difference, replay, save
from lodestar import ROOT
from mutate import mutate
from specs import FORKS, SLOTS, SPECS, G, configure
from states import random_config, start_state

FAILURES = Path(__file__).resolve().parent / "failures"
SCRIPT = "test/spec/random_stf/run.sh"


def run_case(seed):
    """The random chain of this seed. Returns the Chain and the Difference it ended with, or None instead of each."""
    r = random.Random(seed)
    signing = r.random() < 0.05  # slow, so in few and small cases
    validators = 40 if signing else r.choice([40, 48, 64, 64, 64, 96, 120])
    epoch = 0 if r.random() < 0.05 else r.choice([r.randrange(40, 70), r.randrange(40, 70), r.randrange(9, 40)])
    fork, config = random_config(r, epoch, validators)
    configure(config, signing)
    blocks = Blocks(r)
    try:
        state = start_state(r, fork, validators, epoch, blocks)
    except AssertionError:  # not enough active validators for a committee in every slot
        return None, None
    if r.random() < 0.1:  # a churn of exactly 32 ETH, the largest one without consolidations
        balance = int(SPECS[fork].get_total_active_balance(state))
        config["CONSOLIDATION_CHURN_LIMIT_QUOTIENT"] = max(1, balance * 2 // (65 * G))

    last_fork = max(epoch, *(config.get(f"{name.upper()}_FORK_EPOCH", 0) for name in FORKS))
    epochs = 1 if signing else r.choice([1, 2, 2, 3])
    end = (last_fork + epochs) * SLOTS + r.randrange(SLOTS)
    chain, difference = Chain(config, signing, fork, state), None
    try:
        chain.run("load")
        run_chain(r, chain, blocks, end)
    except Difference as found:
        difference = found
    finally:
        chain.lodestar.close()
    return chain, difference


def run_chain(r, chain, blocks, end):
    block_rate = r.choice([0.4, 0.8, 0.95, 1])
    first = int(chain.state.slot) or 1
    for slot in range(first, end):
        if r.random() >= block_rate:
            continue
        try:
            fork, state = chain.at(slot)
        except Exception:
            chain.run("slots", slot)  # both sides should fail, for example because no active validator is left
            return
        for _ in range(4):  # a slot without a block tests little
            made = blocks.build(fork, state)
            if made is None:
                break
            block, requests = made
            for _ in range(3):
                mutant = block.copy()
                for _ in range(r.choice([1, 1, 1, 1, 2])):
                    mutate(r, mutant)
                chain.run("block", fork, blocks.sign_block(SPECS[fork], state, mutant), False)
            if chain.run("block", fork, blocks.sign_block(SPECS[fork], state, block), True):
                blocks.requests = requests
                chain.blocks[fork] += 1
                if r.random() < 0.2:
                    chain.run("unrealized")
                if r.random() < 0.1:
                    chain.run("load")
                break
    chain.run("slots", end)


def report(chain, difference, seed, directory):
    """Save the case and print how to run it again, once for each kind of difference."""
    folder = save(chain, difference, seed, directory)
    if folder:
        print(f"\n{difference}")
        print(f"Again: {SCRIPT} --seed {seed} --cases 1")
        print(f"Saved: {SCRIPT} --replay {folder.relative_to(ROOT)}", flush=True)


def worker(first, step, last, deadline, directory):
    """Run the cases first, first + step, ... until last or the deadline. Returns the number of cases, of differences
    and of valid blocks in each fork."""
    cases, failed, blocks = 0, 0, Counter()
    for seed in range(first, last, step):
        if time.time() >= deadline:
            break
        try:
            chain, difference = run_case(seed)
            if difference:
                report(chain, difference, seed, directory)
        except Exception as error:
            raise RuntimeError(f"the test itself fails with seed {seed}:\n{traceback.format_exc()}") from error
        cases += 1
        blocks += chain.blocks if chain else {}
        failed += difference is not None
    return cases, failed, blocks


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--seed", type=int, default=int(time.time()) * 10**5, help="of the first case")
    parser.add_argument("--cases", type=int, default=2**62, help="stop after this many")
    parser.add_argument("--minutes", type=float, default=30, help="start no case after this time")
    parser.add_argument("--workers", type=int, default=4)
    parser.add_argument("--replay", type=Path, nargs="+", metavar="FOLDER", help="run these saved cases again")
    options = parser.parse_args()

    if options.replay:
        found = [replay(folder) for folder in options.replay]
        for folder, difference in zip(options.replay, found):
            print(f"{folder}: {difference or 'no difference'}")
        return any(found)

    print(f"seed {options.seed}, forks {' '.join(FORKS)}", flush=True)
    last = options.seed + options.cases
    deadline = time.time() + 60 * options.minutes
    directory = FAILURES / str(options.seed)
    with ProcessPoolExecutor(options.workers) as pool:
        starts = range(options.seed, options.seed + options.workers)
        futures = [pool.submit(worker, start, options.workers, last, deadline, directory) for start in starts]
    cases, failed, blocks = zip(*(future.result() for future in futures))
    cases, failed, blocks = sum(cases), sum(failed), sum(blocks, Counter())
    counts = ", ".join(f"{blocks[fork]} in {fork}" for fork in FORKS)
    print(f"\n{cases} cases, valid blocks: {counts}. {failed} differences" + (f" in {directory}" if failed else ""))
    if cases == 0 or cases >= 50 and min(blocks[fork] for fork in FORKS) < 2 * cases:  # usual are 5 to 20 per case
        print("Too few valid blocks to find anything. Does states.py or blocks.py miss something new?")
        return True
    return failed > 0


if __name__ == "__main__":
    sys.exit(main())
