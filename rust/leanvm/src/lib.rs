//! leanVM for Lodestar, from the one revision `Cargo.toml` pins: leanXMSS keys and signatures
//! (`xmss.rs`), as the C functions `src/xmss/root.zig` declares, and their aggregation into proofs
//! (`aggregate.rs`), as the C functions `src/leanvm/root.zig` declares. Those files state each
//! function's contract and are the only callers.

#![allow(clippy::missing_safety_doc)]

mod aggregate;
mod xmss;

use std::alloc::{GlobalAlloc, Layout};
use std::panic::{AssertUnwindSafe, catch_unwind};

unsafe extern "C" {
    fn lodestar_leanvm_alloc(size: usize, align: usize) -> *mut u8;
    fn lodestar_leanvm_free(ptr: *mut u8, size: usize, align: usize);
}

/// `src/leanvm/allocator.zig`, which says why leanVM gets its own. A binary without the `leanvm`
/// Zig module gets the fallback of `src/leanvm/allocator_fallback.zig`.
struct ZigAllocator;

unsafe impl GlobalAlloc for ZigAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        unsafe { lodestar_leanvm_alloc(layout.size(), layout.align()) }
    }

    unsafe fn dealloc(&self, ptr: *mut u8, layout: Layout) {
        unsafe { lodestar_leanvm_free(ptr, layout.size(), layout.align()) }
    }
}

#[global_allocator]
static ALLOCATOR: ZigAllocator = ZigAllocator;

/// leanVM panics instead of returning an error in a few places. A panic must not unwind into Zig,
/// where it would abort the process.
fn guard<T>(f: impl FnOnce() -> T) -> Option<T> {
    catch_unwind(AssertUnwindSafe(f)).ok()
}

/// An empty slice may come with any pointer.
unsafe fn slice<'a, T>(ptr: *const T, len: usize) -> &'a [T] {
    if len == 0 {
        return &[];
    }
    unsafe { std::slice::from_raw_parts(ptr, len) }
}

fn boxed<T>(value: T) -> *mut T {
    Box::into_raw(Box::new(value))
}
