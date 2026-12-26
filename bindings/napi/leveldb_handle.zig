const std = @import("std");
const napi = @import("zapi:zapi").napi;
const leveldb = @import("leveldb");
const values = @import("leveldb_values.zig");
const allocator = std.heap.c_allocator;

pub const CursorSlot = struct {
    id: u32 = 0,
    state: enum { free, opening, idle, busy } = .free,
    cursor: ?leveldb.Cursor = null,
};

/// The JS thread owns every field. A pool thread touches only `database` while opening or closing,
/// and the cursor of a slot that is opening or busy. Operations run concurrently on Node's pool;
/// LevelDB serializes what it must, and a cursor admits one operation at a time.
pub const Handle = struct {
    env: napi.Env,
    database: ?*leveldb.shared.Database = null,
    opened: bool = false,
    cursors: [leveldb.max_cursors]CursorSlot = @splat(.{}),
    next_cursor_id: u32 = 0,
    pending_operations: usize = 0,
    pending_cursor_closes: usize = 0,
    pending_bytes: usize = 0,
    operation_limit: usize,
    byte_limit: usize,
    closing: bool = false,
    close_started: bool = false,
    closed: bool = false,
    wrapper_alive: bool = true,
    env_alive: bool = true,
    close_work: napi.AsyncWork(Handle),
    close_callback: ?napi.Ref = null,
    cleanup_hook: ?napi.c.napi_async_cleanup_hook_handle = null,

    pub fn create(env: napi.Env, operation_limit: usize, byte_limit: usize) !*Handle {
        std.debug.assert(operation_limit > 0 and operation_limit <= values.pending_operations_max);
        std.debug.assert(byte_limit > 0 and byte_limit <= values.pending_bytes_max);
        const self = try allocator.create(Handle);
        errdefer allocator.destroy(self);
        self.* = .{ .env = env, .operation_limit = operation_limit, .byte_limit = byte_limit, .close_work = undefined };
        self.close_work = try napi.AsyncWork(Handle).create(env, null, try env.createStringUtf8("LevelDb.close"), closeExecute, closeComplete, self);
        errdefer self.close_work.delete() catch {};
        self.cleanup_hook = try env.addAsyncCleanupHook(Handle, self, environmentCleanup);
        return self;
    }

    /// Discards a handle that never admitted an operation.
    pub fn destroyUnused(self: *Handle) void {
        std.debug.assert(self.pending_operations == 0 and self.database == null);
        if (self.cleanup_hook) |hook| self.env.removeAsyncCleanupHook(hook) catch {};
        self.close_work.delete() catch {};
        allocator.destroy(self);
    }

    /// A cursor close is admitted past the operation limit so saturation cannot pin cursors.
    pub fn reserve(self: *Handle, amount: usize, cursor_close: bool) !void {
        if (self.closing) return error.DatabaseClosed;
        if (cursor_close) {
            std.debug.assert(amount == 0 and self.pending_cursor_closes < leveldb.max_cursors);
            self.pending_cursor_closes += 1;
            return;
        }
        if (self.pending_operations == self.operation_limit) return error.PendingOperationsExceeded;
        if (amount > self.byte_limit - self.pending_bytes) return error.PendingBytesExceeded;
        self.pending_operations += 1;
        self.pending_bytes += amount;
    }

    pub fn release(self: *Handle, amount: usize, cursor_close: bool) void {
        if (cursor_close) {
            self.pending_cursor_closes -= 1;
            return;
        }
        self.pending_operations -= 1;
        self.pending_bytes -= amount;
    }

    pub fn freeCursor(self: *Handle) ?*CursorSlot {
        for (&self.cursors) |*slot| {
            if (slot.state == .free) return slot;
        }
        return null;
    }

    pub fn findCursor(self: *Handle, id: u32) ?*CursorSlot {
        for (&self.cursors) |*slot| {
            if (slot.state != .free and slot.id == id) return slot;
        }
        return null;
    }

    pub fn close(self: *Handle, callback_value: napi.Value) !void {
        const reference = try values.callback(callback_value);
        if (self.closed) {
            defer reference.delete() catch {};
            return values.notify(self.env, reference, null, try self.env.getUndefined());
        }
        if (self.close_callback != null) {
            reference.delete() catch {};
            return error.DatabaseClosed;
        }
        self.close_callback = reference;
        self.closing = true;
        self.closeWhenIdle();
    }

    /// The JS wrapper was collected without closing.
    pub fn abandon(self: *Handle) void {
        self.wrapper_alive = false;
        if (self.closed) return allocator.destroy(self);
        self.closing = true;
        self.closeWhenIdle();
    }

    fn environmentCleanup(_: napi.c.napi_async_cleanup_hook_handle, self: *Handle) void {
        self.env_alive = false;
        self.closing = true;
        self.closeWhenIdle();
    }

    pub fn closeWhenIdle(self: *Handle) void {
        if (!self.closing or self.close_started) return;
        if (self.pending_operations != 0 or self.pending_cursor_closes != 0) return;
        self.close_started = true;
        self.close_work.queue() catch {
            closeExecute(self.env, self);
            closeComplete(self.env, .ok, self);
        };
    }

    fn closeExecute(_: napi.Env, self: *Handle) void {
        for (&self.cursors) |*slot| {
            if (slot.cursor) |*cursor| cursor.close();
            slot.cursor = null;
        }
        if (self.database) |database| database.release();
        self.database = null;
    }

    fn closeComplete(env: napi.Env, status: napi.status.Status, self: *Handle) void {
        if (status != .ok) closeExecute(env, self);
        self.closed = true;
        self.close_work.delete() catch {};
        if (self.cleanup_hook) |hook| env.removeAsyncCleanupHook(hook) catch {};
        const callback = self.close_callback;
        const notify = self.env_alive;
        // The callback can collect the wrapper, which frees this handle.
        if (!self.wrapper_alive) allocator.destroy(self) else self.close_callback = null;
        if (callback) |reference| {
            defer reference.delete() catch {};
            if (notify) values.notify(env, reference, null, env.getUndefined() catch return) catch {};
        }
    }
};
