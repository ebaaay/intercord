//! Run in a dedicated copy of the test binary. Linux reparents orphaned
//! descendants here even if Erlang started a new session for a Port.
use super::TESTS;
use std::{
    fs,
    io::{self, Read, Write},
    path::Path,
    process::{Child, Command, ExitStatus, Stdio},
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
fn pause(deadline: Instant) {
    let remaining = deadline.saturating_duration_since(Instant::now());
    thread::sleep(Duration::from_millis(20).min(remaining));
}

fn try_wait_until(child: &mut Child, deadline: Instant) -> io::Result<Option<ExitStatus>> {
    while Instant::now() < deadline {
        match child.try_wait() {
            Err(err) if err.kind() == io::ErrorKind::Interrupted => continue,
            result => return result,
        }
    }
    Ok(None)
}

const ESRCH: i32 = 3;

fn task_disappeared(err: &io::Error) -> bool {
    err.kind() == io::ErrorKind::NotFound || err.raw_os_error() == Some(ESRCH)
}

fn drain(deadline: Instant, force: bool) -> Result<bool, &'static str> {
    const EINTR: i32 = 4;
    const ECHILD: i32 = 10;
    const SIGKILL: i32 = 9;
    while Instant::now() < deadline {
        match reap(-1) {
            -1 => match io::Error::last_os_error().raw_os_error() {
                Some(ECHILD) => return Ok(true),
                Some(EINTR) => continue,
                _ => return Err("cannot reap supervisor descendants"),
            },
            n if n > 0 => continue,
            _ => {}
        }
        if force {
            // Orphans can belong to libtest's main thread. Repeat as each
            // generation exits and its children become ours.
            let tasks =
                fs::read_dir("/proc/self/task").map_err(|_| "cannot enumerate supervisor tasks")?;
            for task in tasks {
                let task = match task {
                    Ok(task) => task,
                    Err(err) if task_disappeared(&err) => continue,
                    Err(_) => return Err("cannot enumerate supervisor tasks"),
                };
                let children = match fs::read_to_string(task.path().join("children")) {
                    Ok(children) => children,
                    Err(err) if task_disappeared(&err) => continue,
                    Err(_) => return Err("cannot read supervisor task children"),
                };
                for pid in children
                    .split_whitespace()
                    .filter_map(|s| s.parse::<i32>().ok())
                {
                    if pid > 0 && reap(pid) == 0 {
                        // SAFETY: waitpid just confirmed a live direct child.
                        // This isolated runner has no other waiter, so even
                        // an exit cannot free the PID before we signal it.
                        if unsafe { kill(pid, SIGKILL) } == -1
                            && io::Error::last_os_error().raw_os_error() != Some(ESRCH)
                        {
                            return Err("cannot signal supervisor child");
                        }
                    }
                }
            }
        }
        pause(deadline);
    }
    Ok(false)
}

struct SupervisedChild {
    child: Child,
    cleanup_attempted: bool,
}

impl SupervisedChild {
    fn spawn(command: &mut Command) -> Self {
        Self {
            child: command.spawn().unwrap(),
            cleanup_attempted: false,
        }
    }

    fn stop_direct(&mut self, deadline: Instant) -> Result<bool, &'static str> {
        let try_wait = |child: &mut Child| {
            try_wait_until(child, deadline).map_err(|_| "cannot wait for direct child")
        };
        if try_wait(&mut self.child)?.is_some() {
            return Ok(true);
        }
        if Instant::now() >= deadline {
            return Ok(false);
        }
        match self.child.kill() {
            Ok(()) => {}
            Err(err) if err.raw_os_error() == Some(ESRCH) => {}
            Err(_) => return Err("cannot signal direct child"),
        }
        while Instant::now() < deadline {
            if try_wait(&mut self.child)?.is_some() {
                return Ok(true);
            }
            pause(deadline);
        }
        Ok(false)
    }

    fn drain(&mut self, timeout: Duration, force: bool) -> Result<bool, &'static str> {
        let deadline = Instant::now() + timeout;
        if force {
            // Do not restart the budget from Drop on a forced timeout or error.
            self.cleanup_attempted = true;
            if !self.stop_direct(deadline)? {
                return Ok(false);
            }
        }
        // The graceful caller already reaped the direct child with try_wait.
        // Only descendants remain; they share the same deadline.
        let drained = drain(deadline, force)?;
        self.cleanup_attempted |= drained;
        Ok(drained)
    }
}

impl Drop for SupervisedChild {
    fn drop(&mut self) {
        if !self.cleanup_attempted {
            let _ = self.drain(Duration::from_secs(3), true);
        }
    }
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
        .filter(|arg| arg != "--nocapture")
        .eq(["--ignored", "--exact", "desktop::supervisor::gateway"]));
    if mode == "client-harness" {
        let public_key = std::env::var_os("INTERCORD_HARNESS_ID_KEY").unwrap();
        return super::client_harness(Path::new(&public_key));
    }
    subreaper();
    if mode == "cleanup" {
        // Both processes ignore EOF. The grandchild enters a new session
        // before reporting readiness. Successful drain requires ECHILD.
        let mut leader = SupervisedChild::spawn(
            Command::new("sh")
                .args(["-c", "setsid sh -c 'echo spawned; exec sleep 60' & wait"])
                .stdout(io::stderr())
                .stdin(Stdio::null()),
        );
        let mut request = [0; 5];
        io::stdin().read_exact(&mut request).unwrap();
        assert!(
            leader
                .drain(Duration::from_secs(3), true)
                .expect("forced cleanup failed"),
            "forced cleanup timed out"
        );
        return;
    }
    assert_eq!(mode, "gateway");
    let mut child = SupervisedChild::spawn(
        Command::new("elixir")
            .args(["-pa", "_build/dev/lib/*/ebin"])
            .arg(Path::new(TESTS).join("gateway.exs"))
            .stdin(Stdio::piped())
            .stdout(io::stderr())
            .stderr(Stdio::null()),
    );
    let mut request = [0; 5];
    let stop = io::stdin().read_exact(&mut request).is_ok() && &request == b"stop\n";
    let mut input = child.child.stdin.take().unwrap();
    let sent = stop && input.write_all(b"stop\n").is_ok();
    drop(input);
    let deadline = Instant::now() + Duration::from_secs(8);
    while sent && Instant::now() < deadline {
        match try_wait_until(&mut child.child, deadline) {
            Ok(Some(status)) => {
                if child
                    .drain(Duration::from_secs(2), false)
                    .expect("gateway cleanup failed")
                {
                    assert!(status.success());
                    return;
                }
                break;
            }
            Ok(None) => pause(deadline),
            Err(_) => break,
        }
    }
    assert!(
        child
            .drain(Duration::from_secs(3), true)
            .expect("gateway cleanup failed"),
        "gateway cleanup timed out"
    );
    panic!("gateway required forced cleanup");
}
