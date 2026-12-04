const std = @import("std");
const builtin = @import("builtin");
const Allocator = std.mem.Allocator;
const Sha256 = std.crypto.hash.sha2.Sha256;

const max_attempts = 3;
const retry_delay: std.Io.Clock.Duration = .{ .raw = .fromSeconds(2), .clock = .awake };
const archive_name = "archive.download";

/// Serializes downloaders that share `out_dir`, as checkouts pointing `LODESTAR_TEST_DATA_DIR`
/// at one directory do. Closing the returned file releases the lock.
pub fn lock(io: std.Io, out_dir: []const u8) !std.Io.File {
    var dir = try std.Io.Dir.cwd().createDirPathOpen(io, out_dir, .{});
    defer dir.close(io);
    return dir.createFile(io, ".lock", .{ .lock = .exclusive });
}

/// Downloads the gzip tarball at `url` and extracts it into `out_dir`, unless `out_dir` exists.
///
/// The archive lands in a sibling `<out_dir>.extracting` directory that is renamed into place only
/// after extraction completes, so an interrupted run never leaves a partial directory that passes
/// as downloaded. Nothing is extracted unless the archive hashes to `sha256`. A failed attempt is
/// retried up to `max_attempts` times.
pub fn fetch(allocator: Allocator, io: std.Io, url: []const u8, sha256: []const u8, out_dir: []const u8) !void {
    var expected: [Sha256.digest_length]u8 = undefined;
    if (sha256.len != 2 * expected.len) return error.InvalidArchiveDigest;
    _ = try std.fmt.hexToBytes(&expected, sha256);

    const cwd = std.Io.Dir.cwd();
    if (cwd.access(io, out_dir, .{})) |_| {
        std.log.info("already downloaded {s}", .{out_dir});
        return;
    } else |err| switch (err) {
        error.FileNotFound => {},
        else => return err,
    }

    var parent = try cwd.createDirPathOpen(io, std.fs.path.dirname(out_dir) orelse ".", .{});
    defer parent.close(io);
    const final_name = std.fs.path.basename(out_dir);
    const staging_name = try std.fmt.allocPrint(allocator, "{s}.extracting", .{final_name});
    defer allocator.free(staging_name);

    var attempt: usize = 1;
    while (true) : (attempt += 1) {
        try parent.deleteTree(io, staging_name);
        downloadAndExtract(allocator, io, url, &expected, parent, staging_name) catch |err| {
            if (attempt >= max_attempts) {
                parent.deleteTree(io, staging_name) catch {};
                return err;
            }
            std.log.warn("attempt {d}/{d} for {s} failed: {s}", .{ attempt, max_attempts, url, @errorName(err) });
            try retry_delay.sleep(io);
            continue;
        };
        break;
    }
    try parent.rename(staging_name, parent, final_name, io);
    std.log.info("extracted {s}", .{out_dir});
}

fn downloadAndExtract(
    allocator: Allocator,
    io: std.Io,
    url: []const u8,
    expected: *const [Sha256.digest_length]u8,
    parent: std.Io.Dir,
    staging_name: []const u8,
) !void {
    var staging = try parent.createDirPathOpen(io, staging_name, .{});
    defer staging.close(io);

    const actual = try download(allocator, io, url, staging, archive_name);
    if (!std.mem.eql(u8, &actual, expected)) {
        std.log.err("{s}: sha256 {s} does not match the pinned {s}", .{
            url,
            &std.fmt.bytesToHex(actual, .lower),
            &std.fmt.bytesToHex(expected.*, .lower),
        });
        return error.ArchiveDigestMismatch;
    }
    try extractTarball(io, staging, archive_name);
}

fn extractTarball(io: std.Io, dir: std.Io.Dir, name: []const u8) !void {
    const archive = try dir.openFile(io, name, .{});
    defer archive.close(io);
    var read_buffer: [64 * 1024]u8 = undefined;
    var file_reader = archive.reader(io, &read_buffer);
    var decompress_buffer: [std.compress.flate.max_window_len]u8 = undefined;
    var decompressor = std.compress.flate.Decompress.init(&file_reader.interface, .gzip, &decompress_buffer);
    try std.tar.extract(io, dir, &decompressor.reader, .{});
    try dir.deleteFile(io, name);
}

/// Streams the whole archive to disk before extracting: extracting many small files inline
/// stalls the connection long enough for the server to close it.
fn download(allocator: Allocator, io: std.Io, url: []const u8, dir: std.Io.Dir, name: []const u8) ![Sha256.digest_length]u8 {
    std.log.info("downloading {s}", .{url});
    var client: std.http.Client = .{ .allocator = allocator, .io = io };
    defer client.deinit();
    var req = try client.request(.GET, try std.Uri.parse(url), .{});
    defer req.deinit();
    try req.sendBodiless();
    var redirect_buffer: [8 * 1024]u8 = undefined;
    var response = try req.receiveHead(&redirect_buffer);
    // Redirects replace the connection, so enable keepalive on the one that carries the body
    if (req.connection) |connection| try enableKeepalive(connection.stream_reader.stream.socket.handle);
    if (response.head.status.class() != .success) {
        std.log.err("{s}: HTTP {d} {s}", .{ url, @backingInt(response.head.status), response.head.status.phrase() orelse "" });
        return error.DownloadFailed;
    }

    const file = try dir.createFile(io, name, .{});
    defer file.close(io);
    var write_buffer: [64 * 1024]u8 = undefined;
    var file_writer = file.writer(io, &write_buffer);
    var hash_buffer: [64 * 1024]u8 = undefined;
    var hashed = file_writer.interface.hashed(Sha256.init(.{}), &hash_buffer);
    var transfer_buffer: [64 * 1024]u8 = undefined;
    const body = response.reader(&transfer_buffer);
    const bytes = body.streamRemaining(&hashed.writer) catch |err| switch (err) {
        error.ReadFailed => return response.bodyErr() orelse err,
        else => return err,
    };
    try hashed.writer.flush();
    try file_writer.end();
    std.log.info("downloaded {d} bytes", .{bytes});
    return hashed.hasher.finalResult();
}

const keepalive_idle_seconds: c_int = 30;
const keepalive_interval_seconds: c_int = 10;
const keepalive_probe_count: c_int = 3;

/// A peer that vanishes mid-body otherwise holds the read open until the kernel's retransmit
/// timeout, tens of minutes; probing turns it into `error.Timeout` within about a minute so the
/// retry loop can take over. The threaded Io treats a receive timeout (`EAGAIN`) as a bug, so
/// `SO_RCVTIMEO` is not an option.
fn enableKeepalive(handle: std.posix.socket_t) !void {
    const posix = std.posix;
    const enabled: c_int = 1;
    try posix.setsockopt(handle, posix.SOL.SOCKET, posix.SO.KEEPALIVE, std.mem.asBytes(&enabled));
    const idle_option = if (builtin.os.tag.isDarwin()) posix.TCP.KEEPALIVE else posix.TCP.KEEPIDLE;
    try posix.setsockopt(handle, posix.IPPROTO.TCP, idle_option, std.mem.asBytes(&keepalive_idle_seconds));
    try posix.setsockopt(handle, posix.IPPROTO.TCP, posix.TCP.KEEPINTVL, std.mem.asBytes(&keepalive_interval_seconds));
    try posix.setsockopt(handle, posix.IPPROTO.TCP, posix.TCP.KEEPCNT, std.mem.asBytes(&keepalive_probe_count));
}
