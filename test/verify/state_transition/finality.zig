const std = @import("std");
const p = @import("proof");
const preset = @import("preset").preset;
const phase0 = @import("consensus_types").phase0;
const Checkpoint = phase0.Checkpoint.Type;
const Bits = phase0.JustificationBits.Type;
const finality = @import("state_transition").finality;

const prefix = "state_transition.finality.";
pub const properties = .{
    p.property(
        prefix ++ "hasSupermajority",
        "The supermajority threshold is exactly two thirds of the total balance rounded up to a whole increment.",
        "total 1..2^51 and target 0..2^51 balance increments",
        hasSupermajority,
    ),
    p.property(
        prefix ++ "justify",
        "Justification shifts the history and selects the newest qualifying checkpoint or keeps the old one.",
        "all four-bit histories and quorum pairs, epoch 2..max slot epoch, earlier checkpoint, arbitrary roots",
        justify,
    ),
    p.property(
        prefix ++ "finalize",
        "Finalization picks the latest source of a qualifying one- or two-epoch justified link or keeps the finalized checkpoint.",
        "all four-bit histories, ordered checkpoints before epoch 2..max slot epoch, arbitrary roots",
        finalize,
    ),
};

fn hasSupermajority() enum { below, exact, rounded, above } {
    const total = p.symbol("total", u64);
    const target = p.symbol("target", u64);
    const limit = preset.VALIDATOR_REGISTRY_LIMIT * (preset.MAX_EFFECTIVE_BALANCE_ELECTRA / preset.EFFECTIVE_BALANCE_INCREMENT);
    p.assume(total != 0 and total <= limit);
    p.assume(target <= limit);
    const minimum = total - total / 3;
    p.equal("minimum participation", target >= minimum, finality.hasSupermajority(target, total));
    if (target < minimum) return .below;
    if (target > minimum) return .above;
    return if (total % 3 == 0) .exact else .rounded;
}

fn checkpoint(comptime name: []const u8, epoch: u64) Checkpoint {
    return .{ .epoch = epoch, .root = @bitCast(p.array(name ++ ".root", u64, 4)) };
}

fn history(mask: u32) [4]bool {
    const vector = Bits{ .data = .{@intCast(mask)} };
    var bits: [4]bool = undefined;
    vector.toBoolArray(&bits);
    return bits;
}

fn justify() enum { neither, previous, current, both } {
    const epoch = p.symbol("epoch", u64);
    const mask = p.symbol("history", u32);
    const quorum = p.symbol("quorum", u32);
    const last = checkpoint("last", p.symbol("last.epoch", u64));
    p.assume(epoch >= 2 and epoch <= std.math.maxInt(u64) / preset.SLOTS_PER_EPOCH and last.epoch < epoch);
    p.assume(mask < 16 and quorum < 4);
    const previous = checkpoint("previous", epoch - 1);
    const current = checkpoint("current", epoch);

    var bits = history(mask);
    const selected = finality.justify(&bits, last, if (quorum & 2 != 0) previous else null, if (quorum & 1 != 0) current else null);
    const encoded = Bits.fromBoolArray(bits) catch unreachable;
    p.equal("retain three newest bits and add quorums", ((mask << 1) & 15) | quorum, encoded.data[0]);
    const expected = switch (quorum) {
        0 => last,
        2 => previous,
        else => current,
    };
    p.equal("newest qualified epoch", expected.epoch, selected.epoch);
    p.expect("justified root follows epoch", std.mem.eql(u8, &expected.root, &selected.root));
    return switch (quorum) {
        0 => .neither,
        1 => .current,
        2 => .previous,
        else => .both,
    };
}

// A link spans one or two epochs. Every epoch in the closed interval
// from source to target must be justified, including the endpoints.
fn justifiedLink(mask: u32, source_age: u64, comptime target_age: u64) bool {
    if (source_age <= target_age or source_age > target_age + 2) return false;
    const required = (@as(u32, 1) << @intCast(source_age - target_age + 1)) - 1;
    return (mask >> target_age) & required == required;
}

fn finalize() enum { unchanged, previous_two, previous_three, current_one, current_two, simultaneous } {
    const epoch = p.symbol("epoch", u64);
    const mask = p.symbol("history", u32);
    const previous = checkpoint("previous", p.symbol("previous.epoch", u64));
    const current = checkpoint("current", p.symbol("current.epoch", u64));
    const finalized = checkpoint("finalized", p.symbol("finalized.epoch", u64));
    p.assume(epoch >= 2 and epoch <= std.math.maxInt(u64) / preset.SLOTS_PER_EPOCH and mask < 16);
    p.assume(finalized.epoch <= previous.epoch and previous.epoch <= current.epoch and current.epoch < epoch);

    const result = finality.finalize(epoch, history(mask), previous, current, finalized);
    const from_previous = justifiedLink(mask, epoch - previous.epoch, 1);
    const from_current = justifiedLink(mask, epoch - current.epoch, 0);
    const expected = if (from_current) current else if (from_previous) previous else finalized;
    p.equal("latest eligible source", expected.epoch, result.epoch);
    p.expect("finalized root follows source", std.mem.eql(u8, &expected.root, &result.root));
    p.expect("finality never regresses", result.epoch >= finalized.epoch);
    if (from_current and from_previous) return .simultaneous;
    if (from_current) return if (epoch - current.epoch == 1) .current_one else .current_two;
    if (from_previous) return if (epoch - previous.epoch == 2) .previous_two else .previous_three;
    return .unchanged;
}
