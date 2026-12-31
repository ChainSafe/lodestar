// The leanXMSS verifier that ethereum/eth-xmss-vrf proves equivalent to the specification,
// unchanged apart from its symbol names. The proven file defines memcpy, memset and memcmp as
// byte loops; without the renames they would replace libc's in the whole fuzz binary.
#define xmss_verify eth_xmss_proven_verify
#define memcpy eth_xmss_proven_memcpy
#define memset eth_xmss_proven_memset
#define memcmp eth_xmss_proven_memcmp

#if defined(__x86_64__)
#include "xmss-verify-x86_64.s"
#elif defined(__aarch64__)
#include "xmss-verify-aarch64.s"
#else
#error "the proven leanXMSS verifier exists for x86_64 and aarch64 only"
#endif
