//! Opt-in Linux integration. Only fixed control messages cross the pipes.
//! In particular, Node never receives the Mongo URI or worker environment.
use super::{persisted, Fixture};
use std::{
    env,
    io::{Read, Write},
    net::TcpListener,
    os::{fd::OwnedFd, unix::net::UnixStream},
    path::Path,
    process::{Child, Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const ROOT: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/../..");
const TESTS: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port");

struct Service {
    child: Child,
    output: UnixStream,
}

impl Service {
    fn start(mut command: Command, home: &Path) -> Self {
        let (output, writer) = UnixStream::pair().unwrap();
        let child = command
            .env("PATH", env::var_os("PATH").unwrap())
            .env("HOME", home)
            .env("LANG", "C.UTF-8")
            .stdin(Stdio::piped())
            .stdout(OwnedFd::from(writer))
            .stderr(Stdio::null())
            .spawn()
            .expect("service startup failed");
        Self { child, output }
    }

    fn send(&mut self, line: &str) {
        writeln!(self.child.stdin.as_mut().unwrap(), "{line}").expect("control pipe failed");
    }

    fn expect(&mut self, message: &str, seconds: u64) {
        let deadline = Instant::now() + Duration::from_secs(seconds);
        for expected in message.bytes() {
            let remaining = deadline.saturating_duration_since(Instant::now());
            let mut byte = [0];
            assert!(
                !remaining.is_zero()
                    && self.output.set_read_timeout(Some(remaining)).is_ok()
                    && self.output.read_exact(&mut byte).is_ok()
                    && byte[0] == expected,
                "failed phase: {}",
                message.trim()
            );
        }
    }

    fn shutdown(&mut self) -> bool {
        if let Some(mut input) = self.child.stdin.take() {
            let _ = input.write_all(b"stop\n");
        }
        let deadline = Instant::now() + Duration::from_secs(15);
        while Instant::now() < deadline {
            match self.child.try_wait() {
                Ok(Some(status)) => return status.success(),
                Ok(None) => thread::sleep(Duration::from_millis(50)),
                Err(_) => break,
            }
        }
        false
    }

    fn finish(mut self) {
        assert!(self.shutdown(), "service shutdown failed");
    }
}

impl Drop for Service {
    fn drop(&mut self) {
        // Also on panic or a hung runner. Killing BEAM closes the worker's
        // only input pipe. Never signal processes by name or a borrowed PID.
        if self.child.stdin.is_some() && self.shutdown() {
            return;
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn phase(host: &Fixture, desktop: &mut Service, name: &str) {
    let port = TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let mut cmd = Command::new("elixir");
    cmd.env_clear()
        .current_dir(ROOT)
        .args(["-pa", "_build/dev/lib/*/ebin"])
        .arg(Path::new(TESTS).join("gateway.exs"))
        .env("PORT", port.to_string())
        .env("ERL_CRASH_DUMP", "/dev/null")
        .env("INTERCORD_MEMBERSHIP", "1")
        .env(
            "INTERCORD_MEMBER_STORE",
            env!("CARGO_BIN_EXE_intercord-mongo"),
        )
        .env("INTERCORD_ID_ISSUER", "https://id.intercord.test")
        .env("INTERCORD_ID_PUBLIC_KEY_FILE", host.dir.join("public"))
        .env("INTERCORD_MEMBER_KEY_FILE", host.dir.join("admission"));
    host.configure(&mut cmd);
    let mut gateway = Service::start(cmd, &host.dir);
    gateway.expect("ready\n", 30);
    desktop.send(&format!("{name} {port}"));
    desktop.expect("discovery\n", 30);
    desktop.expect(&format!("{name}\n"), 150);
    gateway.finish();
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node desktop fixtures"]
fn two_members() {
    let mut host = Fixture::create();
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(TESTS).join("desktop.mjs"));
    let mut desktop = Service::start(cmd, &host.dir);
    desktop.expect("issuer\n", 20);
    phase(&host, &mut desktop, "before");
    persisted(&host.database(), 2);
    host.stop();
    host.start();
    persisted(&host.database(), 2); // waits for writable primary and checks recovery
    phase(&host, &mut desktop, "after");
    // Bob posts once more after Alice signs out. Neither member rejoins.
    persisted(&host.database(), 3);
    desktop.finish();
}
