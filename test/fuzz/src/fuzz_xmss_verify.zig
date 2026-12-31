//! Compares `verify` and `verifyMany` with the leanXMSS verifier that
//! ethereum/eth-xmss-vrf proves equivalent to the specification.
//!
//! An input is a batch of at most 64 items of 8 bytes: `base:u16 shape op a b flip:u16`,
//! integers little-endian. `base` picks a pool entry from `xmss_pool.zig`. A digest
//! entry becomes a record `key message signature` whose chains are opened at the
//! digest's digits, so that only its digit sum or root can make it fail. A signed
//! record or a specification vector is used as it is.
//!
//! `shape`: bits 0-2 shift the record in memory, bits 3-4 both set repeat the previous
//! item's pointers, bits 5-6 both set enable `flip`.
//! `op`, low three bits, where 4 to 6 apply to a digest entry only:
//!   0-3  nothing
//!   4    open chain `a` at another step, `b & 3` further on; if `b >> 2` is not zero,
//!        open the chain that many places later the same number of steps back
//!   5    xor `b | 1` into byte `a` of the message and randomizer, then open the
//!        chains at the digits of the new digest, whatever their sum
//!   6    take the message and randomizer of the key's digest `a`, keep the chains
//!   7    copy field `a` of the record from the previous item
//! `flip`: bits 0-11 pick a byte of the record, bits 12-14 the bit to invert.

const std = @import("std");
const xmss = @import("lean_xmss");
const xmss_pool = @import("xmss_pool");
pub const panic = @import("panic.zig").panic;

const Hash = xmss_pool.Hash;
const Key = xmss_pool.Key;

const Record = extern struct {
    parameter: Hash,
    root: Hash,
    message: xmss_pool.Message,
    leaf_index: [4]u8,
    randomizer: Hash,
    chains: [xmss_pool.chain_count]Hash,
    path: [xmss_pool.tree_height]Hash,

    const key_len = @sizeOf(xmss.PublicKey);
    const message_len = @sizeOf(xmss.Message);

    fn verification(record: *const Record) xmss.Verification {
        const bytes = std.mem.asBytes(record);
        return .{
            .public_key = .fromBytes(bytes[0..key_len]),
            .message = bytes[key_len..][0..message_len],
            .signature = .fromBytes(bytes[key_len + message_len ..]),
        };
    }

    fn open(record: *Record, key: *const Key, digits: *const Hash) void {
        for (&record.chains, &key.chains, 0..) |*value, *chain, i| {
            value.* = chain[xmss_pool.digit(digits, i)];
        }
    }

    fn digest(record: *const Record) Hash {
        const input = record.randomizer ++ record.parameter ++ record.root ++ xmss_pool.frame ++
            record.message ++ record.leaf_index;
        var out: [std.crypto.hash.sha3.Keccak256.digest_length]u8 = undefined;
        std.crypto.hash.sha3.Keccak256.hash(&input, &out, .{});
        return out[0..@sizeOf(Hash)].*;
    }
};

const Item = extern struct {
    base: [2]u8,
    shape: u8,
    op: u8,
    a: u8,
    b: u8,
    flip: [2]u8,
};

const max_items = 64;
const max_shift = 7;

const pool: *const xmss_pool.Pool = @ptrCast(@embedFile("xmss_pool.bin"));
const digest_count = xmss_pool.key_count * xmss_pool.digest_kinds.len;
const base_count = digest_count + xmss_pool.signed_count + xmss_pool.vector_count;

var slots: *[max_items][@sizeOf(Record) + max_shift]u8 = undefined;

comptime {
    std.debug.assert(@sizeOf(Record) == @sizeOf(xmss_pool.Record));
    std.debug.assert(@embedFile("xmss_pool.bin").len == @sizeOf(xmss_pool.Pool));
}

extern fn eth_xmss_proven_verify(
    key: *const [Record.key_len]u8,
    key_len: usize,
    message: *const [Record.message_len]u8,
    message_len: usize,
    signature: *const [@sizeOf(xmss.Signature)]u8,
    signature_len: usize,
) callconv(.c) i32;

fn provenVerify(item: xmss.Verification) bool {
    return switch (eth_xmss_proven_verify(
        item.public_key.asBytes(),
        Record.key_len,
        item.message,
        Record.message_len,
        item.signature.asBytes(),
        @sizeOf(xmss.Signature),
    )) {
        0 => true,
        1 => false,
        else => @panic("the proven verifier rejected its arguments"),
    };
}

