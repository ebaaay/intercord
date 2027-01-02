//! A system that refuses the program a thread while it starts.
use super::{fixture::OnTerminal, *};
use std::{
    os::unix::fs::{MetadataExt, PermissionsExt},
    process::Command,
    thread,
    time::{Duration, Instant},
};

const SAID: &str = "The system refused to start a thread.";

/// How many threads this user has now. The limit counts all of them together.
fn threads() -> u64 {
    let me = fs::metadata("/proc/self").unwrap().uid();
    let processes = fs::read_dir("/proc").unwrap().filter_map(Result::ok);
    processes
        .filter(|entry| entry.metadata().is_ok_and(|found| found.uid() == me))
        .filter_map(|entry| fs::read_to_string(entry.path().join("status")).ok())
        .filter_map(|status| {
            let count = status
                .lines()
                .find_map(|line| line.strip_prefix("Threads:"))?;
            count.trim().parse::<u64>().ok()
        })
        .sum()
}

/// The program with room for some of its threads only. It asks for far more than
/// that, so it does not matter that other tests start and end some meanwhile.
fn limited(fixture: &Fixture, arguments: &[&str]) -> OnTerminal {
    let mut program = Command::new("bash");
    let limited = r#"ulimit -u "$0" && exec "$@""#;
    program
        .args(["-c", limited, &(threads() + 150).to_string()])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .args(arguments)
        .env_clear()
        .env("PATH", "/usr/bin:/bin")
        .env("TOKIO_WORKER_THREADS", "1000");
    fixture.configure(&mut program);
    OnTerminal::spawn(program)
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn the_program_says_so_and_ends() {
    let fixture = Fixture::create();
    let uid = fs::metadata("/proc/self").unwrap().uid();
    assert_ne!(uid, 0, "the system never limits root, so use another user");
    let folder = fixture.dir.join("backups");
    fs::create_dir(&folder).unwrap();
    fs::set_permissions(&folder, fs::Permissions::from_mode(0o700)).unwrap();
    let folder = folder.to_str().unwrap();
    let saved = command(&fixture).args(["--backup", folder]).status();
    assert!(saved.unwrap().success());
    // And its lock, which begins with a full stop.
    let backups = || {
        let found = fs::read_dir(folder).unwrap();
        let mut found: Vec<_> = found.map(|entry| entry.unwrap().path()).collect();
        found.sort();
        found
    };
    let before = backups();
    let backup = before.last().unwrap().to_str().unwrap();
    let mut wrong = vec![];
    for arguments in [
        // As the gateway starts it.
        &[][..],
        &["--check"],
        &["--verify"],
        &["--upgrade"],
        &["--init", "--name", "Second", "--join", "open"],
        &["--owner-invite"],
        &["--backup", folder],
        &["--restore", backup],
        &["--remove-unfinished-restore", backup],
    ] {
        let mut program = limited(&fixture, arguments);
        let until = Instant::now() + Duration::from_secs(20);
        while program.child.try_wait().unwrap().is_none() {
            if Instant::now() > until {
                program.child.kill().unwrap();
                break;
            }
            thread::sleep(Duration::from_millis(20));
        }
        let output = program.finish();
        let said = String::from_utf8(output.stderr).unwrap();
        let well = output.status.code() == Some(101)
            && said.starts_with(SAID)
            && said.lines().count() == 1
            && output.stdout.is_empty();
        if !well {
            wrong.push(format!("{arguments:?}: {}: {said:?}", output.status));
        }
    }
    assert!(wrong.is_empty(), "{wrong:#?}");
    assert_eq!(backups(), before);
    // With its threads it works.
    check(&fixture, true);
}
