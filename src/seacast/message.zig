const collections = @import("collections.zig");
const InlineVec = collections.InlineVec;
const max_entry_control = collections.max_entry_control;
const FiniteBitmap = @import("bitmap.zig").FiniteBitmap;
const types = @import("types.zig");
const Ask = types.Ask;
const Bytes32 = types.Bytes32;
const ChunkId = types.ChunkId;
const Colour = types.Colour;
const Direction = types.Direction;
const Duty = types.Duty;
const FamilyId = types.FamilyId;
const ForkDigest = types.ForkDigest;
const GroupId = types.GroupId;
const InterestKind = types.InterestKind;
const TypeId = types.TypeId;

/// Per link and object type, sent by both ends (seacast.md 2).
pub const Join = struct {
    object_type: TypeId = 0,
    /// A link carries the type only where both ends name the same fork
    /// (seacast-bindings.md 1.3).
    fork_digest: ForkDigest = @splat(0),
    interest: InterestKind = .all,
    custody_count: u64 = 0,
    duty: Duty = .forward,
    colours: u16 = 0,
};

pub const Graft = struct {
    object_type: TypeId = 0,
    family: FamilyId = 0,
    colour: Colour = 0,
    direction: Direction = .out,
    /// The yes to the receiver's GRAFT (seacast.md 4.1).
    answer: bool = false,
};

pub const Prune = struct {
    object_type: TypeId = 0,
    family: FamilyId = 0,
    colour: Colour = 0,
    direction: Direction = .out,
};

/// A holding (`offer == false`) or an offer (seacast.md 2). Its bits are
/// finite, as are a `Want`'s: a message is what the wire can carry.
pub const Have = struct {
    group: GroupId = .{},
    bits: FiniteBitmap = .{},
    offer: bool = false,
    claim_all: bool = false,
    complete: bool = false,

    pub fn initHolding(group: GroupId, bits: FiniteBitmap, claim_all: bool, complete: bool) Have {
        return .{ .group = group, .bits = bits, .claim_all = claim_all, .complete = complete };
    }

    pub fn initOffer(group: GroupId, bits: FiniteBitmap) Have {
        return .{ .group = group, .bits = bits, .offer = true };
    }
};

pub const Want = struct {
    group: GroupId = .{},
    bits: FiniteBitmap = .{},
    /// Also when the chunks arrive, not only if held now (seacast.md 4.10).
    standing: bool = false,
    /// Forwarding steps the request may still take (seacast.md 4.10).
    hops: u8 = 0,
    /// The probe of a claim: answered whatever the sender holds (seacast.md 4.6).
    probe: bool = false,
    /// Ours only, not sent: an offer-driven pull ask, whose `PROMISE` starts
    /// when it is written (seacast-lite.md 7.2).
    track_promise: bool = false,
    /// Ours only, not sent: a sampler's ask, which its peer answers for
    /// once it is written (seacast.md 4.10).
    sample: bool = false,

    /// `ask.index` must be below `max_bitmap_bits`.
    pub fn initPullAsk(ask: Ask) Want {
        return .{ .group = ask.group, .bits = .singleton(ask.index), .track_promise = true };
    }

    pub fn initDirect(group: GroupId, bits: FiniteBitmap) Want {
        return .{ .group = group, .bits = bits };
    }

    pub fn initStanding(group: GroupId, bits: FiniteBitmap) Want {
        return .{ .group = group, .bits = bits, .standing = true };
    }

    pub fn initProbe(group: GroupId, bits: FiniteBitmap) Want {
        return .{ .group = group, .bits = bits, .probe = true };
    }
};

/// A chunk as the node holds it. The node reads its group, index and id; the
/// frame is the type's codec's.
pub fn ChunkMsg(comptime Buffer: type) type {
    return struct {
        group: GroupId,
        index: u32,
        frame: Buffer,
        cached_id: ChunkId,
        /// What the type's codec keeps of the chunk from its level 1 for its
        /// level 2. The node does not read it.
        memo: Bytes32 = @splat(0),
        /// The length `frame` is written at, as the host prepares it for
        /// the wire, when the host knows it, else zero: the frame's own
        /// length is then what a write of it is charged. A binding that
        /// compresses what it sends says its own compressed length, not
        /// the one the frame came in (`Node.setWireLen`).
        wire_len: u32 = 0,
    };
}

pub fn Evidence(comptime Buffer: type) type {
    return struct {
        group: GroupId,
        body: Buffer,
    };
}

/// What a link carries in one frame: control messages and at most one chunk.
pub fn Rpc(comptime Buffer: type) type {
    return struct {
        joins: InlineVec(Join, max_entry_control) = .{},
        chunk: ?ChunkMsg(Buffer) = null,
        haves: InlineVec(Have, max_entry_control) = .{},
        wants: InlineVec(Want, max_entry_control) = .{},
        grafts: InlineVec(Graft, max_entry_control) = .{},
        prunes: InlineVec(Prune, max_entry_control) = .{},
        evidence: ?Evidence(Buffer) = null,

        const Self = @This();

        pub fn isEmpty(self: *const Self) bool {
            return self.joins.isEmpty() and
                self.chunk == null and
                self.haves.isEmpty() and
                self.wants.isEmpty() and
                self.grafts.isEmpty() and
                self.prunes.isEmpty() and
                self.evidence == null;
        }
    };
}

