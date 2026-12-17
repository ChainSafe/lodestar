// Failures with a known cause, on either side. A failure of a pair that matches one of these is reported as a known
// issue in the summary row and does not fail the job, anything else on that pair still does. An entry needs the
// client, a pattern for the failure text and a note, optionally a log file with a pattern or a function of the log
// text and the failure that has to confirm the cause, patterns for the failures the cause also explains on that run
// and the link to the issue. Remove an entry once the fix is in the image the nightly runs, the failure stops matching
// on its own.
export const knownIssues = [
  {
    client: "prysm",
    failure: /^lodestar bn \(node 3\): \d+ REST API error responses \(getAggregatedAttestationV2 404 x(?:[1-9]|1\d)\)$/,
    note: "Lodestar hands out attestation data with the next epoch's source after 2/3 of the last slot of an epoch, the prysm aggregators re-fetch the data at that point",
    issue: "https://github.com/ChainSafe/lodestar/issues/10368",
  },
  {
    client: "prysm",
    failure: /^lodestar vc \(node 2\) log: warn: Proposer duties re-org/,
    note: "the prysm beacon node returns the dependent root of the current epoch for next-epoch proposer duties",
    issue: "https://github.com/OffchainLabs/prysm/issues/17681",
  },
  {
    client: "lighthouse",
    failure:
      /^payloads not built on after the first epoch: \d+ \(lighthouse bn \+ lodestar vc\)(?:, \d+ \(lighthouse bn \+ lodestar vc\))*$/,
    // the columns came too late for the payload timeliness committee, each payload needs its own vote, a payload lost
    // for another reason fails
    evidence: [
      "bn3-lodestar.log",
      (log, failure) =>
        [...failure.matchAll(/(\d+) \(lighthouse bn \+ lodestar vc\)/g)].every(([, slot]) =>
          new RegExp(`Produced payload attestation data .*blockSlot=${slot}, payloadPresent=true, blobDataAvailable=false`).test(log)
        ),
    ],
    note: "the lighthouse bn recomputes the cell proofs of a self-built payload before it publishes the data columns, they can arrive after the payload timeliness deadline",
    issue: "https://github.com/sigp/lighthouse/issues/10853",
  },
  {
    client: "nimbus",
    // the second finality wait of the gloas scenario, with the payloads of the nimbus bn paying 0x0
    failure: /^finalized epoch \d+ after 600s, wanted 5 /,
    evidence: ["vc2-lodestar.log", /code=FEE_RECIPIENT_MISMATCH, expected=0x[0-9a-fA-F]{40}, actual=0x0{40}/],
    // the envelopes the Lodestar vc refuses to sign and the nimbus bn dropping its peers, anything else still fails
    covers: [
      /^lodestar vc \(node 2\): \d+ payload envelope errors \(produce \d+\)$/,
      /^lodestar vc \(node 2\) log: error: Error on block duties(?: \(x\d+\))?$/,
      /^lodestar bn \(node 3\): \d+ outgoing req\/resp errors \((?:(?:ping|status) \d+(?:, )?)+\)$/,
      /^lodestar bn \(node 3\): \d+ peer disconnects \(outbound \d+\)$/,
    ],
    note: "from gloas the nimbus bn takes the fee recipient from the expired prepare_beacon_proposer cache, the Lodestar vc does not sign the envelopes paying 0x0, nimbus then drops its peers for not serving the withheld payloads and the network splits",
    issue: "https://github.com/status-im/nimbus-eth2/issues/9644",
  },
  {
    client: "vero",
    failure: /Required field 'SECONDS_PER_SLOT' missing from spec/,
    note: "vero still requires SECONDS_PER_SLOT, the spec only has SLOT_DURATION_MS",
    issue: "https://github.com/serenita-org/vero/issues/353",
  },
];
