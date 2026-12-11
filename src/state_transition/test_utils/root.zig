const std = @import("std");
const testing = std.testing;

/// Utils that could be used for different kinds of tests like int, perf
pub const TestCachedBeaconState = @import("./generate_state.zig").TestCachedBeaconState;
pub const generateElectraBlock = @import("./generate_block.zig").generateElectraBlock;
pub const interopSign = @import("./interop_pubkeys.zig").interopSign;
pub const HezeTestState = @import("./heze_state.zig").HezeTestState;
pub const HezeValidatorSpec = @import("./heze_state.zig").ValidatorSpec;

test {
    testing.refAllDecls(@This());
}
