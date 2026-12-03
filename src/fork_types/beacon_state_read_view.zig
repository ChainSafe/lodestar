//! Read-only beacon state access for reader threads, over a root pinned by `Snapshots`.
//!
//! Same lifetime rule as `ssz.ReadView`: the view and every pointer it returns are valid until
//! the reader releases its pin.

const ForkSeq = @import("config").ForkSeq;
const Node = @import("persistent_merkle_tree").Node;
const ssz = @import("ssz");
const ForkTypes = @import("./fork_types.zig").ForkTypes;

pub fn BeaconStateReadView(comptime f: ForkSeq) type {
    const ST = ForkTypes(f).BeaconState;
    const Validator = ST.getFieldType("validators").Element;

    return struct {
        inner: ssz.ReadView(ST),

        pub const fork_seq = f;
        pub const Error = ssz.ReadViewError;
        const Self = @This();

        pub fn init(pool: *const Node.Pool, root: Node.Id) Self {
            return .{ .inner = ssz.ReadView(ST).init(pool, root) };
        }

        pub fn slot(self: Self) Error!u64 {
            return self.inner.get("slot");
        }

        pub fn validatorsCount(self: Self) Error!usize {
            return (try self.inner.get("validators")).length();
        }

        pub fn getValidator(self: Self, index: usize) Error!*const Validator.Type {
            return (try (try self.inner.get("validators")).get(index)).value();
        }

        pub fn getBalance(self: Self, index: usize) Error!u64 {
            return (try self.inner.get("balances")).get(index);
        }

        pub fn pendingPartialWithdrawals(self: Self) Error!ssz.ReadView(ForkTypes(f).PendingPartialWithdrawals) {
            return self.inner.get("pending_partial_withdrawals");
        }

        /// `get_pending_balance_to_withdraw`.
        pub fn getPendingBalanceToWithdraw(self: Self, validator_index: u64) Error!u64 {
            const withdrawals = try self.pendingPartialWithdrawals();
            var total: u64 = 0;
            for (0..try withdrawals.length()) |i| {
                const withdrawal = try withdrawals.get(i);
                if (try withdrawal.get("validator_index") == validator_index) total += try withdrawal.get("amount");
            }
            return total;
        }
    };
}
