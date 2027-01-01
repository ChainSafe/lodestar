pub const Hash = [20]u8;
pub const Seed = [32]u8;
pub const Message = [40]u8;

pub const tree_height = 32;
pub const chain_count = 80;
pub const max_digit = 3;
pub const target_sum = 160;
pub const Chains = [chain_count]Hash;
pub const Digits = [chain_count]u2;

const context = "leanXMSS:160-v1\x00\x00\x00";
pub const frame: [2 + context.len]u8 = [2]u8{ 0, context.len } ++ context.*;

comptime {
    const assert = @import("std").debug.assert;
    assert(chain_count == 4 * @sizeOf(Hash));
    assert(tree_height == @bitSizeOf(u32));
}
