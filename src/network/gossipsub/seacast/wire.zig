//! SEACAST's bytes on gossipsub's wire (seacast-bindings.md 4): a chunk is the
//! data of an ordinary message on the segment topic, its frame compressed with
//! snappy; offers, asks and holdings are the IDs of an IHAVE, an IWANT and an
//! IDONTWANT, each kind in an RPC of its own, as pq-silver writes them.
//!
//! Every frame written is `varint(len) RPC`, and is whole in the bytes it was
//! given or not written at all.

const std = @import("std");
const seacast = @import("seacast");
const snappy = @import("snappy");
const pb = @import("../../wire/protobuf.zig");
const constants = @import("../constants.zig");
const storage = @import("../message_store.zig");
const topic_mod = @import("../topic.zig");
const control = @import("control.zig");
const frame_pool = @import("frame_pool.zig");

const assert = std.debug.assert;
const Buffer = frame_pool.Buffer;
const FramePool = frame_pool.FramePool;
const payload = seacast.eth.payload;

/// The longest data of a segment message taken: the snappy of the longest frame.
pub const chunk_data_max: usize = 32 + payload.max_frame_bytes + payload.max_frame_bytes / 6;

const head_max: usize = 32;
const tail_max: usize = 2 + topic_mod.topic_max_len;

/// The longest frame `writeChunk` writes.
pub const chunk_rpc_max: usize = head_max + chunk_data_max + tail_max;

pub const field_ihave: u32 = 1;
pub const field_iwant: u32 = 2;
pub const field_idontwant: u32 = 5;

/// The IDs one control RPC is written with: what a reader of ours takes in one list.
pub const ids_per_rpc: usize = constants.max_iwant_ids_per_rpc;

comptime {
    assert(chunk_data_max <= constants.maxCompressedLen(constants.MAX_PAYLOAD_SIZE));
    assert(head_max >= 3 * 5 + 2);
}

pub const Decompressed = union(enum) {
    frame: Buffer,
    /// The data is longer than any frame's, or says a length no frame has.
    size,
    /// Not a snappy block of the length it says.
    malformed,
    /// No slot is free.
    exhausted,
};

/// Decompresses a segment message's data, a peer's, straight into a slot of
/// `pool`. The length it declares is held to a frame's before a slot is taken
/// or a byte is decompressed.
pub fn decompress(pool: *FramePool, data: []const u8) Decompressed {
    if (data.len == 0 or data.len > chunk_data_max) return .size;
    const declared = snappy.raw.uncompressedLength(data) catch return .malformed;
    if (declared < payload.chunk_fixed or declared > payload.max_frame_bytes) return .size;
    const buffer = pool.acquireFrame(declared) orelse return .exhausted;
    const written = snappy.raw.uncompress(data, pool.writable(&buffer)) catch {
        pool.release(buffer);
        return .malformed;
    };
    if (written != declared) {
        pool.release(buffer);
        return .malformed;
    }
    return .{ .frame = buffer };
}

/// Writes the message of `frame` on `topic` into `out`: `RPC { publish { data,
/// topic } }` with the frame compressed in place. Null: `out` is shorter than
/// the longest such frame may be.
pub fn writeChunk(out: []u8, topic: []const u8, frame: []const u8) ?[]const u8 {
    assert(frame.len > 0 and frame.len <= payload.max_frame_bytes);
    assert(topic.len > 0 and topic.len <= topic_mod.topic_max_len);
    const data_max = snappy.raw.maxCompressedLength(frame.len);
    assert(data_max <= chunk_data_max);
    if (out.len < head_max + data_max + tail_max) return null;
    const data_len = snappy.raw.compress(frame, out[head_max..][0..data_max]) catch return null;
    var head: [head_max]u8 = undefined;
    const lens = storage.encodePrefix(&head, out[head_max + data_len ..][0..tail_max], data_len, topic);
    const start = head_max - lens.prefix;
    @memcpy(out[start..head_max], head[0..lens.prefix]);
    return out[start .. head_max + data_len + lens.trailer];
}

/// One control RPC in the making: `RPC { control { <field>: [ { topic?, ids } ] } }`.
/// IDs are added while they fit; `finish` writes the lengths ahead of them.
pub const ControlFrame = struct {
    out: []u8,
    field: u32,
    topic: []const u8,
    /// The bytes of the entry: the topic's field and every ID's.
    entry_len: usize,
    ids: usize = 0,

    /// What precedes an entry at most: the frame's length, the control's and
    /// the entry's, each with its tag.
    const lead: usize = 3 * 5 + 2;

    /// Null: `out` has no room for a frame with one ID of the longest length.
    pub fn begin(out: []u8, field: u32, topic: ?[]const u8) ?ControlFrame {
        assert(field == field_ihave or field == field_iwant or field == field_idontwant);
        assert((topic != null) == (field == field_ihave));
        const name = topic orelse "";
        const topic_len = if (topic != null) pb.bytesFieldSize(1, name.len) else 0;
        if (out.len < lead + topic_len + pb.bytesFieldSize(2, control.string_max)) return null;
        var writer = pb.Writer.init(out[lead..]);
        if (topic != null) writer.bytesField(1, name);
        return .{ .out = out, .field = field, .topic = name, .entry_len = writer.len };
    }

    /// Whether the ID was taken: false once the frame holds its IDs or its bytes.
    pub fn add(self: *ControlFrame, id: []const u8) bool {
        assert(id.len > 0 and id.len <= control.string_max);
        const id_field: u32 = if (self.field == field_ihave) 2 else 1;
        const size = pb.bytesFieldSize(id_field, id.len);
        if (self.ids == ids_per_rpc or size > self.out.len - lead - self.entry_len) return false;
        var writer = pb.Writer.init(self.out[lead + self.entry_len ..]);
        writer.bytesField(id_field, id);
        assert(writer.len == size);
        self.entry_len += size;
        self.ids += 1;
        return true;
    }

    /// The frame, from the start of `out`. Null: no ID was added.
    pub fn finish(self: *const ControlFrame) ?[]const u8 {
        if (self.ids == 0) return null;
        const control_len = pb.bytesFieldSize(self.field, self.entry_len);
        const rpc_len = pb.bytesFieldSize(3, control_len);
        var head: [lead]u8 = undefined;
        var writer = pb.Writer.init(&head);
        writer.varint(rpc_len);
        writer.tag(3, pb.wire_len);
        writer.varint(control_len);
        writer.tag(self.field, pb.wire_len);
        writer.varint(self.entry_len);
        assert(writer.len + self.entry_len == pb.varintLen(rpc_len) + rpc_len);
        @memcpy(self.out[0..writer.len], writer.written());
        std.mem.copyForwards(u8, self.out[writer.len..][0..self.entry_len], self.out[lead..][0..self.entry_len]);
        return self.out[0 .. writer.len + self.entry_len];
    }
};

test {
    _ = @import("wire_test.zig");
}
