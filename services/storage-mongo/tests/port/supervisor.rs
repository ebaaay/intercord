//! Run in a dedicated copy of the test binary. Linux reparents orphaned
//! descendants here even if Erlang started a new session for a Port.
use super::TESTS;
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

unsafe extern "C" {
    fn prctl(option: i32, ...) -> i32;
    fn waitpid(pid: i32, status: *mut i32, options: i32) -> i32;
    fn kill(pid: i32, signal: i32) -> i32;
}

fn subreaper() {
    const PR_SET_CHILD_SUBREAPER: i32 = 36;
    // SAFETY: all four variadic arguments are unsigned longs, no pointers.
    assert_eq!(
        unsafe { prctl(PR_SET_CHILD_SUBREAPER, 1usize, 0usize, 0usize, 0usize) },
        0
    );
    fs::read_to_string("/proc/thread-self/children").unwrap();
}

fn reap(pid: i32) -> i32 {
    const WNOHANG: i32 = 1;
    // SAFETY: waitpid permits a null status pointer.
    unsafe { waitpid(pid, std::ptr::null_mut(), WNOHANG) }
}

fn drain(timeout: Duration, force: bool) -> bool {
    const ECHILD: i32 = 10;
    const SIGKILL: i32 = 9;
    let deadline = Instant::now() + timeout;
    while Instant::now() < deadline {
        match reap(-1) {
            -1 if io::Error::last_os_error().raw_os_error() == Some(ECHILD) => return true,
            n if n > 0 => continue,
            _ => {}
        }
        if force {
            // Orphans can belong to libtest's main thread. Repeat as each
            // generation exits and its children become ours.
            for task in fs::read_dir("/proc/self/task").unwrap().flatten() {
                let children = fs::read_to_string(task.path().join("children")).unwrap_or_default();
                for pid in children
                    .split_whitespace()
                    .filter_map(|s| s.parse::<i32>().ok())
                {
                    if pid > 0 && reap(pid) == 0 {
                        // SAFETY: waitpid just confirmed a live direct child.
                        // This isolated runner has no other waiter, so even
                        // an exit cannot free the PID before we signal it.
                        unsafe { kill(pid, SIGKILL) };
                    }
                }
            }
        }
        thread::sleep(Duration::from_millis(20));
    }
    false
}

#[test]
#[ignore = "private gateway supervisor invoked by desktop::two_members"]
fn gateway() {
    // Never become a process-wide subreaper in the ordinary Cargo runner.
    let mode = std::env::var("INTERCORD_TEST_RUNNER").unwrap_or_default();
    if mode.is_empty() {
        return;
    }
    assert!(std::env::args()
        .skip(1)
        .eq(["--ignored", "--exact", "desktop::supervisor::gateway"]));
    subreaper();
    if mode == "cleanup" {
        // Both processes ignore EOF. The grandchild enters a new session
        // before reporting readiness. Successful drain requires ECHILD.
        let _leader = Command::new("sh")
            .args(["-c", "setsid sh -c 'echo spawned; exec sleep 60' & wait"])
            .stdout(io::stderr())
            .stdin(Stdio::null())
            .spawn()
            .unwrap();
        let mut request = [0; 5];
        io::stdin().read_exact(&mut request).unwrap();
        assert!(drain(Duration::from_secs(3), true));
        return;
    }
    assert_eq!(mode, "gateway");
    let mut child = Command::new("elixir")
        .args(["-pa", "_build/dev/lib/*/ebin"])
        .arg(Path::new(TESTS).join("gateway.exs"))
        .stdin(Stdio::piped())
        .stdout(io::stderr())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();

    let mut request = [0; 5];
    let stop = io::stdin().read_exact(&mut request).is_ok() && &request == b"stop\n";
    let mut input = child.stdin.take().unwrap();
    let sent = stop && input.write_all(b"stop\n").is_ok();
    drop(input);
    let deadline = Instant::now() + Duration::from_secs(8);
    while sent && Instant::now() < deadline {
        match child.try_wait() {
            Ok(Some(status)) => {
                if drain(Duration::from_secs(2), false) {
                    assert!(status.success());
                    return;
                }
                break;
            }
            Ok(None) => thread::sleep(Duration::from_millis(20)),
            Err(_) => break,
        }
    }
    assert!(
        drain(Duration::from_secs(3), true),
        "gateway cleanup timed out"
    );
    panic!("gateway required forced cleanup");
}
