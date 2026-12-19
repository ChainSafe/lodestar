//! Casper FFG checkpoint selection, independent of tree reads and writes.
const types = @import("consensus_types");
const Checkpoint = types.phase0.Checkpoint.Type;
const Bits = [types.phase0.JustificationBits.length]bool;

/// Both balances are in effective balance increments. The registry and
/// effective balance limits bound each by 2^51, so the products fit in u64.
pub fn hasSupermajority(target: u64, total: u64) bool {
    return target * 3 >= total * 2;
}

/// Each non-null target reached a supermajority. Bit zero is the most recent epoch.
pub fn justify(bits: *Bits, last: Checkpoint, previous: ?Checkpoint, current: ?Checkpoint) Checkpoint {
    var idx: usize = bits.len - 1;
    while (idx > 0) : (idx -= 1) {
        bits[idx] = bits[idx - 1];
    }
    bits[0] = current != null;
    if (previous != null) bits[1] = true;
    return current orelse previous orelse last;
}

/// Evaluate the rotated bits against the *old* justified checkpoints.
/// When both sources qualify, the current justified checkpoint takes precedence.
/// Checkpoint epochs must come from slots, leaving room to add three epochs.
pub fn finalize(
    current_epoch: u64,
    bits: Bits,
    previous: Checkpoint,
    current: Checkpoint,
    finalized: Checkpoint,
) Checkpoint {
    var result = finalized;
    // The 2nd/3rd/4th most recent epochs are all justified, the 2nd using the 4th as source
    if (bits[1] and bits[2] and bits[3] and previous.epoch + 3 == current_epoch) {
        result = previous;
    }
    // The 2nd/3rd most recent epochs are both justified, the 2nd using the 3rd as source
    if (bits[1] and bits[2] and previous.epoch + 2 == current_epoch) {
        result = previous;
    }
    // The 1st/2nd/3rd most recent epochs are all justified, the 1st using the 3rd as source
    if (bits[0] and bits[1] and bits[2] and current.epoch + 2 == current_epoch) {
        result = current;
    }
    // The 1st/2nd most recent epochs are both justified, the 1st using the 2nd as source
    if (bits[0] and bits[1] and current.epoch + 1 == current_epoch) {
        result = current;
    }
    return result;
}
