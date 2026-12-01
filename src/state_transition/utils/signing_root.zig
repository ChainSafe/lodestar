const Domain = types.primitive.Domain.Type;
const Root = types.primitive.Root.Type;
const types = @import("consensus_types");
const AnyBeaconBlock = @import("fork_types").AnyBeaconBlock;

const SigningData = types.phase0.SigningData.Type;

/// Return the signing root of an object by calculating the root of the object-domain tree.
pub fn computeSigningRoot(comptime T: type, ssz_object: *const T.Type, domain: *const Domain, out: *[32]u8) !void {
    var object_root: Root = undefined;
    try T.value.hashTreeRoot(ssz_object, &object_root);
    const domain_wrapped_object: SigningData = .{
        .object_root = object_root,
        .domain = domain.*,
    };

    try types.phase0.SigningData.value.hashTreeRoot(&domain_wrapped_object, out);
}

pub fn computeBlockSigningRoot(block: AnyBeaconBlock, domain: *const Domain, out: *[32]u8) !void {
    var object_root: Root = undefined;
    try block.hashTreeRoot(&object_root);
    const domain_wrapped_object: SigningData = .{
        .object_root = object_root,
        .domain = domain.*,
    };
    try types.phase0.SigningData.value.hashTreeRoot(&domain_wrapped_object, out);
}
