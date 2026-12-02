//! What a publisher's chunks name of the execution payload envelope they carry
//! (seacast-lite.md 1): the slot and the beacon block root, read from the
//! serialized `SignedExecutionPayloadEnvelope` by its fixed offsets, with
//! nothing deserialized. The slot is the payload's `slot_number`, which the
//! state transition holds to the block's slot, as pq-silver takes it.

const std = @import("std");
const ct = @import("consensus_types");
const seacast = @import("seacast");

const payload = seacast.eth.payload;
const Signed = ct.gloas.SignedExecutionPayloadEnvelope;
const Envelope = ct.gloas.ExecutionPayloadEnvelope;
const Payload = ct.gloas.ExecutionPayload;

fn offsetOf(comptime T: type, comptime name: []const u8) usize {
    inline for (T.fields, 0..) |field, index| {
        if (comptime std.mem.eql(u8, field.name, name)) return T.field_offsets[index];
    }
    @compileError("no field " ++ name);
}

const message_at = offsetOf(Signed, "message");
const payload_at = offsetOf(Envelope, "payload");
const requests_at = offsetOf(Envelope, "execution_requests");
const root_at = offsetOf(Envelope, "beacon_block_root");
const slot_at = offsetOf(Payload, "slot_number");

comptime {
    std.debug.assert(message_at == 0 and payload_at == 0 and requests_at == 4);
    std.debug.assert(root_at + 32 <= Envelope.fixed_end and slot_at + 8 <= Payload.fixed_end);
}

fn offset(bytes: []const u8, at: usize) usize {
    return std.mem.readInt(u32, bytes[at..][0..4], .little);
}

/// The context of the chunks of `ssz`, a serialized signed envelope. Null: it is too
/// short to be one, or its first offsets are not where its fixed parts end.
pub fn context(ssz: []const u8) ?payload.Context {
    if (ssz.len < Signed.fixed_end or offset(ssz, message_at) != Signed.fixed_end) return null;
    const message = ssz[Signed.fixed_end..];
    if (message.len < Envelope.fixed_end or offset(message, payload_at) != Envelope.fixed_end) return null;
    const payload_end = offset(message, requests_at);
    if (payload_end < Envelope.fixed_end or payload_end > message.len) return null;
    const body = message[Envelope.fixed_end..payload_end];
    if (body.len < Payload.fixed_end) return null;
    return .{
        .slot = std.mem.readInt(u64, body[slot_at..][0..8], .little),
        .beacon_block_root = message[root_at..][0..32].*,
    };
}

test {
    _ = @import("envelope_test.zig");
}
