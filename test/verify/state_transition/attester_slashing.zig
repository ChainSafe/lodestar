const std = @import("std");
const p = @import("proof");
const attestation = @import("state_transition").attestation;
const Data = @import("consensus_types").phase0.AttestationData.Type;

const prefix = "state_transition.attester_slashing.";
pub const properties = .{
    p.property(
        prefix ++ "isSlashableAttestationData",
        "A pair is slashable exactly for a double vote or when the first vote strictly surrounds the second.",
        "all ordered pairs of attestation data, including every root byte, no signature checks",
        isSlashableAttestationData,
    ),
    p.property(
        prefix ++ "intersection",
        "The result contains exactly the common signers in increasing order, each once.",
        "two strictly increasing lists of 1..3 u64 indices, empty output sized to the shorter list",
        intersection,
    ),
};

pub fn symbolicData(comptime name: []const u8) Data {
    return .{
        .slot = p.symbol(name ++ ".slot", u64),
        .index = p.symbol(name ++ ".index", u64),
        .beacon_block_root = @bitCast(p.array(name ++ ".beacon_block_root", u64, 4)),
        .source = .{
            .epoch = p.symbol(name ++ ".source.epoch", u64),
            .root = @bitCast(p.array(name ++ ".source.root", u64, 4)),
        },
        .target = .{
            .epoch = p.symbol(name ++ ".target.epoch", u64),
            .root = @bitCast(p.array(name ++ ".target.root", u64, 4)),
        },
    };
}

fn isSlashableAttestationData() enum { identical, double, surrounds, reversed, other } {
    const a = symbolicData("a");
    const b = symbolicData("b");
    const slashable = attestation.isSlashableAttestationData(&a, &b);
    if (a.target.epoch == b.target.epoch) {
        p.equal("double vote iff distinct", !std.meta.eql(a, b), slashable);
        return if (slashable) .double else .identical;
    }
    if (a.target.epoch < b.target.epoch) {
        p.expect("earlier target cannot surround", !slashable);
        return if (a.source.epoch > b.source.epoch) .reversed else .other;
    }
    p.equal("later target requires earlier source", a.source.epoch < b.source.epoch, slashable);
    return if (slashable) .surrounds else .other;
}

fn intersection() enum { disjoint, overlap, two_common, identical } {
    const a = p.array("a", u64, 3);
    const b = p.array("b", u64, 3);
    const n = p.symbol("n", u32);
    const m = p.symbol("m", u32);
    const validator = p.symbol("validator", u64);
    p.assume(n >= 1 and n <= 3);
    p.assume(strictlyIncreasing(a[0..n]));
    p.assume(m >= 1 and m <= 3);
    p.assume(strictlyIncreasing(b[0..m]));

    var buffer: [3]u64 = undefined;
    var out = std.ArrayList(u64).initBuffer(buffer[0..@min(n, m)]);
    attestation.findAttesterSlashableIndicesFromSlices(std.testing.failing_allocator, a[0..n], b[0..m], &out) catch unreachable;
    p.expect("intersection bounded", out.items.len <= @min(n, m));
    p.expect("sorted, no duplicates", strictlyIncreasing(out.items));
    const signed_a = std.mem.countScalar(u64, a[0..n], validator);
    const signed_b = std.mem.countScalar(u64, b[0..m], validator);
    p.equal("all and only common signers", @min(signed_a, signed_b), std.mem.countScalar(u64, out.items, validator));
    if (out.items.len == 0) return .disjoint;
    if (n == 3 and m == 3 and out.items.len == 2) return .two_common;
    return if (out.items.len == n and n == m) .identical else .overlap;
}

fn strictlyIncreasing(values: []const u64) bool {
    for (values, 0..) |v, i| {
        if (i != 0 and v <= values[i - 1]) return false;
    }
    return true;
}
