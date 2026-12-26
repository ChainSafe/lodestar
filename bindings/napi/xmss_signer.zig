const std = @import("std");
const Io = std.Io;
const zapi = @import("zapi:zapi");
const js = zapi.js;
const napi = zapi.napi;
const AddonIdentity = @import("zapi_addon_identity");
const xmss = @import("lean_xmss");
const signer = @import("lean_xmss_signer");
const allocator = js.allocator();

fn directory(path: js.String) ![:0]u8 {
    if (try path.len() >= Io.Dir.max_path_bytes) return error.InvalidDirectory;
    const bytes = try path.toOwnedSlice(allocator);
    errdefer allocator.free(bytes);
    if (!Io.Dir.path.isAbsolute(bytes) or std.mem.findScalar(u8, bytes, 0) != null) return error.InvalidDirectory;
    return bytes;
}

fn readKey(bytes: js.Uint8Array) !xmss.PublicKey {
    const key = bytes.toArray(@sizeOf(xmss.PublicKey)) catch return error.InvalidPublicKeyLength;
    return xmss.PublicKey.fromBytes(&key).*;
}

// js.spawn copies its task by value. Keep the only native working copy
// behind a pointer so even a failed submission can wipe it.
fn copySeed(bytes: js.Uint8Array) !*xmss.Seed {
    const data = try bytes.toSlice();
    if (data.len != @sizeOf(xmss.Seed)) return error.InvalidSeedLength;
    const seed = try allocator.create(xmss.Seed);
    @memcpy(seed, data);
    return seed;
}

fn destroySeed(seed: *xmss.Seed) void {
    std.crypto.secureZero(u8, seed);
    allocator.destroy(seed);
}

fn taskError(_: anytype, env: napi.Env, err: anyerror) !napi.Value {
    const code = try env.createStringUtf8(@errorName(err));
    return env.createError(code, code);
}

// Only the JS thread changes the reference count. The wrapper and at most
// one in-flight task may own the resource, in either order of release.
fn Shared(comptime T: type) type {
    return struct {
        const Self = @This();
        value: T,
        refs: u2 = 1,

        fn retain(self: *Self) !void {
            if (self.refs != 1) return if (T == xmss.SigningTree) error.TreeBusy else error.SignerBusy;
            self.refs += 1;
        }

        fn release(self: *Self) void {
            self.refs -= 1;
            if (self.refs != 0) return;
            if (T == xmss.SigningTree) {
                self.value.deinit(allocator);
            } else {
                // The last JS finalizer can run after ZAPI's shared I/O is gone.
                // Closing only needs the file and directory descriptors.
                var io: Io.Threaded = .init_single_threaded;
                self.value.deinit(allocator, io.io());
            }
            allocator.destroy(self);
        }

        fn wrap(comptime Class: type, env: napi.Env, result: *?T) !napi.Value {
            // Transfer ownership only after all fallible materialization steps.
            const raw = js.convertReturn(Class, AddonIdentity, .{}, env.env) orelse return error.MaterializeFailed;
            const object: napi.Value = .{ .env = env.env, .value = raw };
            const wrapper = try env.unwrap(Class, object);
            const shared = try allocator.create(Self);
            shared.* = .{ .value = result.*.? };
            wrapper.shared = shared;
            result.* = null;
            return object;
        }
    };
}

const SharedTree = Shared(xmss.SigningTree);
const SharedSigner = Shared(*signer.Signer);

const GenerateTask = struct {
    io: Io,
    seed: *xmss.Seed,
    log_leaves: u6,
    checkpoint: ?[:0]u8,
    tree: ?xmss.SigningTree = null,

    pub fn compute(self: *GenerateTask) !void {
        const dir = if (self.checkpoint) |path| try Io.Dir.openDirAbsolute(self.io, path, .{}) else null;
        defer if (dir) |d| d.close(self.io);
        self.tree = try xmss.SigningTree.generate(allocator, self.io, self.seed, self.log_leaves, .{ .checkpoint_dir = dir });
    }

    pub fn resolve(self: *GenerateTask, env: napi.Env) !napi.Value {
        return SharedTree.wrap(XmssTree, env, &self.tree);
    }

    pub const reject = taskError;

    pub fn deinit(self: *GenerateTask) void {
        destroySeed(self.seed);
        if (self.checkpoint) |path| allocator.free(path);
        if (self.tree) |*tree| tree.deinit(allocator);
    }
};

const InstallTask = struct {
    io: Io,
    parent: [:0]u8,
    tree: *SharedTree,

    pub fn compute(self: *InstallTask) !void {
        const dir = try Io.Dir.openDirAbsolute(self.io, self.parent, .{});
        defer dir.close(self.io);
        try signer.installTreeCache(allocator, self.io, dir, &self.tree.value);
    }

    pub fn resolve(_: *InstallTask, _: napi.Env) void {}

    pub const reject = taskError;

    pub fn deinit(self: *InstallTask) void {
        allocator.free(self.parent);
        self.tree.release();
    }
};

