const std = @import("std");
const consensus = @import("constants");
const preset = @import("preset");
const constants = @import("../constants.zig");

pub const MAX_PAYLOAD_SIZE = @import("../constants.zig").MAX_PAYLOAD_SIZE;
pub const MAX_CONCURRENT_REQUESTS: u8 = 2;
/// Compile-time ceiling for the chain config value of the same name (16384 on mainnet).
pub const MAX_REQUEST_DATA_COLUMN_SIDECARS = consensus.MAX_REQUEST_BLOCKS_DENEB * preset.NUMBER_OF_COLUMNS;

pub const outbound_max_default: u16 = 64;
pub const serving_max_default: u16 = 64;
pub const slots_ceiling: u16 = 1_024;
pub const inbound_per_connection_max_default: u8 = 8;
pub const progress_timeout_ms_default: u64 = 10_000;

pub const frame_uncompressed_max: usize = 65_536;
pub const varint_length_max: usize = 10;
pub const context_bytes_length: usize = 4;

pub const result_success: u8 = 0;
pub const result_invalid_request: u8 = 1;
pub const result_server_error: u8 = 2;
pub const result_resource_unavailable: u8 = 3;
pub const result_rate_limited: u8 = 139;
pub const result_reserved_max: u8 = 127;

pub const app_error_timeout: u64 = 16;
pub const app_error_invalid_response: u64 = 17;

pub fn isErrorResult(code: u8) bool {
    return (code >= result_invalid_request and code <= result_resource_unavailable) or code > result_reserved_max;
}

pub fn maxEncodedLength(uncompressed: usize) usize {
    std.debug.assert(uncompressed <= MAX_PAYLOAD_SIZE);
    return constants.maxCompressedLen(uncompressed);
}

comptime {
    std.debug.assert(outbound_max_default <= slots_ceiling);
    std.debug.assert(serving_max_default <= slots_ceiling);
    std.debug.assert(inbound_per_connection_max_default >= MAX_CONCURRENT_REQUESTS);
    std.debug.assert(result_resource_unavailable < result_reserved_max);
    std.debug.assert(app_error_timeout > 4);
}
