//! Lodestar's native state transition as a process for random_stf/lodestar.py.
//!
//! Request:  one line "<command> <args> <n>", then n bytes of payload.
//! Reply:    one line "ok <n>" or "error <n>", then n bytes: the answer or the name and details of the error that
//!           makes the block or the slots invalid. The process exits with all other errors.
//!
//!   forks                          names of the tested forks
//!   config                         "KEY VALUE" lines with integers, for the states that are loaded after it
//!   load <fork>                    the SSZ state becomes the current state, with new caches
//!   slots <slot>                   empty slots on a clone of the current state, answers the state root
//!   block <fork> verify|skip       signed block on a clone of the current state, answers the state root
//!   keep                           the result of the last slots or block becomes the current state
//!   state                          SSZ of the last result, or of the current state after load and keep
//!   unrealized                     "<justified epoch> <root> <finalized epoch> <root>" of the current state
const std = @import("std");
const AnyBeaconState = @import("fork_types").AnyBeaconState;
const AnySignedBeaconBlock = @import("fork_types").AnySignedBeaconBlock;
const BeaconConfig = @import("config").BeaconConfig;
const ChainConfig = @import("config").ChainConfig;
const ForkSeq = @import("config").ForkSeq;
const Node = @import("persistent_merkle_tree").Node;
const st = @import("state_transition");
const CachedBeaconState = st.CachedBeaconState;
const supported_forks = @import("write_spec_tests.zig").supported_forks;

const allocator = std.heap.c_allocator;
const minimal_config = @import("config").minimal.chain_config;
const Command = enum { forks, config, load, slots, block, keep, state, unrealized };

/// A state with the config and pubkey cache that it needs, all created from its bytes.
const Loaded = struct {
    config: BeaconConfig,
    pubkeys: st.PubkeyCache,
    cached: *CachedBeaconState,

    fn create(io: std.Io, pool: *Node.Pool, chain: ChainConfig, fork: ForkSeq, bytes: []const u8) !*Loaded {
        const self = try allocator.create(Loaded);
        errdefer allocator.destroy(self);
        self.pubkeys = .init(allocator, io);
        errdefer self.pubkeys.deinit();
        const state = try allocator.create(AnyBeaconState);
        errdefer allocator.destroy(state);
        state.* = try .deserialize(allocator, pool, fork, bytes);
        errdefer state.deinit();
        self.config = .init(chain, (try state.genesisValidatorsRoot()).*);
        self.cached = try .createCachedBeaconState(allocator, io, state, .{
            .config = &self.config,
            .pubkey_cache = &self.pubkeys,
        }, .{ .skip_sync_committee_cache = false, .skip_sync_pubkeys = false });
        return self;
    }

    fn destroy(self: *Loaded) void {
        free(self.cached);
        self.pubkeys.deinit();
        allocator.destroy(self);
    }
};

fn free(cached: *CachedBeaconState) void {
    cached.deinit();
    allocator.destroy(cached);
}

fn parseConfig(text: []const u8) !ChainConfig {
    var chain = minimal_config;
    var lines = std.mem.tokenizeScalar(u8, text, '\n');
    while (lines.next()) |line| {
        const name, const value = std.mem.cutScalar(u8, line, ' ') orelse return error.BadConfigLine;
        // Names of a later fork are not an error, because random_stf sets them without a look at the known ones
        inline for (@typeInfo(ChainConfig).@"struct".field_names) |field| {
            const Field = @FieldType(ChainConfig, field);
            if (@typeInfo(Field) == .int and std.mem.eql(u8, name, field)) {
                @field(chain, field) = try std.fmt.parseInt(Field, value, 10);
            }
        }
    }
    return chain;
}

