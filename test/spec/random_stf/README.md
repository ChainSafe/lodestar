# Random state transition test

Runs random chains through the pyspec and through Lodestar's native state transition and compares the two after every
step. The spec tests cover the cases somebody thought of, this test looks for the others. A difference is a bug in
Lodestar or in the spec, or `states.py` made a start state that no chain can reach.

One case is one random chain on the minimal preset. It has a random config, a start state in the middle of a chain's
life and up to a few epochs of blocks, most of them over a fork upgrade. Both sides must agree on

- whether a block is valid, for each block and for three copies of it with one or two random changes. The state root in
  the block is not checked, and only one in 20 cases has real signatures, because they are slow,
- the state root after each block and after empty slots,
- the unrealized checkpoints.

The forks are those of `supported_forks` in `../write_spec_tests.zig` from Gloas on, the pyspec is the release that
`build.zig.zon` names for the spec tests.

## Usage

Needs [uv](https://docs.astral.sh/uv/).

```bash
# New cases, prints the seed of the first one
test/spec/random_stf/run.sh --minutes 5
# The case of one seed again
test/spec/random_stf/run.sh --seed 123 --cases 1
# The saved cases again
test/spec/random_stf/run.sh --replay test/spec/random_stf/failures/*/*
```

Seeds give the same case only as long as this folder does not change. A saved case does not depend on it.

The nightly workflow `nightly-random-stf.yml` runs new seeds for 30 minutes. To look at a failure, take the seed from
its log or download the saved cases:

```bash
gh run download <run id> -n random-stf-failures -D test/spec/random_stf/failures
```

## A saved case

`failures/<first seed>/<what differs>/` has `case.json` with the values that differ, the config and the steps, `pre.ssz`
with the state before them, and the signed blocks of the steps. If the last step fails on its own, only this one is
saved. If `case.json` has more steps, the last one only fails after the others, which points to a cache.

A crash or a call without an answer for two minutes counts as a difference, `case.json` then has the stack trace.

## Files

- `run.py`: the course of a case, the command line
- `states.py`: random configs and start states
- `blocks.py`: random blocks, `mutate.py`: random changes in them
- `chain.py`: runs and compares the steps, saves and replays failed cases
- `specs.py`: the pyspec, `lodestar.py` and `../random_stf_server.zig`: Lodestar

New fields, operations and requests of a fork have to be added in `states.py` and `blocks.py`. Without that the test
still runs, but they stay empty except for what `mutate.py` puts there.
