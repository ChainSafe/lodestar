# Using the leanXMSS signer

These Zig APIs implement leanXMSS v0.2. Upstream advises against production use
while the scheme is under audit. Lodestar's validator client does not use them.

## Provision a key

1. Generate a fresh, uniformly random 32-byte seed for each key. Keep the seed,
   the key size (`log_leaves`) and a trusted copy of the public key. Changing the
   key size requires a new seed.
2. Build the tree with [`SigningTree.generate`](../lean_xmss/SigningTree.zig).
   Pass `.{}` for in-memory generation or use a checkpoint for long runs.
3. Use a private directory on a local filesystem that supports directory locking,
   atomic replacement, exclusive directory rename and directory sync. Call
   [`create`](root.zig) only for a key that has never signed. For a key that
   has already signed, import its complete leaf history instead.
4. Call `installTreeCache`, then [`Signer.open`](Signer.zig). On restart, call
   `Signer.open` directly.

Use one signer for every signature under the key, including registration.
Apply consensus slashing protection separately. The signer reserves up to
1,024 leaves at a time. Closing or crashing forfeits any unused leaves in the
current reservation. Never retry a signature by choosing a leaf yourself.

The signer copies the seed on open. Clear the caller's working copy once
`open` returns. Stop new calls and wait for outstanding calls before `deinit`,
which wipes the signer's copy. Protect process memory, swap and crash dumps.
Clearing explicit buffers cannot guarantee erasure of compiler temporaries.

## Resume key generation

Give each key a private, trusted working directory separate from the signer
directory. Keep the seed and key size across restarts.

```zig
var tree = try xmss.SigningTree.generate(allocator, io, &seed, log_leaves, .{
    .checkpoint_dir = work_dir,
    .progress = progress,
});
defer tree.deinit(allocator);
```

After interruption, repeat the same call. The generator locks `checkpoint`
for the duration of the call and saves up to 1,024 subtree roots per record.
It recomputes incomplete or damaged records. Checksums detect accidental
corruption. Anyone who can replace the records and their checksums can
change the resulting public key.

If the header does not match, check the seed, key size and directory before
retrying. You can always regenerate in an empty working directory. Remove
the working directory once you have saved the public key and successfully
installed the tree cache. Keep the signer's leaf history.

## Recovery and migration

- If `create` fails during sync, the key directory may already exist. Resolve
  the storage issue and inspect the history with `exportLeafHistory`. Never
  delete a key directory to retry creation.
- If `tree` is missing or damaged, stop the signer. Rebuild with the original
  seed and size, check the public key, then call `installTreeCache`. Keep
  `state` intact.
- If `state` is missing, corrupt or stale, stop signing. The seed cannot
  recover reservations. Resume only with a complete, current history. An
  older copy can pass the checksum.
- After an I/O error during signing, close the signer, resolve the storage
  fault and reopen. A failed save may already have replaced `state`.
- To move a key, stop the source signer before `exportLeafHistory`. Check the
  key and chain, then call `importLeafHistory` on the destination. Install
  the cache and open only after import succeeds. If import fails, retry
  with the same history. Keep the source stopped.
  To switch back, first stop the destination and merge its latest history
  into the source.
