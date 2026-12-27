//! The real program with its real Unix socket.
#![cfg(target_os = "linux")]

mod support;

use std::fs::{self, Permissions};
use std::io::Read;
use std::net::UdpSocket;
use std::os::unix::fs::PermissionsExt;
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::Duration;

use data_encoding::BASE64URL_NOPAD;
use intercord_sfu::server::listen;
use serde_json::json;
use support::*;

struct Directory(PathBuf);

impl Directory {
    fn new(name: &str, mode: u32) -> Self {
        let path = std::env::temp_dir().join(format!("sfu-{name}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&path);
        fs::create_dir(&path).unwrap();
        fs::set_permissions(&path, Permissions::from_mode(mode)).unwrap();
        Self(path)
    }
}

impl Drop for Directory {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

fn mode(path: &Path) -> u32 {
    fs::metadata(path).unwrap().permissions().mode() & 0o777
}

#[test]
fn the_control_socket_is_for_its_owner_and_group_only() {
    let private = Directory::new("private", 0o750);
    let socket = private.0.join("control.sock");
    drop(listen(&socket).unwrap());
    assert_eq!(mode(&socket), 0o660);
    // A stale socket is replaced, anything else is left alone.
    drop(listen(&socket).unwrap());
    let file = private.0.join("file");
    fs::write(&file, "keep").unwrap();
    assert!(listen(&file).is_err());
    assert_eq!(fs::read_to_string(&file).unwrap(), "keep");

    for open in [0o770, 0o751, 0o755, 0o777] {
        let shared = Directory::new("shared", open);
        assert!(listen(&shared.0.join("control.sock")).is_err());
    }
}

struct Program(Child);

impl Drop for Program {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

fn start(config: &Path) -> Program {
    let child = Command::new(env!("CARGO_BIN_EXE_intercord-sfu"))
        .arg("--same-user-for-tests")
        .arg(config)
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .spawn();
    Program(child.unwrap())
}

/// Start the program and connect, as the gateway user `uid`.
fn run(directory: &Directory, uid: u32) -> (Program, Stream, String) {
    let socket = directory.0.join("control.sock");
    let port = {
        let free = UdpSocket::bind("127.0.0.1:0").unwrap();
        free.local_addr().unwrap().port()
    };
    let key = BASE64URL_NOPAD.encode(signer().verifying_key().as_bytes());
    let config = json!({
        "version": 1, "socket": socket, "gateway_uid": uid,
        "media": format!("127.0.0.1:{port}"), "relay": "127.0.0.1",
        "communities": [{"origin": ORIGIN, "community": "one", "public_key": key}]
    });
    let path = directory.0.join("config.json");
    fs::write(&path, config.to_string()).unwrap();
    let program = start(&path);
    let stream = (0..200).find_map(|_| {
        std::thread::sleep(Duration::from_millis(25));
        Stream::connect(&socket).ok()
    });
    (program, stream.expect("the program opens its socket"), key)
}

#[test]
fn another_user_is_turned_away() {
    let directory = Directory::new("stranger", 0o750);
    let (mut program, mut stream, _) = run(&directory, uid() + 1);
    stream
        .set_read_timeout(Some(Duration::from_secs(5)))
        .unwrap();
    assert_eq!(stream.read(&mut [0; 64]).unwrap(), 0);
    program.0.kill().unwrap();
    let mut log = String::new();
    let mut errors = program.0.stderr.take().unwrap();
    errors.read_to_string(&mut log).unwrap();
    assert!(log.contains("refused a connection from another user"));
    assert!(!log.contains("the gateway connected"));
}

#[test]
fn the_program_serves_a_call_and_logs_nothing_private() {
    let directory = Directory::new("program", 0o750);
    let (mut program, stream, key) = run(&directory, uid());
    let mut gateway = Gateway::new(stream);
    gateway.sync("one", &json!([]));
    let good = claims("one", "voice", "publish");
    let (mut first, offer) = Client::new(1, true);
    first.accept(&gateway.open(&good, &offer));
    first.talking = true;
    let mut clients = [first, join(&mut gateway, 2, "one", "voice")];
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "audio", |_, c| {
        c[0].count(2) >= 20 && c[1].count(1) >= 20
    });
    let mut forged = good.clone();
    forged["audience"] = json!("other");
    assert_eq!(gateway.open(&forged, &offer)["code"], "grant");
    gateway.close(&clients[0]);
    gateway.send(br#"{"version":1,"id":1,"type":"secret-type"}"#);
    assert!(gateway.is_dropped());

    program.0.kill().unwrap();
    let mut log = String::new();
    let (mut errors, mut output) = (program.0.stderr.take(), program.0.stdout.take());
    errors.as_mut().unwrap().read_to_string(&mut log).unwrap();
    output.as_mut().unwrap().read_to_string(&mut log).unwrap();
    assert!(log.contains("sfu: ready") && log.contains("a control message is not valid"));
    let warnings = log.matches("started with --same-user-for-tests").count();
    assert_eq!(warnings, 1, "{log}");
    let ufrag = offer.lines().find(|line| line.starts_with("a=ice-ufrag:"));
    let token = grant(&good);
    for private in [
        "127.0.0.1",
        "secret-type",
        ORIGIN,
        "a=",
        &key,
        &ufrag.unwrap()["a=ice-ufrag:".len()..],
        &token[..40],
        good["seat_id"].as_str().unwrap(),
        good["member"].as_str().unwrap(),
    ] {
        assert!(!log.contains(private), "{private:?} in {log}");
    }
}

#[test]
fn a_bad_configuration_stops_the_program() {
    let directory = Directory::new("config", 0o700);
    let path = directory.0.join("config.json");
    fs::write(&path, r#"{"version":1,"signing_key":"hunter2"}"#).unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_intercord-sfu"))
        .arg(&path)
        .output()
        .unwrap();
    assert!(!output.status.success());
    let log = String::from_utf8(output.stderr).unwrap();
    assert!(log.contains("invalid configuration") && !log.contains("hunter2"));
}

#[test]
fn the_program_refuses_to_run_as_the_gateway_user() {
    let directory = Directory::new("same-user", 0o750);
    // A normal run of the tests writes the configuration, and then stops.
    let (program, _, _) = run(&directory, uid());
    drop(program);
    let output = Command::new(env!("CARGO_BIN_EXE_intercord-sfu"))
        .arg(directory.0.join("config.json"))
        .output()
        .unwrap();
    assert!(!output.status.success());
    let log = String::from_utf8(output.stderr).unwrap();
    assert!(
        log.contains("refusing to run as the gateway's user"),
        "{log}"
    );
    assert!(!log.contains("ready"));
}

#[test]
fn the_program_refuses_to_run_as_root() {
    let sudo = |arguments: &[&str]| Command::new("sudo").arg("-n").args(arguments).output();
    if !sudo(&["true"]).is_ok_and(|output| output.status.success()) {
        assert!(std::env::var_os("CI").is_none(), "CI can become root");
        eprintln!("skipped: this user cannot become root");
        return;
    }
    let directory = Directory::new("root", 0o750);
    let (program, _, _) = run(&directory, uid());
    drop(program);
    let config = directory.0.join("config.json");
    let (program, config) = (
        env!("CARGO_BIN_EXE_intercord-sfu"),
        config.to_str().unwrap(),
    );
    // The switch for tests does not lift this rule. `timeout` ends a program that
    // starts after all.
    for arguments in [&[config][..], &["--same-user-for-tests", config]] {
        let command = [&["timeout", "5", program][..], arguments].concat();
        let output = sudo(&command).unwrap();
        assert!(!output.status.success());
        let log = String::from_utf8(output.stderr).unwrap();
        assert!(log.contains("refusing to run as root"), "{log}");
        assert!(!log.contains("ready"));
    }
}
