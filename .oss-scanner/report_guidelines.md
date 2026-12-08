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
- Include a deterministic regression test that runs in the [offline scanner image](./README.md).
- For node-level findings, prefer a maintainer A/B check on a local Kurtosis devnet.
  Give the node configuration and the observable result for the affected and
  patched builds using the same test. [Lodestar Kurtosis guide](../docs/pages/contribution/testing/kurtosis.md)
- Send vulnerability reports privately as described in [SECURITY.md](../SECURITY.md).
