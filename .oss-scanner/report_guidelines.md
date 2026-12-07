# How we would like reports written

## Layout and length

- Under one page, in this order: Summary, Affected commit and component,
  Attacker and entry point, Reproduction, Impact, Suggested fix.
- One root cause per report. Group findings that share a root cause.
- Start the title with the component, for example `reqresp:` or `ssz (zig):`.

## What every report should state

- The affected commit, and whether the fault is in TypeScript, Zig, or the NAPI
  boundary between them.
- The least-privileged attacker, the reachable entry point, and the validation
  already performed before the faulty code.
- The violated invariant and the concrete impact.
- For denial of service: input size, required stake or peer access, repetition,
  resource amplification, and recovery.
- Whether reachability is demonstrated or uncertain. Report uncertain
  reachability explicitly rather than dropping it.

## Style

- Plain and succinct. No filler.
- Reproducers are deterministic, local, and offline, written as a test that runs
  with the commands in the threat model.
- Follow `SECURITY.md`. Do not open public issues.
