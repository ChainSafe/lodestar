//! Chunks, groups and their lifetimes (seacast.md 4.2, 4.6;
//! seacast-lite.md 4.2, 8.1).

const std = @import("std");
const assert = std.debug.assert;

const Bitmap = @import("bitmap.zig").Bitmap;
const Error = @import("collections.zig").Error;
const Group = @import("state.zig").Group;
const types = @import("types.zig");
const Ask = types.Ask;
const ChunkId = types.ChunkId;
const GenerationPeerId = types.GenerationPeerId;
const GroupId = types.GroupId;
const GroupToken = types.GroupToken;
const PeerId = types.PeerId;
const Shape = types.Shape;
const Timestamp = types.Timestamp;
const ValidationResult = types.ValidationResult;

/// The node's part of chunks and groups. `Self` is a `Node`.
pub fn Methods(comptime Self: type) type {
    return struct {
        const Buffer = Self.Buffer;
        const Catalog = Self.Catalog;
        const Chunk = Self.Chunk;

        /// Whether `peer` has a copy of `ask` waiting for the domain's word
        /// on its group (`tied_to_root(p, a)`).
        pub fn tiedToRoot(self: *const Self, peer: PeerId, ask: Ask) bool {
            const bits = self.tied_bits.get(.{ peer, ask.group }) orelse return false;
            return bits.has(ask.index);
        }

        /// Arms the one timer of `group`'s delayed decode duty at `at`
        /// (`arm(g, at)`), in place of one armed before. `error.Full`: the
        /// group has no record and can have none, or no timer is free; the
        /// duty then has its time and no timer.
        pub fn arm(self: *Self, group: GroupId, at: Timestamp, now: Timestamp) Error!void {
            const record = try self.groups.rec(group);
            return self.armRecord(group, record, at, now);
        }

        /// `arm` for the record of `group`.
        pub fn armRecord(self: *Self, group: GroupId, record: *Group, at: Timestamp, now: Timestamp) Error!void {
            if (record.reconsider_timer) |timer| _ = self.timers.cancel(timer);
            record.reconsider_timer = null;
            record.reconsider_at = at;
            var deadline = @max(at, now);
            if (record.deadline) |end| deadline = @min(deadline, @max(end, now));
            record.reconsider_timer = try self.timers.arm(deadline, .{ .reconsider = group });
        }

        /// A chunk from `peer`, of a type the node has joined (seacast.md
        /// 4.2 `on_chunk`). Returns whether the node kept the chunk's
        /// buffer.
        pub fn onChunk(self: *Self, peer: PeerId, chunk: Chunk, now: Timestamp, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, peer, chunk, now, catalog };
            return false;
        }

        /// The head of a chunk, before its body is read: `false` if the
        /// body is not wanted, with what a duplicate does already done.
        pub fn onChunkHead(
            self: *Self,
            peer: PeerId,
            group: *const GroupId,
            index: u32,
            id: ?*const ChunkId,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            // stage: unimplemented
            _ = .{ self, peer, group, index, id, now, catalog };
            return true;
        }

        /// The host's verdict on a chunk `popUnverified` gave, named by the
        /// connection and the group's record it was given for: taken once,
        /// and not for a connection that closed or a group that ended since
        /// (rule R5). Returns whether the node kept the chunk's buffer.
        pub fn onValidated(
            self: *Self,
            peer: GenerationPeerId,
            token: GroupToken,
            chunk: Chunk,
            result: ValidationResult,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            // stage: unimplemented
            _ = .{ self, peer, token, chunk, result, now, catalog };
            return false;
        }

        /// Stores a valid chunk at `(group, index)` and acts on it
        /// (`fill`): storage, receipt, known id and dedup together or not
        /// at all (rule R7). `error.Full`: nothing was kept, and the chunk
        /// may come again.
        pub fn fill(
            self: *Self,
            group: GroupId,
            index: u32,
            chunk: *const Chunk,
            sender: ?PeerId,
            now: Timestamp,
            catalog: Catalog,
        ) Error!void {
            // stage: unimplemented
            _ = .{ self, group, index, chunk, sender, now, catalog };
            return error.Full;
        }

        /// Keeps a chunk until the domain can tell of its group
        /// (seacast-lite.md 4.2 `defer`). Returns whether the node kept the
        /// chunk's buffer.
        pub fn deferChunk(self: *Self, peer: PeerId, chunk: Chunk, now: Timestamp, catalog: Catalog) bool {
            // stage: unimplemented
            _ = .{ self, peer, chunk, now, catalog };
            return false;
        }

        /// Ties `peer` to the chunk at `(group, index)` it sent, which
        /// waits for the domain's word (`tie`).
        pub fn tie(self: *Self, peer: PeerId, group: GroupId, index: u32) void {
            // stage: unimplemented
            _ = .{ self, peer, group, index };
        }

        /// The domain can now tell of `groups` (seacast-lite.md 4.2
        /// `on_block_installed`, seacast.md 4.2 `on_header_validated`).
        pub fn onGroupsAuthenticated(self: *Self, groups: []const GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, groups, now, catalog };
        }

        /// Drops `peer`'s tie on `bits` of `group` (`drop_tie`).
        pub fn dropTie(
            self: *Self,
            peer: PeerId,
            group: GroupId,
            bits: *const Bitmap,
            now: Timestamp,
            catalog: Catalog,
        ) void {
            // stage: unimplemented
            _ = .{ self, peer, group, bits, now, catalog };
        }

        /// Starts level 2 of `group` if it has what it takes
        /// (`check_completion`).
        pub fn checkCompletion(self: *Self, group: GroupId, now: Timestamp, catalog: Catalog) void {
            // stage: unimplemented
            _ = .{ self, group, now, catalog };
        }

        /// Whether this node holds what it wants of `group`
        /// (`interest_satisfied`).
        pub fn interestSatisfied(self: *const Self, group: *const GroupId) bool {
            // stage: unimplemented
            _ = .{ self, group };
            return false;
        }

        /// Collects the chunks held of `group` into `decode_in_scratch`, in
        /// index order, and gives its shape. Null if there is nothing to
        /// decode.
        pub fn decodeInputs(self: *Self, group: *const GroupId) ?Shape {
            // stage: unimplemented
            _ = .{ self, group };
            return null;
        }

        /// Queues level 2 of `group` for the host (`start(decode_group,
        /// g)`). `error.Full`: the job has no room, and the group stays as
        /// it was.
        pub fn startDecode(self: *Self, group: GroupId) Error!void {
            // stage: unimplemented
            _ = .{ self, group };
            return error.Full;
        }

        /// The result of the level 2 `popDecodeJob` gave under `token`:
        /// taken once, for a group still decoding under that record (rule
        /// R5). `decoded` is null if the group is inconsistent; `rebuilt`
        /// is the chunk at every index, lowest first. Returns whether the
        /// node kept the buffers of `decoded` and `rebuilt`.
        pub fn onDecoded(
            self: *Self,
            token: GroupToken,
            decoded: ?Buffer,
            rebuilt: []const Chunk,
            now: Timestamp,
            catalog: Catalog,
        ) bool {
            // stage: unimplemented
            _ = .{ self, token, decoded, rebuilt, now, catalog };
            return false;
        }

        /// `group` failed level 2 or 3: its chunks are not acted on
        /// (seacast.md 4.6 `drop_group`).
        pub fn dropGroup(self: *Self, group: GroupId, now: Timestamp) void {
            // stage: unimplemented
            _ = .{ self, group, now };
        }

        /// Ends `group` now, as the end of its lifetime would, for a domain
        /// whose window the group has left. `error.Full`: too many groups
        /// are being cleared, and this one stays (`Node.retireGroup`).
        pub fn endGroup(self: *Self, group: GroupId, now: Timestamp) Error!void {
            // stage: unimplemented
            _ = .{ self, group, now };
            return error.Full;
        }

        /// Ends the groups past their lifetime and gives up the tombstones
        /// past theirs (seacast-lite.md 8.1), within `budget`. Returns
        /// whether every group and tombstone was seen.
        pub fn expireGroups(self: *Self, now: Timestamp, budget: *u32) bool {
            // stage: unimplemented
            _ = .{ self, now, budget };
            return true;
        }
    };
}
