//! Shared parser for `TransitionOpts` from a JS options object.
//!
//! This file is intentionally not registered with `root.zig` as a module export —
//! its `pub fn` should be visible to other napi files but never auto-exposed to JS.
//! (zapi tries to export every pub fn in modules listed in `root.zig`, which would
//! fail here because `TransitionOpts` isn't a JS-convertible return type.)

const std = @import("std");
const js = @import("zapi:zapi").js;
const napi = @import("zapi:zapi").napi;
const st = @import("state_transition");

/// Parse a JS options object into Zig's `TransitionOpts`.
///
/// Recognized fields:
/// - `verifyStateRoot`, `verifyProposer`, `verifySignatures`: bool
/// - `dontTransferCache`: bool (negated to set `transfer_cache`)
/// - `executionPayloadStatus`: "valid" | "invalid" | "preMerge"
/// - `dataAvailabilityStatus`: "Available" | "PreData" | "OutOfRange" | "NotRequired"
/// - `source`: "block" | "regen" | "get_historical_state"
///
/// Throws `error.InvalidExecutionPayloadStatus`, `error.InvalidDataAvailabilityStatus`,
/// or `error.InvalidProcessBlockSource` for unknown enum strings.
///
/// TODO(bing): rename `dontTransferCache` → `transferCache` to drop the double negation.
pub fn parseOptions(options: ?js.Value, diag: ?*st.Diagnostics) !st.TransitionOpts {
    var transition_opts: st.TransitionOpts = .{ .diagnostics = diag };

    if (options) |value| {
        const raw = value.toValue();
        if (try raw.typeof() == .object) {
            if (try raw.hasNamedProperty("verifyStateRoot")) {
                transition_opts.verify_state_root = try (try raw.getNamedProperty("verifyStateRoot")).getValueBool();
            }
            if (try raw.hasNamedProperty("verifyProposer")) {
                transition_opts.verify_proposer = try (try raw.getNamedProperty("verifyProposer")).getValueBool();
            }
            if (try raw.hasNamedProperty("verifySignatures")) {
                transition_opts.verify_signatures = try (try raw.getNamedProperty("verifySignatures")).getValueBool();
            }
            if (try raw.hasNamedProperty("dontTransferCache")) {
                transition_opts.transfer_cache = !(try (try raw.getNamedProperty("dontTransferCache")).getValueBool());
            }
            if (try raw.hasNamedProperty("executionPayloadStatus")) {
                var buf: [16]u8 = undefined;
                const status_str = try (try raw.getNamedProperty("executionPayloadStatus")).getValueStringUtf8(&buf);
                transition_opts.block_external_data.execution_payload_status =
                    if (std.mem.eql(u8, status_str, "valid"))
                        .valid
                    else if (std.mem.eql(u8, status_str, "invalid"))
                        .invalid
                    else if (std.mem.eql(u8, status_str, "preMerge"))
                        .pre_merge
                    else
                        try st.Diagnostics.fail(
                            diag,
                            error.InvalidExecutionPayloadStatus,
                            "executionPayloadStatus expected=valid|invalid|preMerge actual=\"{f}\"",
                            .{std.zig.fmtString(status_str)},
                        );
            }
            if (try raw.hasNamedProperty("dataAvailabilityStatus")) {
                var buf: [16]u8 = undefined;
                const da_str = try (try raw.getNamedProperty("dataAvailabilityStatus")).getValueStringUtf8(&buf);
                transition_opts.block_external_data.data_availability_status =
                    if (std.mem.eql(u8, da_str, "Available"))
                        .available
                    else if (std.mem.eql(u8, da_str, "PreData"))
                        .pre_data
                    else if (std.mem.eql(u8, da_str, "OutOfRange"))
                        .out_of_range
                    else if (std.mem.eql(u8, da_str, "NotRequired"))
                        .not_required
                    else
                        try st.Diagnostics.fail(
                            diag,
                            error.InvalidDataAvailabilityStatus,
                            "dataAvailabilityStatus expected=Available|PreData|OutOfRange|NotRequired actual=\"{f}\"",
                            .{std.zig.fmtString(da_str)},
                        );
            }
            if (try raw.hasNamedProperty("source")) {
                var buf: [32]u8 = undefined;
                const source_str = try (try raw.getNamedProperty("source")).getValueStringUtf8(&buf);
                transition_opts.source =
                    if (std.mem.eql(u8, source_str, "block"))
                        .block
                    else if (std.mem.eql(u8, source_str, "regen"))
                        .regen
                    else if (std.mem.eql(u8, source_str, "get_historical_state"))
                        .get_historical_state
                    else
                        try st.Diagnostics.fail(
                            diag,
                            error.InvalidProcessBlockSource,
                            "source expected=block|regen|get_historical_state actual=\"{f}\"",
                            .{std.zig.fmtString(source_str)},
                        );
            }
        }
    }
    return transition_opts;
}

/// The object `options.attestationSignatureStats` that `writeAttestationSignatureStats` fills, or null if
/// absent or undefined. JS owns it: native code writes its fields during the call and keeps no reference.
///
/// Throws `error.InvalidAttestationSignatureStats` for any other value than an object.
pub fn attestationSignatureStatsTarget(options: ?js.Value, diag: ?*st.Diagnostics) !?napi.Value {
    const raw = (options orelse return null).toValue();
    if (try raw.typeof() != .object or !try raw.hasNamedProperty("attestationSignatureStats")) return null;
    const target = try raw.getNamedProperty("attestationSignatureStats");
    const value_type = try target.typeof();
    if (value_type == .undefined) return null;
    if (value_type != .object) try st.Diagnostics.fail(
        diag,
        error.InvalidAttestationSignatureStats,
        "attestationSignatureStats expected=object actual={s}",
        .{std.enums.tagName(napi.value_types.ValueType, value_type) orelse "unknown"},
    );
    return target;
}

/// Writes `stats` to `target` as the `AttestationSignatureStats` of `index.d.ts`: counts as numbers and
/// each clock reading as an object of bigint nanoseconds, or null if not taken.
pub fn writeAttestationSignatureStats(target: napi.Value, stats: *const st.AttestationSignatureStats) !void {
    std.debug.assert(stats.fresh_verifications <= stats.input_signatures);
    std.debug.assert(stats.finished == null or stats.started != null);
    const env = js.env();
    try target.setNamedProperty("inputSignatures", try env.createInt64(@intCast(stats.input_signatures)));
    try target.setNamedProperty("freshVerifications", try env.createInt64(@intCast(stats.fresh_verifications)));
    inline for (.{ "started", "finished" }, .{ stats.started, stats.finished }) |name, point| {
        const value = if (point) |p| blk: {
            const object = try env.createObject();
            try object.setNamedProperty("wallNs", try env.createBigintInt64(p.wall_ns));
            try object.setNamedProperty("monotonicNs", try env.createBigintInt64(p.monotonic_ns));
            break :blk object;
        } else try env.getNull();
        try target.setNamedProperty(name, value);
    }
}
