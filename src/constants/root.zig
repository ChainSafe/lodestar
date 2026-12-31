const std = @import("std");
pub const FAR_FUTURE_EPOCH = std.math.maxInt(u64);
pub const BASE_REWARDS_PER_EPOCH = 4;
pub const DEPOSIT_CONTRACT_TREE_DEPTH = std.math.pow(usize, 2, 5); // 32
pub const JUSTIFICATION_BITS_LENGTH = 4;
pub const ZERO_HASH = @as([32]u8, @splat(0));
pub const GENESIS_SLOT = 0;
pub const ETH_TO_GWEI: u64 = 1_000_000_000;

// Withdrawal prefixes
// Since the prefixes are just 1 byte, we define and use them as number
pub const BLS_WITHDRAWAL_PREFIX = 0;
pub const ETH1_ADDRESS_WITHDRAWAL_PREFIX = 1;
pub const COMPOUNDING_WITHDRAWAL_PREFIX = 2;
pub const BUILDER_WITHDRAWAL_PREFIX = 0xb0;

// Domain types

pub const DOMAIN_BEACON_PROPOSER = [_]u8{ 0, 0, 0, 0 };
pub const DOMAIN_BEACON_ATTESTER = [_]u8{ 1, 0, 0, 0 };
pub const DOMAIN_RANDAO = [_]u8{ 2, 0, 0, 0 };
pub const DOMAIN_DEPOSIT = [_]u8{ 3, 0, 0, 0 };
pub const DOMAIN_VOLUNTARY_EXIT = [_]u8{ 4, 0, 0, 0 };
pub const DOMAIN_SELECTION_PROOF = [_]u8{ 5, 0, 0, 0 };
pub const DOMAIN_AGGREGATE_AND_PROOF = [_]u8{ 6, 0, 0, 0 };
pub const DOMAIN_SYNC_COMMITTEE = [_]u8{ 7, 0, 0, 0 };
pub const DOMAIN_SYNC_COMMITTEE_SELECTION_PROOF = [_]u8{ 8, 0, 0, 0 };
pub const DOMAIN_CONTRIBUTION_AND_PROOF = [_]u8{ 9, 0, 0, 0 };
pub const DOMAIN_BLS_TO_EXECUTION_CHANGE = [_]u8{ 10, 0, 0, 0 };

// Gloas domains
pub const DOMAIN_BEACON_BUILDER = [_]u8{ 11, 0, 0, 0 }; // 0x0B000000
pub const DOMAIN_BUILDER_DEPOSIT = [_]u8{ 14, 0, 0, 0 }; // 0x0E000000
pub const DOMAIN_PTC_ATTESTER = [_]u8{ 12, 0, 0, 0 }; // 0x0C000000
pub const DOMAIN_PROPOSER_PREFERENCES = [_]u8{ 13, 0, 0, 0 }; // 0x0D000000

// Izar domains
pub const DOMAIN_ORBIT = [_]u8{ 18, 0, 0, 0 }; // 0x12000000

// Application specific domains

pub const DOMAIN_APPLICATION_MASK = [_]u8{ 0, 0, 0, 1 };
pub const DOMAIN_APPLICATION_BUILDER = [_]u8{ 0, 0, 0, 1 };

// need to be updated when new domain is added
pub const ALL_DOMAINS = [_][4]u8{ DOMAIN_BEACON_PROPOSER, DOMAIN_BEACON_ATTESTER, DOMAIN_RANDAO, DOMAIN_DEPOSIT, DOMAIN_VOLUNTARY_EXIT, DOMAIN_SELECTION_PROOF, DOMAIN_AGGREGATE_AND_PROOF, DOMAIN_SYNC_COMMITTEE, DOMAIN_SYNC_COMMITTEE_SELECTION_PROOF, DOMAIN_CONTRIBUTION_AND_PROOF, DOMAIN_BLS_TO_EXECUTION_CHANGE, DOMAIN_BEACON_BUILDER, DOMAIN_PTC_ATTESTER, DOMAIN_PROPOSER_PREFERENCES, DOMAIN_BUILDER_DEPOSIT, DOMAIN_ORBIT, DOMAIN_APPLICATION_MASK };

// Gloas misc

pub const PAYLOAD_BUILDER_VERSION: u8 = 0;
pub const FINALIZED_ROOT_GINDEX_GLOAS = 735;
pub const CURRENT_SYNC_COMMITTEE_GINDEX_GLOAS = 2945;
pub const NEXT_SYNC_COMMITTEE_GINDEX_GLOAS = 2946;
pub const BUILDER_INDEX_FLAG: u64 = 1 << 40; // 2**40
pub const BUILDER_INDEX_SELF_BUILD: u64 = std.math.maxInt(u64);
/// Reserved for withdrawals that refund legacy deposits. This builder has no registry entry and no balance
pub const BUILDER_INDEX_DEPOSIT_REFUND: u64 = BUILDER_INDEX_FLAG - 1;
pub const BUILDER_PAYMENT_THRESHOLD_NUMERATOR = 6;
pub const BUILDER_PAYMENT_THRESHOLD_DENOMINATOR = 10;

// Participation flag indices

pub const TIMELY_SOURCE_FLAG_INDEX = 0;
pub const TIMELY_TARGET_FLAG_INDEX = 1;
pub const TIMELY_HEAD_FLAG_INDEX = 2;

// Incentivization weights