/// Fills `record` from `item` and returns whether it was built to verify.
fn build(record: *Record, item: *const Item, previous: ?*const Record) bool {
    const base = std.mem.readInt(u16, &item.base, .little) % base_count;
    const op: u3 = @truncate(item.op);
    var built_valid = true;
    if (base < digest_count) {
        const entry = &pool.digests[base / xmss_pool.digest_kinds.len][base % xmss_pool.digest_kinds.len];
        const key = &pool.keys[entry.key];
        record.* = .{
            .parameter = key.parameter,
            .root = entry.root,
            .message = entry.message,
            .leaf_index = key.leaf_index,
            .randomizer = entry.randomizer,
            .chains = undefined,
            .path = key.path,
        };
        record.open(key, &entry.digest);
        built_valid = entry.kind == .valid;
        switch (op) {
            0...3, 7 => {},
            4 => {
                const first = item.a % xmss_pool.chain_count;
                const steps: u2 = @max(1, @as(u2, @truncate(item.b)));
                record.chains[first] = key.chains[first][xmss_pool.digit(&entry.digest, first) +% steps];
                if (item.b >> 2 != 0) {
                    const second = (first + (item.b >> 2)) % xmss_pool.chain_count;
                    record.chains[second] = key.chains[second][xmss_pool.digit(&entry.digest, second) -% steps];
                }
                built_valid = false;
            },
            5 => {
                var hashed = record.message ++ record.randomizer;
                hashed[item.a % hashed.len] ^= item.b | 1;
                record.message = hashed[0..record.message.len].*;
                record.randomizer = hashed[record.message.len..].*;
                record.open(key, &record.digest());
                built_valid = false;
            },
            6 => {
                const other = &pool.digests[entry.key][item.a % xmss_pool.digest_kinds.len];
                record.message = other.message;
                record.randomizer = other.randomizer;
                built_valid = built_valid and other == entry;
            },
        }
    } else if (base < digest_count + xmss_pool.signed_count) {
        record.* = std.mem.bytesToValue(Record, &pool.signed[base - digest_count]);
    } else {
        record.* = std.mem.bytesToValue(Record, &pool.vectors[base - digest_count - xmss_pool.signed_count]);
        built_valid = false;
    }

    if (op == 7) {
        if (previous) |source| {
            const fields = @typeInfo(Record).@"struct".field_names;
            inline for (fields, 0..) |name, field| {
                if (item.a % fields.len == field) @field(record, name) = @field(source, name);
            }
            built_valid = false;
        }
    }
    if (item.shape >> 5 & 3 == 3) {
        const flip = std.mem.readInt(u16, &item.flip, .little);
        std.mem.asBytes(record)[(flip & 0xfff) % @sizeOf(Record)] ^= @as(u8, 1) << @truncate(flip >> 12);
        built_valid = false;
    }
    return built_valid;
}

fn verdict(valid: bool) []const u8 {
    return if (valid) "accepts" else "rejects";
}

fn fail(index: usize, count: usize, record: *const Record, comptime format: []const u8, args: anytype) noreturn {
    const bytes = std.mem.asBytes(record);
    std.debug.print("xmss_verify: item {d} of {d}: " ++ format ++ "\n{x} {x} {x}\n", .{ index, count } ++ args ++ .{
        bytes[0..Record.key_len],
        bytes[Record.key_len..][0..Record.message_len],
        bytes[Record.key_len + Record.message_len ..],
    });
    std.process.abort();
}

pub export fn zig_fuzz_init() callconv(.c) void {
    // A core dump handler such as apport holds an aborting process for longer than AFL++
    // waits for a crash, which would file a mismatch as a hang.
    _ = std.os.linux.prctl(@backingInt(std.os.linux.PR.SET_DUMPABLE), 0, 0, 0, 0);

    slots = std.heap.page_allocator.create(@TypeOf(slots.*)) catch @panic("OOM");

    // The first hash selects the Keccak engine, which AFL's loop must not see on one input only.
    const first: *const Record = @ptrCast(&pool.signed[0]);
    const item = first.verification();
    if (!xmss.verify(item.public_key, item.message, item.signature)) @panic("invalid signed record");
}

pub export fn zig_fuzz_test(buf: [*]const u8, len: usize) callconv(.c) void {
    const count: usize = @min(len / @sizeOf(Item), max_items);
    const inputs = std.mem.bytesAsSlice(Item, buf[0 .. count * @sizeOf(Item)]);

    var records: [max_items]*const Record = undefined;
    var items: [max_items]xmss.Verification = undefined;
    var proven: [max_items]bool = undefined;
    for (inputs, 0..) |*input, i| {
        if (i > 0 and input.shape >> 3 & 3 == 3) {
            records[i] = records[i - 1];
            items[i] = items[i - 1];
            proven[i] = proven[i - 1];
            continue;
        }
        const record: *Record = @ptrCast(slots[i][input.shape & max_shift ..][0..@sizeOf(Record)]);
        const built_valid = build(record, input, if (i > 0) records[i - 1] else null);
        records[i] = record;
        items[i] = record.verification();
        proven[i] = provenVerify(items[i]);
        if (built_valid and !proven[i]) {
            fail(i, count, record, "built to verify, but the proven verifier rejects it", .{});
        }
    }

    // Starting from the wrong answers shows a result that `verifyMany` never wrote.
    var many: [max_items]bool = undefined;
    for (many[0..count], proven[0..count]) |*valid, expected| valid.* = !expected;
    xmss.verifyMany(items[0..count], many[0..count]) catch unreachable;

    for (items[0..count], records[0..count], proven[0..count], many[0..count], 0..) |item, record, expected, batched, i| {
        const single = xmss.verify(item.public_key, item.message, item.signature);
        if (single != expected or batched != expected) {
            fail(i, count, record, "the proven verifier {s}, verify {s}, verifyMany {s}", .{
                verdict(expected), verdict(single), verdict(batched),
            });
        }
    }
}
