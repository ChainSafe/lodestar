---
title: Measurement Events
---

# Measurement Events

The beacon node and the validator client can export the measurement events of the [PQ measurement contract](https://github.com/ethDreamer/pq-measurement-spec/tree/fbd01887e8869c4a4c8415082b25b15324648a5e) as OTLP logs. The validator client emits only the proposal duties of the `orbit` family.

## Enabling events

```bash
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://otel-collector:4317 \
OTEL_RESOURCE_ATTRIBUTES=eth.node.id=lodestar-1 \
lodestar beacon --metrics --telemetry-events=cl,orbit --telemetry-deployment-ref=orb-devnet-1/nodes.json
```

- `--telemetry-events` takes a comma-separated list of `cl`, `cl-attestation` and `orbit`, given once. `orbit` is ignored with a warning on a network that schedules no Izar fork.
- `cl` measures the blocks of slots from Gloas on, the split-envelope model of the contract: a block of an earlier fork has no receipt, publication or import record.
- With a mock or disabled execution engine, `cl` declares the execution validation of envelopes not applicable and records no `execution` stage.
- The contexts of `cl` and `cl-attestation` declare the `gossip_id_rule` `ethereum-altair:sha256(domain4||topic_len_le_u64||topic||uncompressed_ssz)[0..20];lowercase-0x-hex`: the gossip message id from Altair on, the SHA-256 of the 4-byte valid-snappy domain, the topic length as little-endian uint64, the topic and the uncompressed SSZ message, cut to 20 bytes and written as lowercase `0x` hex. It is the label other clients declare for the same rule, which analysis compares as an exact string.
- `--metrics` is required: the loss accounting of the events is only exposed on the Prometheus endpoint.
- `--telemetry-deployment-ref` is the `deployment_ref` of the context of every family, at most 256 characters. Without it, contexts name `unknown`.
- `--telemetry-attestation-slots` limits `cl-attestation` to the given slot positions of each epoch.
- A vote the API refuses as already known, by a vote of its validator for the same target epoch seen before, is a `duplicate_suppressed` publication of `cl-attestation` only when its signed root is among those of the votes handed off for publication in the last two epochs, of which at most 16384 are kept, the earliest handed off evicted first. Its fork digest and subnet are not exposed. A different vote of the validator, or a copy first seen on gossip, has no record.
- `--telemetry-attestation-producer` names, in at most 256 characters, the validator client that produces every attestation submitted to the API of this node, as the deployment mapping resolves it. `cl-attestation` then publishes those votes with role `originator` and origin `{basis: "configured_producer", reference}`, which makes them eligible origins. Without it, they are `api_submission` of unknown origin. It needs `cl-attestation` in `--telemetry-events` and `--telemetry-deployment-ref`, the deployment that pins the producer. Set it only where one producer submits to the node, a node shared by several validator clients or fed by a fallback setup cannot name the origin of a vote.

Enabling events does not enable tracing or the export of ordinary logs.

### Validator client

```bash
OTEL_EXPORTER_OTLP_LOGS_ENDPOINT=http://otel-collector:4317 \
OTEL_RESOURCE_ATTRIBUTES=eth.node.id=lodestar-1 \
lodestar validator --metrics --telemetry-events=orbit --telemetry-deployment-ref=orb-devnet-1/nodes.json
```

- `--telemetry-events` takes `orbit` only, given once: `eth.orbit.duty_scheduled` and `eth.orbit.duty_completed` for the block proposal duties of Izar slots the validator client schedules. The beacon node emits the packing and verification events of the family, and no duties. `orbit` is ignored with a warning on a network that schedules no Izar fork.
- `eth.node.id` is the one of its beacon node. The validator client has a `service.instance.id` and an event sequence of its own.
- `--metrics` is required: its health metrics are on its own metrics endpoint, which the deployment collects beside the one of the beacon node.
- `--telemetry-deployment-ref` is the `deployment_ref` of its contexts, as for the beacon node.
- A duty is `published` when the beacon node answers its publication with a success status: by the beacon-APIs once the block passed broadcast validation and was broadcast, and in Lodestar's beacon node once its gossip publish call returned, or for a block it already knows, which it does not publish again. No publication attempt, CL publication or invocation time is exposed. A `400` of the only beacon node, a refusal before the broadcast, fails the duty with reason `publication`, its `cl_publication` and `published_at` `not_reached`. Any other failure of the publication can follow the broadcast and leaves the duty `unknown` at its expiry.
- The request for the block of a proposal times out after `--http.requestTimeout`, one slot by default, which abandons the proposal: with a single beacon node the duty is `missed_deadline`, its `deadline_unix_ns` the start of the request plus that timeout. With fallback beacon nodes, which can restart the request, it fails with reason `construction`.

## Exporter configuration

The exporter is built from these OpenTelemetry JavaScript packages, pinned by the lockfile:

| Package                                  | Version                                      |
| ---------------------------------------- | -------------------------------------------- |
| `@opentelemetry/sdk-logs`                | 3.1.1                                        |
| `@opentelemetry/api-logs`                | 0.223.0                                      |
| `@opentelemetry/resources`               | 3.1.1                                        |
| `@opentelemetry/otlp-exporter-base`      | 0.301.2 (exact)                              |
| `@opentelemetry/otlp-grpc-exporter-base` | 0.301.2 (exact), with `@grpc/grpc-js` 1.14.7 |
| `@opentelemetry/otlp-transformer`        | 0.301.2 (exact)                              |

The standard variables configure it. A signal-specific `OTEL_EXPORTER_OTLP_LOGS_*` variable wins over its general `OTEL_EXPORTER_OTLP_*` counterpart, and an empty variable is unset. A value the exporter would ignore or could not use stops the node at startup with an error, in the beacon node before it initializes its beacon state or starts a checkpoint sync.

| Variable                                                      | Behavior                                                                                                                                                                                                                                                                                  |
| ------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `..._PROTOCOL`                                                | `grpc` (default) or `http/protobuf`. `http/json` is not supported.                                                                                                                                                                                                                        |
| `..._ENDPOINT`                                                | An `http` or `https` URL. A signal-specific HTTP endpoint is used as given, `v1/logs` is appended to a general one.                                                                                                                                                                       |
| `..._HEADERS`                                                 | `key=value` items, URL-encoded. A `;` is written `%3B`, a raw one is refused. Decoded, a key of other than letters, digits, `_`, `.` and `-` or ending in `-bin` and a value of other than printable ASCII are refused, as gRPC or HTTP would refuse them. Their values are never logged. |
| `..._COMPRESSION`                                             | `gzip` or `none` (default).                                                                                                                                                                                                                                                               |
| `..._TIMEOUT`                                                 | Milliseconds of one export call, a positive integer, 10000 by default.                                                                                                                                                                                                                    |
| `..._CERTIFICATE`, `..._CLIENT_CERTIFICATE`, `..._CLIENT_KEY` | Readable PEM files, for an `https` endpoint only. The client certificate and key are given together.                                                                                                                                                                                      |
| `OTEL_RESOURCE_ATTRIBUTES`                                    | `key=value` items, values URL-encoded, which must hold `eth.node.id`. An item without `=` or a key is refused. Other attributes are kept as resource attributes.                                                                                                                          |
| `OTEL_SERVICE_NAME`                                           | `service.name`, `lodestar-bn` or `lodestar-vc` by default.                                                                                                                                                                                                                                |

`service.instance.id` is a UUID made at every start of the process, the `process_id` of its events. A `service.instance.id` in `OTEL_RESOURCE_ATTRIBUTES` is ignored with a warning. The process logs it at startup, with the node id and the families, in the `Exporting telemetry events` line, which maps each process lifetime to its metrics target.

Records are exported in the instrumentation scope `lodestar-pq-telemetry`, version `7`, with their event name as `EventName` and as display body, severity `INFO` and their source time as timestamp. Warnings and errors of the SDK are logged as warnings, with header values and endpoint credentials redacted.

## Delivery and bounds

- At most 8192 records are handed to the SDK and not yet settled. A record beyond that is dropped as `queue_full`. The batch queue of the SDK holds 16384, so it never drops one itself.
- Records are sent one batch of up to 512 at a time, a batch a second after its first record or as soon as 512 wait. At shutdown they are drained within 5 seconds, and what is still unsettled then is dropped as `shutdown`.
- A record holds at most 128 attributes and no attribute value is truncated. A record the SDK would not export whole is dropped as `record_invalid`.
- Contexts are announced again every 10 minutes, and all of them once the receiver answers an export call after a failed one, as when the collector comes back. Each goes in a request of its own, with one submission at a time. A failed or rejected submission of a context is no loss. A context never acknowledged is dropped once at shutdown, as `shutdown`.

## Failed calls and acknowledgements

One export call is one call of `LogRecordExporter.export` of the SDK exporter and its callback. Over HTTP the SDK retries status 429, 502, 503 and 504, timeouts and transient network errors up to 5 times within the call, with backoff and within the timeout: those attempts are not seen or counted. Over gRPC it never retries.

The response of a successful call is decoded for its `partial_success`. Its `rejected_log_records` `R` must satisfy `0 <= R <= N` for the `N` records of the request. `R` records are dropped as `export_rejected`, under their event when the request holds one event and under `unknown` otherwise. A response that cannot be decoded, a successful call whose response body was not received, or an invalid `R` is a failed call. A failed call drops all its records as `export_failed`. A request with a valid `partial_success` is never retried.

## Health metrics

All series of the enabled families start at zero. The beacon node and the validator client close their metrics server only after the telemetry drained at shutdown, so a scrape then reads what the drain dropped.

| Metric                                             | Unit and labels                                                                                                                                                         |
| -------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `pq_measurement_generated_total`                   | Records made, before their admission. `event`.                                                                                                                          |
| `pq_measurement_dropped_total`                     | Records made and not delivered. `event` (or `unknown`), `reason`: `queue_full`, `record_invalid`, `export_rejected`, `export_failed`, `shutdown`.                       |
| `pq_measurement_export_errors_total`               | Failed export calls.                                                                                                                                                    |
| `pq_measurement_export_rejected_submissions_total` | Submissions a receiver rejected, announcements of a context again included. `event` (or `unknown`). It overlaps `dropped{reason="export_rejected"}`, never add the two. |
| `pq_measurement_observation_losses_total`          | Observations lost before a record was made of them. `event`, `reason`: `capacity`, `withheld`, `other`.                                                                 |
| `pq_measurement_hook_failures_total`               | Exceptions of a measurement hook, each losing what it was observing. `hook`, of a fixed set.                                                                            |

`withheld` counts the receipts held back because their first delivery cannot be proven: a new vote of `cl-attestation` in the four slots after a `capacity` loss, a new block or envelope of `cl` in the 64 slots after one, or one withheld before. It is coverage held back, not lost tracking, and reads apart from `capacity` and `other`.

## What is not observed

- The invocation and the result of a publication whose hop to the network thread failed, which closes as `unknown`, `interrupted`, and the invocation of one still open at its expiry. Both clocks of a publication are read on the network thread around gossipsub's publish, whether it returns or throws.
- The attempts the SDK makes within one HTTP call.
- Delivery beyond the receiver: an acknowledgement covers one hop, and a timeout can follow its admission.
- The event of a rejected record of a request that holds several events.
- Records lost when the process ends without a shutdown.
- Exceptions of the hooks on the network thread, which record attestation subnet subscriptions. They are logged, not counted.