pub const TIMELY_SOURCE_WEIGHT = 14;
pub const TIMELY_TARGET_WEIGHT = 26;
pub const TIMELY_HEAD_WEIGHT = 14;
pub const SYNC_REWARD_WEIGHT = 2;
pub const PROPOSER_WEIGHT = 8;
pub const WEIGHT_DENOMINATOR = 64;

// altair misc

pub const PARTICIPATION_FLAG_WEIGHTS = [_]u8{ TIMELY_SOURCE_WEIGHT, TIMELY_TARGET_WEIGHT, TIMELY_HEAD_WEIGHT };

// izar: without sync committees, SYNC_REWARD_WEIGHT moves to the source and head flags

pub const TIMELY_SOURCE_WEIGHT_IZAR = 15;
pub const TIMELY_HEAD_WEIGHT_IZAR = 15;
pub const PARTICIPATION_FLAG_WEIGHTS_IZAR = [_]u8{ TIMELY_SOURCE_WEIGHT_IZAR, TIMELY_TARGET_WEIGHT, TIMELY_HEAD_WEIGHT_IZAR };

// phase0 validator

pub const TARGET_AGGREGATORS_PER_COMMITTEE = 16;
/// Rationale: https://github.com/ethereum/consensus-specs/blob/v1.1.10/specs/phase0/p2p-interface.md#why-are-there-attestation_subnet_count-attestation-subnets
pub const ATTESTATION_SUBNET_COUNT = 64;
pub const SUBNETS_PER_NODE = 2;
pub const NODE_ID_BITS = 256;
pub const ATTESTATION_SUBNET_PREFIX_BITS = std.math.log2_int(usize, ATTESTATION_SUBNET_COUNT);
pub const EPOCHS_PER_SUBNET_SUBSCRIPTION = 256;

// altair validator

pub const TARGET_AGGREGATORS_PER_SYNC_SUBCOMMITTEE = 16;
pub const SYNC_COMMITTEE_SUBNET_COUNT = 4;

pub const MAX_REQUEST_BLOCKS = std.math.pow(usize, 2, 10);
pub const MAX_REQUEST_BLOCKS_DENEB = std.math.pow(usize, 2, 7);
pub const MAX_REQUEST_PAYLOADS = 128;

// Lightclient pre-computed
pub const FINALIZED_ROOT_GINDEX = 105;
pub const NEXT_SYNC_COMMITTEE_GINDEX = 55;
pub const MAX_REQUEST_LIGHT_CLIENT_UPDATES = 128;

pub const SAFE_SLOTS_TO_IMPORT_OPTIMISTICALLY = 128;

// EIP-4844: Crypto const
pub const BYTES_PER_FIELD_ELEMENT = 32;
pub const BLOB_TX_TYPE = 0x03;
pub const VERSIONED_HASH_VERSION_KZG = 0x01;

// Electra Misc
pub const UNSET_DEPOSIT_REQUESTS_START_INDEX = std.math.maxInt(u64);
pub const FULL_EXIT_REQUEST_AMOUNT = 0;
pub const FINALIZED_ROOT_GINDEX_ELECTRA = 169;
pub const NEXT_SYNC_COMMITTEE_GINDEX_ELECTRA = 87;
pub const DEPOSIT_REQUEST_TYPE = 0x00;
pub const WITHDRAWAL_REQUEST_TYPE = 0x01;
pub const CONSOLIDATION_REQUEST_TYPE = 0x02;
pub const BUILDER_DEPOSIT_REQUEST_TYPE = 0x03;
pub const BUILDER_EXIT_REQUEST_TYPE = 0x04;
pub const VALIDATOR_PQ_REGISTRATION_REQUEST_TYPE = 0x05;
pub const BUILDER_PQ_REGISTRATION_REQUEST_TYPE = 0x06;
/// The value that `BUILDER_DEPOSIT_REQUEST_TYPE` has before Izar
pub const LEGACY_BUILDER_DEPOSIT_REQUEST_TYPE = 0x03;
pub const VALIDATOR_DEPOSIT_REQUEST_TYPE = 0x07;
pub const BUILDER_DEPOSIT_REQUEST_TYPE_IZAR = 0x08;

pub const BLS_VALIDATOR_VERSION: u8 = 0;
pub const ETH1_VALIDATOR_VERSION: u8 = 1;
pub const COMPOUNDING_VALIDATOR_VERSION: u8 = 2;
pub const PQ_VALIDATOR_VERSION: u8 = 3;

// Izar misc

/// leanXMSS sizes: a public key, the message it signs (a signing root padded with zero bytes) and a signature
pub const XMSS_PUBKEY_SIZE = 40;
pub const XMSS_MESSAGE_SIZE = 40;
pub const XMSS_SIGNATURE_SIZE = 2264;
/// A secret, leaf or node of a VRF tree
pub const VRF_VALUE_SIZE = 40;
pub const VRF_TREE_DEPTH = 32;
/// Deposits and execution layer requests name an XMSS key in a 48-byte field after this many zero bytes
pub const XMSS_DEPOSIT_PREFIX_LENGTH = 48 - XMSS_PUBKEY_SIZE;
pub const VRF_LEAF_DOMAIN = "VRF_LEAF";

pub const CURRENT_SYNC_COMMITTEE_GINDEX = 54;
pub const EXECUTION_PAYLOAD_GINDEX = 25;
pub const CURRENT_SYNC_COMMITTEE_GINDEX_ELECTRA = 86;

pub const G2_POINT_AT_INFINITY: [96]u8 = [_]u8{0xc0} ++ @as([95]u8, @splat(0));
