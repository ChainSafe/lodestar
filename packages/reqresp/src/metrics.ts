import {MetricsRegisterExtra} from "@lodestar/utils";
import {RequestErrorCode} from "./request/errors.js";

export type Metrics = ReturnType<typeof getMetrics>;

/**
 * A collection of metrics used throughout the Req/Resp domain.
 */
export function getMetrics(register: MetricsRegisterExtra) {
  // Using function style instead of class to prevent having to re-declare all MetricsPrometheus types.

  return {
    outgoingRequests: register.gauge<{method: string}>({
      name: "beacon_reqresp_outgoing_requests_total",
      help: "Counts total requests done per method",
      labelNames: ["method"],
    }),
    outgoingOpenedStreams: register.counter<{method: string}>({
      name: "beacon_reqresp_outgoing_opened_streams_total",
      help: "Counts total opened streams per method",
      labelNames: ["method"],
    }),
    outgoingClosedStreams: register.counter<{method: string}>({
      name: "beacon_reqresp_outgoing_closed_streams_total",
      help: "Counts total closed streams per method",
      labelNames: ["method"],
    }),
    outgoingRequestRoundtripTime: register.histogram<{method: string}>({
      name: "beacon_reqresp_outgoing_request_roundtrip_time_seconds",
      help: "Histogram of outgoing requests round-trip time",
      labelNames: ["method"],
      buckets: [0.1, 0.2, 0.5, 1, 5, 10, 15, 60],
    }),
    outgoingErrors: register.gauge<{method: string}>({
      name: "beacon_reqresp_outgoing_requests_error_total",
      help: "Counts total failed requests done per method",
      labelNames: ["method"],
    }),
    outgoingErrorReasons: register.gauge<{reason: RequestErrorCode}>({
      name: "beacon_reqresp_outgoing_requests_error_reason_total",
      help: "Count total outgoing request errors by reason",
      labelNames: ["reason"],
    }),
    incomingRequests: register.gauge<{method: string}>({
      name: "beacon_reqresp_incoming_requests_total",
      help: "Counts total responses handled per method",
      labelNames: ["method"],
    }),
    incomingOpenedStreams: register.counter<{method: string}>({
      name: "beacon_reqresp_incoming_opened_streams_total",
      help: "Counts total incoming opened streams per method",
      labelNames: ["method"],
    }),
    incomingClosedStreams: register.counter<{method: string}>({
      name: "beacon_reqresp_incoming_closed_streams_total",
      help: "Counts total incoming closed streams per method",
      labelNames: ["method"],
    }),
    incomingRequestHandlerTime: register.histogram<{method: string}>({
      name: "beacon_reqresp_incoming_request_handler_time_seconds",
      help: "Histogram of incoming requests internal handling time",
      labelNames: ["method"],
      buckets: [0.1, 0.2, 0.5, 1, 5, 10],
    }),
    incomingRequestRateLimitDelay: register.histogram<{method: string}>({
      name: "beacon_reqresp_incoming_request_rate_limit_delay_seconds",
      help: "Histogram of the time incoming requests over quota were held before being served",
      labelNames: ["method"],
      buckets: [0.1, 0.5, 1, 2, 4],
    }),
    incomingErrors: register.gauge<{method: string}>({
      name: "beacon_reqresp_incoming_requests_error_total",
      help: "Counts total failed responses handled per method",
      labelNames: ["method"],
    }),
    dialErrors: register.gauge({
      name: "beacon_reqresp_dial_errors_total",
      help: "Count total dial errors",
    }),
    selfRateLimiterPeerCount: register.gauge({
      name: "beacon_reqresp_self_rate_limiter_peer_count",
      help: "Count of peers tracked by the self rate limiter",
    }),
    selfRateLimiterRateLimitedPeerCount: register.gauge({
      name: "beacon_reqresp_self_rate_limiter_rate_limited_peer_count",
      help: "Count of peers currently in rate-limit backoff",
    }),
  };
}