pub const XmssTree = struct {
    pub const js_meta = js.class(.{});
    shared: ?*SharedTree = null,

    pub fn init() !XmssTree {
        return error.TreeNotLoaded;
    }

    pub fn deinit(self: *XmssTree) void {
        self.close();
    }

    pub fn close(self: *XmssTree) void {
        if (self.shared) |tree| tree.release();
        self.shared = null;
    }

    pub fn generate(seed: js.Uint8Array, log_leaves: js.Number, checkpoint_dir: ?js.String) !js.Value {
        const height = log_leaves.toU32Exact() catch return error.InvalidKeySize;
        if (height > xmss.tree_height) return error.InvalidKeySize;
        const checkpoint = if (checkpoint_dir) |path| try directory(path) else null;
        errdefer if (checkpoint) |path| allocator.free(path);
        const owned = try copySeed(seed);
        errdefer destroySeed(owned);
        return js.spawn(GenerateTask, .{
            .io = js.io(),
            .seed = owned,
            .log_leaves = @intCast(height),
            .checkpoint = checkpoint,
        }, "xmss.XmssTree.generate");
    }

    pub fn publicKey(self: *const XmssTree) !js.OwnedUint8Array {
        const tree = self.shared orelse return error.TreeClosed;
        return .fromSlice(allocator, tree.value.public_key.asBytes());
    }

    pub fn installTreeCache(self: *XmssTree, parent_dir: js.String) !js.Value {
        const tree = self.shared orelse return error.TreeClosed;
        try tree.retain();
        errdefer tree.release();
        const parent = try directory(parent_dir);
        errdefer allocator.free(parent);
        return js.spawn(InstallTask, .{ .io = js.io(), .parent = parent, .tree = tree }, "xmss.XmssTree.installTreeCache");
    }
};

const OpenTask = struct {
    io: Io,
    parent: [:0]u8,
    key: xmss.PublicKey,
    seed: *xmss.Seed,
    active: ?*signer.Signer = null,

    pub fn compute(self: *OpenTask) !void {
        const dir = try Io.Dir.openDirAbsolute(self.io, self.parent, .{});
        defer dir.close(self.io);
        self.active = try signer.Signer.open(allocator, self.io, dir, self.seed, &self.key);
    }

    pub fn resolve(self: *OpenTask, env: napi.Env) !napi.Value {
        return SharedSigner.wrap(XmssSigner, env, &self.active);
    }

    pub const reject = taskError;

    pub fn deinit(self: *OpenTask) void {
        destroySeed(self.seed);
        allocator.free(self.parent);
        if (self.active) |active| active.deinit(allocator, self.io);
    }
};

const SignTask = struct {
    io: Io,
    active: *SharedSigner,
    message: xmss.Message,
    signature: xmss.Signature = undefined,

    pub fn compute(self: *SignTask) !void {
        self.signature = try self.active.value.sign(self.io, &self.message);
    }

    pub fn resolve(self: *SignTask, _: napi.Env) !js.OwnedUint8Array {
        return .fromSlice(allocator, self.signature.asBytes());
    }

    pub const reject = taskError;

    pub fn deinit(self: *SignTask) void {
        self.active.release();
    }
};

const RemainingTask = struct {
    io: Io,
    active: *SharedSigner,
    remaining: u64 = undefined,

    pub fn compute(self: *RemainingTask) !void {
        self.remaining = try self.active.value.remainingLeaves(self.io);
    }

    pub fn resolve(self: *RemainingTask, env: napi.Env) !napi.Value {
        return env.createInt64(@intCast(self.remaining));
    }

    pub const reject = taskError;

    pub fn deinit(self: *RemainingTask) void {
        self.active.release();
    }
};

const HistoryTask = struct {
    io: Io,
    parent: [:0]u8,
    key: xmss.PublicKey,
    operation: enum { create, import_history, export_history },
    ranges: []xmss.LeafRange = &.{},
    output: js.OwnedUint32Array = .fromOwnedSlice(allocator, &.{}),

    pub fn compute(self: *HistoryTask) !void {
        const dir = try Io.Dir.openDirAbsolute(self.io, self.parent, .{});
        defer dir.close(self.io);
        switch (self.operation) {
            .create => try signer.create(self.io, dir, &self.key),
            .import_history => try signer.importLeafHistory(allocator, self.io, dir, &self.key, self.ranges),
            .export_history => {
                const ranges = try signer.exportLeafHistory(allocator, self.io, dir, &self.key);
                defer allocator.free(ranges);
                const pairs = try allocator.alloc(u32, ranges.len * 2);
                self.output = .fromOwnedSlice(allocator, pairs);
                for (ranges, 0..) |range, i| {
                    pairs[2 * i] = range.first;
                    pairs[2 * i + 1] = range.last;
                }
            },
        }
    }

    pub fn resolve(self: *HistoryTask, env: napi.Env) !napi.Value {
        if (self.operation != .export_history) return env.getUndefined();
        return self.output.intoValue(env);
    }

    pub const reject = taskError;

    pub fn deinit(self: *HistoryTask) void {
        allocator.free(self.parent);
        allocator.free(self.ranges);
        self.output.deinit();
    }
};

