const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const BlockExternalData = @import("../state_transition.zig").BlockExternalData;

pub fn processBlobKzgCommitments(external_data: BlockExternalData, diag: ?*Diagnostics) !void {
    if (external_data.execution_payload_status != .valid) {
        try Diagnostics.fail(
            diag,
            error.InvalidExecutionPayload,
            "expected=valid actual={s}",
            .{@tagName(external_data.execution_payload_status)},
        );
    }
}
