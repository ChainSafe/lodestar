const std = @import("std");
const Histogram = @import("../metrics/histogram.zig").Duration;
const rr = @import("events.zig");
const constants = @import("constants.zig");

pub const OutgoingTime = Histogram(&.{ 100, 200, 500, 1000, 5000, 10000, 15000, 60000 });
pub const IncomingTime = Histogram(&.{ 100, 200, 500, 1000, 5000, 10000 });
pub const ErrorReason = enum {
    REQUEST_ERROR_DIAL_ERROR,
    REQUEST_ERROR_DIAL_TIMEOUT,
    REQUEST_ERROR_REQUEST_TIMEOUT,
    REQUEST_ERROR_RESP_TIMEOUT,
    REQUEST_ERROR_INVALID_RESPONSE_SSZ,
    REQUEST_ERROR_INVALID_REQUEST,
    REQUEST_ERROR_SERVER_ERROR,
    RESOURCE_UNAVAILABLE_ERROR,
    REQUEST_ERROR_UNKNOWN_ERROR_STATUS,
    REQUEST_ERROR_REQUEST_ERROR,
    REQUEST_ERROR_EMPTY_RESPONSE,
    RESPONSE_ERROR_RATE_LIMITED,

    /// Only outbound failures carry the request phase needed to classify timeouts.
    pub fn fromFailure(failed: *const rr.Event.Failed) ErrorReason {
        return switch (failed.reason) {
            .timeout => switch (failed.phase.?) {
                .negotiation => .REQUEST_ERROR_DIAL_TIMEOUT,
                .request => .REQUEST_ERROR_REQUEST_TIMEOUT,
                .response => .REQUEST_ERROR_RESP_TIMEOUT,
            },
            .negotiation_failed => |failure| if (failure == .timeout) .REQUEST_ERROR_DIAL_TIMEOUT else .REQUEST_ERROR_DIAL_ERROR,
            .negotiation_rejected => .REQUEST_ERROR_DIAL_ERROR,
            .invalid_response, .too_many_chunks, .unknown_context => .REQUEST_ERROR_INVALID_RESPONSE_SSZ,
            .empty_response => .REQUEST_ERROR_EMPTY_RESPONSE,
            .peer_error => |err| {
                // Peers signal rate limiting with different status codes.
                const message = failed.errorMessage();
                if (std.ascii.findIgnoreCase(message, "rate limit") != null or
                    std.ascii.startsWithIgnoreCase(message, "wait ") or
                    (err.code == constants.result_server_error and std.mem.eql(u8, message, "REQUEST_ERROR_RATE_LIMITED")))
                    return .RESPONSE_ERROR_RATE_LIMITED;

                return switch (err.code) {
                    constants.result_invalid_request => .REQUEST_ERROR_INVALID_REQUEST,
                    constants.result_server_error => .REQUEST_ERROR_SERVER_ERROR,
                    constants.result_resource_unavailable => .RESOURCE_UNAVAILABLE_ERROR,
                    else => .REQUEST_ERROR_UNKNOWN_ERROR_STATUS,
                };
            },
            else => .REQUEST_ERROR_REQUEST_ERROR,
        };
    }
};
pub const error_reason_count = @typeInfo(ErrorReason).@"enum".field_names.len;

pub const AdmissionRefusal = enum {
    connection_capacity,
    protocol_concurrency,
    peer_quota,
    address_quota,
    global_quota,
};
pub const admission_refusal_count = @typeInfo(AdmissionRefusal).@"enum".field_names.len;

pub const InboundPhase = enum { receiving_request, waiting_start, ready, waiting_host, writing_response, terminal };
pub const inbound_phase_count = @typeInfo(InboundPhase).@"enum".field_names.len;

pub const ProtocolCounters = struct {
    outgoing: u64 = 0,
    outgoing_opened: u64 = 0,
    outgoing_closed: u64 = 0,
    incoming: u64 = 0,
    outgoing_errors: u64 = 0,
    incoming_errors: u64 = 0,
    admission_refusals: [admission_refusal_count]u64 = @splat(0),
    outgoing_time: OutgoingTime = .{},
    incoming_time: IncomingTime = .{},
};

test "request error labels match host timeout phases and response status mapping" {
    const request: rr.RequestHandle = .{ .index = 0, .generation = 1, .direction = .outbound };

    for ([_]struct { rr.Failure, rr.RequestPhase, ErrorReason }{
        .{ .negotiation_rejected, .negotiation, .REQUEST_ERROR_DIAL_ERROR },
        .{ .{ .negotiation_failed = .malformed }, .negotiation, .REQUEST_ERROR_DIAL_ERROR },
        .{ .timeout, .negotiation, .REQUEST_ERROR_DIAL_TIMEOUT },
        .{ .{ .negotiation_failed = .timeout }, .negotiation, .REQUEST_ERROR_DIAL_TIMEOUT },
        .{ .timeout, .request, .REQUEST_ERROR_REQUEST_TIMEOUT },
        .{ .timeout, .response, .REQUEST_ERROR_RESP_TIMEOUT },
        .{ .empty_response, .response, .REQUEST_ERROR_EMPTY_RESPONSE },
    }) |case| {
        const reason, const phase, const expected = case;
        const failed: rr.Event.Failed = .{ .request = request, .reason = reason, .phase = phase };
        try std.testing.expectEqual(expected, ErrorReason.fromFailure(&failed));
    }

    for ([_]struct { u8, []const u8, ErrorReason }{
        .{ 1, "Peer has been RATE LIMITED", .RESPONSE_ERROR_RATE_LIMITED },
        .{ 2, "REQUEST_ERROR_RATE_LIMITED", .RESPONSE_ERROR_RATE_LIMITED },
        .{ 139, "Wait 2.816488536s", .RESPONSE_ERROR_RATE_LIMITED },
        .{ 1, "REQUEST_ERROR_RATE_LIMITED", .REQUEST_ERROR_INVALID_REQUEST },
        .{ 2, "cannot wait longer", .REQUEST_ERROR_SERVER_ERROR },
        .{ 139, "", .REQUEST_ERROR_UNKNOWN_ERROR_STATUS },
        .{ 255, "", .REQUEST_ERROR_UNKNOWN_ERROR_STATUS },
    }) |case| {
        const code, const message, const expected = case;
        const reason: rr.Failure = .{ .peer_error = .{ .code = code, .message_len = @intCast(message.len) } };
        var failed: rr.Event.Failed = .{ .request = request, .reason = reason, .phase = .response };
        @memcpy(failed.message[0..message.len], message);
        try std.testing.expectEqual(expected, ErrorReason.fromFailure(&failed));
    }
}
