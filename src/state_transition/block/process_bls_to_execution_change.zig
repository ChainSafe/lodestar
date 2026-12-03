const std = @import("std");
const Diagnostics = @import("../diagnostics.zig").Diagnostics;
const ForkSeq = @import("config").ForkSeq;
const BeaconConfig = @import("config").BeaconConfig;
const BeaconState = @import("fork_types").BeaconState;
const types = @import("consensus_types");
const Root = types.primitive.Root.Type;
const SignedBLSToExecutionChange = types.capella.SignedBLSToExecutionChange.Type;
const c = @import("constants");
const verifyBlsToExecutionChangeSignature = @import("../signature_sets/bls_to_execution_change.zig").verifyBlsToExecutionChangeSignature;
const Sha256 = std.crypto.hash.sha2.Sha256;

pub fn processBlsToExecutionChange(
    comptime fork: ForkSeq,
    config: *const BeaconConfig,
    state: *BeaconState(fork),
    signed_bls_to_execution_change: *const SignedBLSToExecutionChange,
    diag: ?*Diagnostics,
) !void {
    const address_change = signed_bls_to_execution_change.message;

    try isValidBlsToExecutionChange(fork, config, state, signed_bls_to_execution_change, true, diag);

    errdefer |err| Diagnostics.fallback(
        diag,
        err,
        "operation=update_withdrawal_credentials validator_index={d}",
        .{address_change.validator_index},
    );
    var new_withdrawal_credentials: Root = @as([32]u8, @splat(0));
    const validator_index = address_change.validator_index;
    var validators = try state.validators();
    var validator = try validators.get(@intCast(validator_index));
    new_withdrawal_credentials[0] = c.ETH1_ADDRESS_WITHDRAWAL_PREFIX;
    @memcpy(new_withdrawal_credentials[12..], &address_change.to_execution_address);

    // Set the new credentials back
    try validator.setValue("withdrawal_credentials", &new_withdrawal_credentials);
}

pub fn isValidBlsToExecutionChange(
    comptime fork: ForkSeq,
    config: *const BeaconConfig,
    state: *BeaconState(fork),
    signed_bls_to_execution_change: *const SignedBLSToExecutionChange,
    verify_signature: bool,
    diag: ?*Diagnostics,
) !void {
    const address_change = signed_bls_to_execution_change.message;
    const validator_index = address_change.validator_index;
    errdefer |err| Diagnostics.fallback(diag, err, "operation=validate_bls_to_execution_change validator_index={d}", .{validator_index});
    var validators = try state.validators();
    const validators_len = try validators.length();
    if (validator_index >= validators_len) {
        try Diagnostics.fail(
            diag,
            error.InvalidBlsToExecutionChange,
            "validator_index={d} validator_count={d}",
            .{ validator_index, validators_len },
        );
    }

    var validator = try validators.get(@intCast(validator_index));
    const withdrawal_credentials = try validator.getFieldRoot("withdrawal_credentials");
    if (withdrawal_credentials[0] != c.BLS_WITHDRAWAL_PREFIX) {
        try Diagnostics.fail(
            diag,
            error.InvalidWithdrawalCredentialsPrefix,
            "validator_index={d} expected=0x{x:0>2} actual=0x{x:0>2}",
            .{ validator_index, c.BLS_WITHDRAWAL_PREFIX, withdrawal_credentials[0] },
        );
    }

    var digest_credentials: Root = undefined;
    Sha256.hash(&address_change.from_bls_pubkey, &digest_credentials, .{});
    // Set the BLS_WITHDRAWAL_PREFIX on the digest_credentials for direct match
    digest_credentials[0] = c.BLS_WITHDRAWAL_PREFIX;
    if (!std.mem.eql(u8, withdrawal_credentials, &digest_credentials)) {
        try Diagnostics.fail(
            diag,
            error.InvalidWithdrawalCredentials,
            "validator_index={d} expected=0x{x} actual=0x{x}",
            .{ validator_index, withdrawal_credentials, &digest_credentials },
        );
    }

    if (verify_signature) {
        errdefer |err| Diagnostics.fallback(diag, err, "operation=verify_bls_to_execution_change validator_index={d}", .{validator_index});
        if (!try verifyBlsToExecutionChangeSignature(config, signed_bls_to_execution_change)) {
            try Diagnostics.fail(
                diag,
                error.InvalidBlsToExecutionChangeSignature,
                "validator_index={d}",
                .{validator_index},
            );
        }
    }
}
