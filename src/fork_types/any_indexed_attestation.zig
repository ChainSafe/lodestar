const ct = @import("consensus_types");

pub const AnyIndexedAttestation = union(enum) {
    phase0: *ct.phase0.IndexedAttestation.Type,
    electra: *ct.electra.IndexedAttestation.Type,
    gloas: *ct.gloas.IndexedAttestation.Type,

    /// Get the attestation data (shared layout across forks).
    pub fn attestationData(self: *const AnyIndexedAttestation) ct.phase0.AttestationData.Type {
        return switch (self.*) {
            inline else => |att| att.data,
        };
    }

    /// Get attesting indices as a slice (different max lengths per fork).
    pub fn attestingIndices(self: *const AnyIndexedAttestation) []const ct.primitive.ValidatorIndex.Type {
        return switch (self.*) {
            inline else => |att| att.attesting_indices.items,
        };
    }
};
