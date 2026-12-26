//! A generation checkpoint holds public subtree roots for one key. Each
//! record has its own checksum so a damaged record can be regenerated
//! without discarding the work that follows it.

const std = @import("std");
const Io = std.Io;
const Sha256 = std.crypto.hash.sha2.Sha256;
const Hash = @import("params.zig").Hash;
const Checkpoint = @This();

// Format 1, leanXMSS v0.2. The header ends with log_leaves and P.
// Each record stores roots followed by SHA-256(header || u32le(index) || roots).
const magic = "LXMG\x01\x00\x02";
const Header = [magic.len + 1 + @sizeOf(Hash)]u8;
const Digest = [Sha256.digest_length]u8;
pub const roots_per_record = 1024;
const record_size = roots_per_record * @sizeOf(Hash) + @sizeOf(Digest);

file: Io.File,
header: Header,

pub fn open(io: Io, dir: Io.Dir, parameter: Hash, log_leaves: u6) !Checkpoint {
    const file = dir.createFile(io, "checkpoint", .{
        .read = true,
        .exclusive = true,
        .permissions = if (@hasDecl(Io.File.Permissions, "fromMode")) .fromMode(0o600) else .default_file,
    }) catch |err| switch (err) {
        error.PathAlreadyExists => try dir.openFile(io, "checkpoint", .{
            .mode = .read_write,
            .follow_symlinks = false,
            .allow_directory = false,
        }),
        else => return err,
    };
    errdefer file.close(io);
    if (!try file.tryLock(io, .exclusive)) return error.CheckpointInUse;

    const header = magic.* ++ [_]u8{log_leaves} ++ parameter;
    var stored: Header = undefined;
    const len = try file.readPositionalAll(io, &stored, 0);
    if (!std.mem.eql(u8, stored[0..len], header[0..len])) return error.InvalidCheckpoint;
    // A crash during the first write can leave just a prefix of the header.
    if (len < header.len) try file.writePositionalAll(io, header[len..], len);
    return .{ .file = file, .header = header };
}

pub fn close(self: Checkpoint, io: Io) void {
    self.file.close(io);
}

fn checksum(self: *const Checkpoint, index: u32, bytes: []const u8) Digest {
    var hash = Sha256.init(.{});
    hash.update(&self.header);
    hash.update(&std.mem.toBytes(std.mem.nativeToLittle(u32, index)));
    hash.update(bytes);
    return hash.finalResult();
}

/// On a miss the caller must regenerate every root in the record.
pub fn read(self: *const Checkpoint, io: Io, index: u32, roots: []Hash) !bool {
    std.debug.assert(roots.len > 0 and roots.len <= roots_per_record);
    const offset = @sizeOf(Header) + @as(u64, index) * record_size;
    const bytes = std.mem.sliceAsBytes(roots);
    if (try self.file.readPositionalAll(io, bytes, offset) != bytes.len) return false;
    var digest: Digest = undefined;
    if (try self.file.readPositionalAll(io, &digest, offset + bytes.len) != digest.len) return false;
    return std.mem.eql(u8, &digest, &self.checksum(index, bytes));
}

pub fn write(self: *const Checkpoint, io: Io, index: u32, roots: []const Hash) !void {
    std.debug.assert(roots.len > 0 and roots.len <= roots_per_record);
    const offset = @sizeOf(Header) + @as(u64, index) * record_size;
    const bytes = std.mem.sliceAsBytes(roots);
    try self.file.writePositionalAll(io, bytes, offset);
    try self.file.writePositionalAll(io, &self.checksum(index, bytes), offset + bytes.len);
    try self.file.sync(io);
}

test {
    _ = @import("checkpoint_test.zig");
}
