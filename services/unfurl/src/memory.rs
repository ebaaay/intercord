//! Counts the memory one test thread holds, so tests can check a peak.
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
};

struct Counting;

#[global_allocator]
static ALLOCATOR: Counting = Counting;

thread_local! {
    static HELD: Cell<isize> = const { Cell::new(0) };
    static PEAK: Cell<isize> = const { Cell::new(0) };
}

fn count(change: isize) {
    let held = HELD.get() + change;
    HELD.set(held);
    PEAK.set(PEAK.get().max(held));
}

// SAFETY: hands every call to the system allocator unchanged. Growing a buffer uses the default
// `realloc`, which holds the old and the new one for a moment and is counted that way.
unsafe impl GlobalAlloc for Counting {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size() as isize);
        unsafe { System.alloc(layout) }
    }

    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        count(-(layout.size() as isize));
        unsafe { System.dealloc(pointer, layout) }
    }
}

/// The most bytes this thread held during `run`, beyond what it already had.
pub fn peak(run: impl FnOnce()) -> usize {
    let before = HELD.get();
    PEAK.set(before);
    run();
    (PEAK.get() - before) as usize
}

#[test]
fn counts_the_peak_and_not_the_sum() {
    let used = peak(|| {
        for _ in 0..3 {
            drop(std::hint::black_box(vec![0u8; 1 << 20]));
        }
    });
    assert!((1 << 20..1 << 21).contains(&used), "{used}");
}