pub const Control = union(enum) {
    join: Join,
    have: Have,
    want: Want,
    graft: Graft,
    prune: Prune,
};

/// What waits in a peer's queue (seacast-lite.md 7): a chunk, named by the
/// key it is stored under, or one control message. The entry that leaves is
/// built from it when it is sent, so a queue holds no chunk.
/// What an answer was counted for when it was taken up, which goes with
/// it into the queue: given back if the answer is not written (seacast.md
/// 4.5, rule R11). `chunk`: against what the asker's node is served of the
/// chunk. `group`: against its `SERVE_LIMIT` of the group. `probe`: it
/// took the one exemption of the asker's probe. `beat`: against what the
/// node is served in a heartbeat, given back only where no queue took the
/// answer.
pub const ServeCredit = packed struct(u8) {
    chunk: bool = false,
    group: bool = false,
    probe: bool = false,
    beat: bool = false,
    _: u4 = 0,

    pub fn any(self: ServeCredit) bool {
        return self.chunk or self.group or self.probe or self.beat;
    }
};

pub const Queued = union(enum) {
    chunk: struct { group: GroupId, index: u32, solicited: bool, credit: ServeCredit = .{} },
    control: Control,

    pub fn fromChunk(chunk: anytype, solicited: bool) Queued {
        return .{ .chunk = .{ .group = chunk.group, .index = chunk.index, .solicited = solicited } };
    }

    pub fn fromHave(have: Have) Queued {
        return .{ .control = .{ .have = have } };
    }

    pub fn fromWant(want: Want) Queued {
        return .{ .control = .{ .want = want } };
    }

    pub fn fromJoin(join: Join) Queued {
        return .{ .control = .{ .join = join } };
    }

    pub fn fromGraft(graft: Graft) Queued {
        return .{ .control = .{ .graft = graft } };
    }

    pub fn fromPrune(prune: Prune) Queued {
        return .{ .control = .{ .prune = prune } };
    }

    pub fn isChunk(self: *const Queued) bool {
        return self.* == .chunk;
    }
};

/// An entry of a peer's send queue as it leaves (seacast-lite.md 7.2).
pub fn QueueEntry(comptime Buffer: type) type {
    return struct {
        chunk: ?ChunkMsg(Buffer) = null,
        solicited: bool = false,
        /// The chunk is unsolicited and the first of its group written to
        /// the peer (seacast.md 2).
        first_of_group: bool = false,
        joins: InlineVec(Join, max_entry_control) = .{},
        haves: InlineVec(Have, max_entry_control) = .{},
        wants: InlineVec(Want, max_entry_control) = .{},
        grafts: InlineVec(Graft, max_entry_control) = .{},
        prunes: InlineVec(Prune, max_entry_control) = .{},
        evidence: ?Evidence(Buffer) = null,

        const Self = @This();

        pub fn fromChunk(chunk: ChunkMsg(Buffer), solicited: bool) Self {
            return .{ .chunk = chunk, .solicited = solicited };
        }

        /// Empties the entry where it is: nothing of its size is copied.
        pub fn clear(self: *Self) void {
            self.chunk = null;
            self.solicited = false;
            self.first_of_group = false;
            self.joins.len = 0;
            self.haves.len = 0;
            self.wants.len = 0;
            self.grafts.len = 0;
            self.prunes.len = 0;
            self.evidence = null;
        }

        pub fn fromHave(have: Have) Self {
            return .{ .haves = .singleton(have) };
        }

        pub fn fromWant(want: Want) Self {
            return .{ .wants = .singleton(want) };
        }

        pub fn fromJoin(join: Join) Self {
            return .{ .joins = .singleton(join) };
        }

        pub fn fromGraft(graft: Graft) Self {
            return .{ .grafts = .singleton(graft) };
        }

        pub fn fromPrune(prune: Prune) Self {
            return .{ .prunes = .singleton(prune) };
        }

        /// `error.Full` if the entry has no room for a control of this kind.
        pub fn pushControl(self: *Self, control: Control) collections.Error!void {
            switch (control) {
                .join => |join| try self.joins.push(join),
                .have => |have| try self.haves.push(have),
                .want => |want| try self.wants.push(want),
                .graft => |graft| try self.grafts.push(graft),
                .prune => |prune| try self.prunes.push(prune),
            }
        }

        pub fn isEmpty(self: *const Self) bool {
            return self.chunk == null and
                self.joins.isEmpty() and
                self.haves.isEmpty() and
                self.wants.isEmpty() and
                self.grafts.isEmpty() and
                self.prunes.isEmpty() and
                self.evidence == null;
        }

        pub fn intoRpc(self: *const Self) Rpc(Buffer) {
            return .{
                .joins = self.joins,
                .chunk = self.chunk,
                .haves = self.haves,
                .wants = self.wants,
                .grafts = self.grafts,
                .prunes = self.prunes,
                .evidence = self.evidence,
            };
        }
    };
}

test {
    _ = @import("message_test.zig");
}
