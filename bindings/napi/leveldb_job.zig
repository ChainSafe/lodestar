const std = @import("std");
const napi = @import("zapi:zapi").napi;
const leveldb = @import("leveldb");
const handles = @import("leveldb_handle.zig");
const Handle = handles.Handle;
const CursorSlot = handles.CursorSlot;
const values = @import("leveldb_values.zig");
const allocator = std.heap.c_allocator;
const read_total_bytes_max = leveldb.max_owned_value_bytes;
const cursor_watermark_bytes = 16 * 1024;

pub const Job = struct {
    owner: *Handle,
    operation: Operation,
    work: napi.AsyncWork(Job),
    callback: napi.Ref,
    input: []u8,
    reservation: usize,
    failure: ?anyerror = null,
    diagnostics: leveldb.Diagnostics = .{},

    pub const Bounds = struct { start: []const u8, end: []const u8 };
    pub const Operation = union(enum) {
        open: struct { options: leveldb.Options, multithreading: bool },
        destroy,
        get_many: ReadMany,
        write: struct { operations: []leveldb.Operation = &.{}, sync: bool },
        cursor: struct { range: leveldb.RangeOptions = .{}, slot: *CursorSlot, snapshot: leveldb.Snapshot },
        read_cursor: ReadCursor,
        close_cursor: *CursorSlot,
        clear,
        approximate_size: struct { bounds: Bounds, bytes: u64 = 0 },
        compact_range: Bounds,
        property: ?[]u8,
    };
    pub const Kind = std.meta.Tag(Operation);

    const ReadMany = struct {
        keys: [][]const u8 = &.{},
        results: []?[]const u8 = &.{},
        fill_cache: bool,
    };
    const ReadCursor = struct {
        slot: *CursorSlot,
        entries: []leveldb.Entry = &.{},
        page: leveldb.Page = .{ .count = 0, .bytes = 0, .done = false },
    };

    pub fn create(owner: *Handle, operation: *const Operation, input_bytes: usize, count: usize, callback_value: napi.Value) !*Job {
        std.debug.assert(count <= leveldb.max_bulk_entries);
        const metadata_bytes = count * switch (operation.*) {
            .get_many => @as(usize, @sizeOf([]const u8) + @sizeOf(?[]const u8)),
            .write => @sizeOf(leveldb.Operation),
            .read_cursor => @sizeOf(leveldb.Entry),
            else => blk: {
                std.debug.assert(count == 0);
                break :blk 0;
            },
        };
        const reservation = input_bytes + metadata_bytes;
        try owner.reserve(reservation, operation.* == .close_cursor);
        errdefer owner.release(reservation, operation.* == .close_cursor);

        const self = try allocator.create(Job);
        errdefer allocator.destroy(self);
        self.* = .{
            .owner = owner,
            .operation = operation.*,
            .work = undefined,
            .callback = undefined,
            .input = try allocator.alloc(u8, input_bytes),
            .reservation = reservation,
        };
        errdefer allocator.free(self.input);
        errdefer self.deinitOperation();
        try self.allocateMetadata(count);

        self.callback = try values.callback(callback_value);
        errdefer self.callback.delete() catch {};
        const name = try owner.env.createStringUtf8("LevelDb");
        self.work = try napi.AsyncWork(Job).create(owner.env, null, name, execute, complete, self);
        return self;
    }

    fn allocateMetadata(self: *Job, count: usize) !void {
        switch (self.operation) {
            .get_many => |*read| {
                read.keys = try allocator.alloc([]const u8, count);
                read.results = try allocator.alloc(?[]const u8, count);
                @memset(read.results, null);
            },
            .write => |*write| write.operations = try allocator.alloc(leveldb.Operation, count),
            .read_cursor => |*read| read.entries = try allocator.alloc(leveldb.Entry, count),
            else => {},
        }
    }

    fn deinitOperation(self: *Job) void {
        switch (self.operation) {
            .get_many => |read| {
                for (read.results) |result| if (result) |bytes| allocator.free(bytes);
                allocator.free(read.results);
                allocator.free(read.keys);
            },
            .write => |write| allocator.free(write.operations),
            .property => |result| if (result) |bytes| allocator.free(bytes),
            .read_cursor => |read| {
                for (read.entries[0..read.page.count]) |entry| {
                    allocator.free(entry.key);
                    allocator.free(entry.value);
                }
                allocator.free(read.entries);
            },
            else => {},
        }
    }

    pub fn destroy(self: *Job) void {
        self.work.delete() catch {};
        self.callback.delete() catch {};
        self.owner.release(self.reservation, self.operation == .close_cursor);
        if (self.operation == .cursor) self.owner.database.?.database.releaseSnapshot(&self.operation.cursor.snapshot);
        self.deinitOperation();
        self.diagnostics.deinit();
        allocator.free(self.input);
        allocator.destroy(self);
    }

    fn execute(_: napi.Env, self: *Job) void {
        self.run() catch |err| {
            self.failure = err;
        };
    }

    fn run(self: *Job) !void {
        const owner = self.owner;
        switch (self.operation) {
            .open => |open| {
                std.debug.assert(owner.database == null);
                owner.database = try leveldb.shared.Database.open(self.input[0 .. self.input.len - 1 :0], open.options, open.multithreading, &self.diagnostics);
                return;
            },
            .destroy => return leveldb.shared.destroy(self.input[0 .. self.input.len - 1 :0], &self.diagnostics),
            else => {},
        }
        const database = if (owner.database) |db| &db.database else return error.DatabaseClosed;
        switch (self.operation) {
            .open, .destroy => unreachable,
            .clear => try database.clear(&self.diagnostics),
            .approximate_size => |*estimate| estimate.bytes = try database.approximateSize(estimate.bounds.start, estimate.bounds.end),
            .compact_range => |bounds| try database.compactRange(bounds.start, bounds.end),
            .property => |*result| result.* = try database.propertyValue(self.input[0 .. self.input.len - 1 :0]),
            .get_many => |read| try database.getManyOwned(read.keys, read.results, leveldb.max_owned_value_bytes, read_total_bytes_max, read.fill_cache, &self.diagnostics),
            .write => |write| try database.writeWithLimits(write.operations, write.sync, .{
                .max_value_bytes = leveldb.max_owned_value_bytes,
                .max_total_bytes = leveldb.max_owned_batch_bytes,
                .max_entries = leveldb.max_bulk_entries,
            }, &self.diagnostics),
            .cursor => |cursor| cursor.slot.cursor = try database.cursor(cursor.range, &self.diagnostics),
            .read_cursor => |*read| {
                const slot = read.slot;
                read.page = slot.cursor.?.readOwned(read.entries, leveldb.max_owned_value_bytes, read_total_bytes_max, cursor_watermark_bytes, &self.diagnostics) catch |err| {
                    slot.cursor.?.close();
                    slot.cursor = null;
                    return err;
                };
            },
            .close_cursor => |slot| {
                slot.cursor.?.close();
                slot.cursor = null;
            },
        }
    }

    fn complete(env: napi.Env, status: napi.status.Status, self: *Job) void {
        const owner = self.owner;
        if (status != .ok and self.failure == null) self.failure = error.Cancelled;
        switch (self.operation) {
            .open => owner.opened = self.failure == null,
            .cursor => |cursor| cursor.slot.* = if (cursor.slot.cursor == null) .{} else .{ .id = cursor.slot.id, .state = .idle, .cursor = cursor.slot.cursor },
            .read_cursor => |read| settleCursor(read.slot),
            .close_cursor => |slot| settleCursor(slot),
            else => {},
        }
        if (owner.env_alive) self.settle(env) catch {};
        self.destroy();
        owner.closeWhenIdle();
    }

    fn settleCursor(slot: *CursorSlot) void {
        if (slot.cursor == null) slot.* = .{} else slot.state = .idle;
    }

    fn settle(self: *Job, env: napi.Env) !void {
        var reason: ?napi.Value = null;
        var result = try env.getUndefined();
        if (self.failure) |err| {
            reason = try values.errorValue(env, err, self.diagnostics.message);
        } else if (self.buildResult(env)) |value| {
            result = value;
        } else |err| {
            reason = if (try env.isExceptionPending()) try env.getAndClearLastException() else try values.errorValue(env, err, null);
        }
        try values.notify(env, self.callback, reason, result);
    }

    fn buildResult(self: *const Job, env: napi.Env) !napi.Value {
        return switch (self.operation) {
            .open, .destroy, .write, .close_cursor, .clear, .compact_range => env.getUndefined(),
            .approximate_size => |estimate| env.createDouble(@floatFromInt(estimate.bytes)),
            .property => |result| if (result) |text| env.createStringUtf8(text) else env.getNull(),
            .cursor => |cursor| env.createUint32(cursor.slot.id),
            .get_many => |read| blk: {
                const result = try env.createArrayWithLength(read.results.len);
                for (read.results, 0..) |item, index| {
                    const value = if (item) |data| try copyBytes(env, data) else try env.getNull();
                    try result.setElement(@intCast(index), value);
                }
                break :blk result;
            },
            .read_cursor => |*read| pageResult(env, read),
        };
    }

    fn pageResult(env: napi.Env, read: *const ReadCursor) !napi.Value {
        const result = try env.createObject();
        const entries = try env.createArrayWithLength(read.page.count);
        for (read.entries[0..read.page.count], 0..) |entry, index| {
            const item = try env.createObject();
            try item.setNamedProperty("key", try copyBytes(env, entry.key));
            try item.setNamedProperty("value", try copyBytes(env, entry.value));
            try entries.setElement(@intCast(index), item);
        }
        try result.setNamedProperty("entries", entries);
        try result.setNamedProperty("done", try env.getBoolean(read.page.done));
        return result;
    }
};

fn copyBytes(env: napi.Env, bytes: []const u8) !napi.Value {
    const buffer = try env.createArrayBufferCopy(bytes, null);
    return env.createTypedarray(.uint8, bytes.len, buffer, 0);
}
