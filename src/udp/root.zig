//! UDP address values and owned sockets for native and supplied I/O providers.

pub const Address = @import("address.zig").Address;
pub const Mode = @import("address.zig").Mode;
pub const AddressPrefix = @import("address_prefix.zig").Prefix;
pub const SocketPair = @import("SocketPair.zig");

test {
    _ = @import("address.zig");
    _ = @import("address_prefix.zig");
    _ = @import("SocketPair.zig");
}