pub const XmssSigner = struct {
    pub const js_meta = js.class(.{});
    shared: ?*SharedSigner = null,

    pub fn init() !XmssSigner {
        return error.SignerNotLoaded;
    }

    pub fn deinit(self: *XmssSigner) void {
        self.close();
    }

    pub fn close(self: *XmssSigner) void {
        if (self.shared) |active| active.release();
        self.shared = null;
    }

    pub fn createLeafHistory(parent_dir: js.String, public_key: js.Uint8Array) !js.Value {
        const key = try readKey(public_key);
        const parent = try directory(parent_dir);
        errdefer allocator.free(parent);
        return js.spawn(HistoryTask, .{ .io = js.io(), .parent = parent, .key = key, .operation = .create }, "xmss.createLeafHistory");
    }

    pub fn exportLeafHistory(parent_dir: js.String, public_key: js.Uint8Array) !js.Value {
        const key = try readKey(public_key);
        const parent = try directory(parent_dir);
        errdefer allocator.free(parent);
        return js.spawn(HistoryTask, .{ .io = js.io(), .parent = parent, .key = key, .operation = .export_history }, "xmss.exportLeafHistory");
    }

    pub fn importLeafHistory(parent_dir: js.String, public_key: js.Uint8Array, history: js.Uint32Array) !js.Value {
        const key = try readKey(public_key);
        const parent = try directory(parent_dir);
        errdefer allocator.free(parent);
        // Validate before borrowing the view. A detached or resized view can look
        // like an empty history, which would leave all leaves available.
        const buffer = (try history.val.getTypedarrayInfo()).arraybuffer;
        if (!try buffer.isArrayBuffer() or try (try buffer.getNamedProperty("resizable")).getValueBool() or
            try buffer.isDetachedArrayBuffer()) return error.InvalidRange;
        const pairs = try history.toSlice();
        if (pairs.len % 2 != 0) return error.InvalidRange;
        if (pairs.len / 2 > signer.max_history_ranges) return error.TooManyRanges;
        const ranges = try allocator.alloc(xmss.LeafRange, pairs.len / 2);
        errdefer allocator.free(ranges);
        for (ranges, 0..) |*range, i| {
            range.* = .{ .first = pairs[2 * i], .last = pairs[2 * i + 1] };
            if (range.first > range.last) return error.InvalidRange;
        }
        return js.spawn(HistoryTask, .{
            .io = js.io(),
            .parent = parent,
            .key = key,
            .operation = .import_history,
            .ranges = ranges,
        }, "xmss.importLeafHistory");
    }

    pub fn open(parent_dir: js.String, public_key: js.Uint8Array, seed: js.Uint8Array) !js.Value {
        const key = try readKey(public_key);
        const parent = try directory(parent_dir);
        errdefer allocator.free(parent);
        const owned = try copySeed(seed);
        errdefer destroySeed(owned);
        return js.spawn(OpenTask, .{ .io = js.io(), .parent = parent, .key = key, .seed = owned }, "xmss.XmssSigner.open");
    }

    pub fn publicKey(self: *const XmssSigner) !js.OwnedUint8Array {
        const active = self.shared orelse return error.SignerClosed;
        const key = active.value.publicKey();
        return .fromSlice(allocator, key.asBytes());
    }

    pub fn sign(self: *XmssSigner, message: js.Uint8Array) !js.Value {
        const active = self.shared orelse return error.SignerClosed;
        const msg = message.toArray(@sizeOf(xmss.Message)) catch return error.InvalidMessageLength;
        try active.retain();
        errdefer active.release();
        return js.spawn(SignTask, .{ .io = js.io(), .active = active, .message = msg }, "xmss.XmssSigner.sign");
    }

    pub fn remainingLeaves(self: *XmssSigner) !js.Value {
        const active = self.shared orelse return error.SignerClosed;
        try active.retain();
        errdefer active.release();
        return js.spawn(RemainingTask, .{ .io = js.io(), .active = active }, "xmss.XmssSigner.remainingLeaves");
    }
};
