//! What a panic says and how it ends the process.
//!
//! The database driver starts its threads with its first use. If the system refuses
//! one of them, tokio panics, and on its way out it waits for those that did start.
//! They never end, so the process would wait forever without a word. A panic during
//! that start therefore ends the process at once. Any other one unwinds as usual:
//! an unfinished backup removes its files then.
use std::{
    io::{self, Write},
    panic, process,
    sync::atomic::{AtomicBool, Ordering::SeqCst},
    thread,
};

static STARTING: AtomicBool = AtomicBool::new(false);

/// The exit code of every Rust program that panics.
const PANICKED: i32 = 101;

/// Call this once, on the main thread, before anything else. A panic's own text may
/// hold private frames or database errors, which must not reach the parent's logs.
pub fn report_panics() {
    let main = thread::current().id();
    panic::set_hook(Box::new(move |panic| {
        // One in a command's thread ends the main thread as well.
        if thread::current().id() != main {
            return;
        }
        let starting = STARTING.load(SeqCst);
        let text = panic.payload_as_str().unwrap_or_default();
        let _ = writeln!(io::stderr(), "{}", explain(text, starting));
        if starting {
            process::exit(PANICKED);
        }
    }));
}

/// Run the first use of the driver.
pub(crate) fn while_starting<T>(start: impl FnOnce() -> T) -> T {
    STARTING.store(true, SeqCst);
    let started = start();
    STARTING.store(false, SeqCst);
    started
}

fn explain(panic: &str, starting: bool) -> String {
    // From tokio and from the standard library.
    let refused = ["OS can't spawn worker thread", "failed to spawn thread"]
        .iter()
        .any(|known| panic.starts_with(known));
    let why = if refused {
        "The system refused to start a thread. Look at the limits on processes and threads \
         (TasksMax of the service, ulimit -u) and at the free memory."
    } else {
        "The program stopped because of an internal error."
    };
    let before = if starting {
        " It had not reached the database yet, so nothing was changed there."
    } else {
        ""
    };
    format!("{why}{before}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn nothing_of_a_panic_is_repeated() {
        for starting in [false, true] {
            let said = explain("mongodb://intercord_app:secret@host", starting);
            assert!(said.contains("internal error") && !said.contains("secret"));
            assert_eq!(said.contains("nothing was changed"), starting);
        }
        for known in [
            "OS can't spawn worker thread: Resource temporarily unavailable (os error 11)",
            "failed to spawn thread: Os { code: 11 }",
        ] {
            assert!(explain(known, true).contains("TasksMax"));
        }
    }
}