const Server = struct {
    io: std.Io,
    pool: Node.Pool, // one for all states, as in the client
    chain: ChainConfig = minimal_config,
    current: ?*Loaded = null,
    result: ?*CachedBeaconState = null,
    diagnostics: st.Diagnostics = .{},

    fn handle(self: *Server, line: []const u8, payload: []const u8, answer: *std.Io.Writer) !void {
        var args = std.mem.tokenizeScalar(u8, line, ' ');
        const command = std.meta.stringToEnum(Command, args.next() orelse "") orelse return error.UnknownCommand;
        switch (command) {
            .forks => for (supported_forks) |fork| {
                if (fork.gte(.gloas)) try answer.print("{t} ", .{fork});
            },
            .config => self.chain = try parseConfig(payload),
            .load => {
                const fork = try parseFork(args.next());
                const loaded: *Loaded = try .create(self.io, &self.pool, self.chain, fork, payload);
                self.dropResult();
                if (self.current) |current| current.destroy();
                self.current = loaded;
                try answer.writeAll(try loaded.cached.state.hashTreeRoot());
            },
            .slots => {
                const current = self.current orelse return error.NoState;
                const slot = try std.fmt.parseInt(u64, args.next() orelse "", 10);
                self.dropResult();
                const post = try current.cached.clone(allocator, .{ .transfer_cache = true });
                errdefer free(post);
                try st.processSlots(allocator, self.io, post, slot, null, &self.diagnostics);
                try self.answerRoot(post, answer);
            },
            .block => {
                const current = self.current orelse return error.NoState;
                const block: AnySignedBeaconBlock = try .deserialize(allocator, .full, try parseFork(args.next()), payload);
                defer block.deinit(allocator);
                const signatures = std.meta.stringToEnum(enum { verify, skip }, args.next() orelse "");
                const verify = (signatures orelse return error.BadRequest) == .verify;
                self.dropResult();
                const post = try st.stateTransition(allocator, self.io, current.cached, block, .{
                    .diagnostics = &self.diagnostics,
                    .verify_state_root = false,
                    .verify_proposer = verify,
                    .verify_signatures = verify,
                }, null);
                errdefer free(post);
                try self.answerRoot(post, answer);
            },
            .keep => {
                const current = self.current orelse return error.NoState;
                const post = self.result orelse return error.NoResult;
                free(current.cached);
                current.cached = post;
                self.result = null;
            },
            .state => {
                const current = self.current orelse return error.NoState;
                const bytes = try (self.result orelse current.cached).state.serialize(allocator);
                defer allocator.free(bytes);
                try answer.writeAll(bytes);
            },
            .unrealized => {
                const current = self.current orelse return error.NoState;
                const got = try st.computeUnrealizedCheckpoints(allocator, self.io, current.cached);
                const justified = got.justified_checkpoint;
                const finalized = got.finalized_checkpoint;
                try answer.print("{d} {x} {d} {x}", .{
                    justified.epoch, &justified.root, finalized.epoch, &finalized.root,
                });
            },
        }
    }

    fn answerRoot(self: *Server, post: *CachedBeaconState, answer: *std.Io.Writer) !void {
        try answer.writeAll(try post.state.hashTreeRootParallel(self.io)); // as in the client
        self.result = post;
    }

    fn dropResult(self: *Server) void {
        if (self.result) |result| free(result);
        self.result = null;
    }
};

fn parseFork(name: ?[]const u8) !ForkSeq {
    return std.meta.stringToEnum(ForkSeq, name orelse "") orelse error.UnknownFork;
}

pub fn main(init: std.process.Init) !void {
    if (@import("preset").active_preset != .minimal) return error.BuildWithPresetMinimal;
    var server: Server = .{
        .io = init.io,
        .pool = try .init(.{
            .page_allocator = std.heap.page_allocator,
            .allocator = allocator,
            .pool_size = 1_000_000,
        }),
    };
    var in_buffer: [4096]u8 = undefined;
    var out_buffer: [4096]u8 = undefined;
    var reader = std.Io.File.stdin().reader(init.io, &in_buffer);
    var writer = std.Io.File.stdout().writer(init.io, &out_buffer);
    var answer: std.Io.Writer.Allocating = .init(allocator);
    defer answer.deinit();
    while (try reader.interface.takeDelimiter('\n')) |head| {
        const command, const size = std.mem.cutScalarLast(u8, head, ' ') orelse return error.BadRequest;
        const line = try allocator.dupe(u8, command);
        defer allocator.free(line);
        const payload = try allocator.alloc(u8, try std.fmt.parseInt(usize, size, 10));
        defer allocator.free(payload);
        try reader.interface.readSliceAll(payload);

        answer.clearRetainingCapacity();
        server.diagnostics = .{};
        var status: []const u8 = "ok";
        server.handle(line, payload, &answer.writer) catch |err| {
            switch (err) {
                error.OutOfMemory, error.PoolExhausted => return err,
                error.UnknownCommand, error.UnknownFork, error.BadRequest, error.NoState, error.NoResult => return err,
                else => status = "error",
            }
            answer.clearRetainingCapacity();
            try answer.writer.print("{t} ", .{err});
            try server.diagnostics.write(err, &answer.writer);
        };
        try writer.interface.print("{s} {d}\n", .{ status, answer.written().len });
        try writer.interface.writeAll(answer.written());
        try writer.interface.flush();
    }
}
