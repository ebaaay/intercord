//! Emoji, role icons, stickers and the banner through the real gateway, worker, MongoDB and thumbnail maker.
use super::*;
use std::{
    os::unix::fs::PermissionsExt,
    path::Path,
    process::{Child, Command},
};

struct Service(Child);

impl Drop for Service {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

#[track_caller]
fn succeeded(command: &mut Command) {
    let output = command.output().unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}

/// The thumbnail maker behind a socket, one process for each connection, as its
/// unit runs it but without the sandbox. Each start adds a line to `started`,
/// and it waits while there is a file `hold`.
fn thumbnail_service(folder: &Path) -> Service {
    let target = concat!(env!("CARGO_TARGET_TMPDIR"), "/media");
    let manifest = concat!(env!("CARGO_MANIFEST_DIR"), "/../media/Cargo.toml");
    let mut build = Command::new("cargo");
    build.args(["build", "--locked", "--manifest-path", manifest]);
    succeeded(build.args(["--target-dir", target]));
    let (script, path) = (folder.join("media.sh"), folder.display());
    let text = format!(
        "#!/bin/sh\necho x >>'{path}/started'\nwhile [ -e '{path}/hold' ]; do sleep 0.05; done\n\
         exec '{target}/debug/intercord-media'\n"
    );
    fs::write(&script, text).unwrap();
    fs::set_permissions(&script, fs::Permissions::from_mode(0o700)).unwrap();
    fs::write(folder.join("started"), "").unwrap();
    let mut service = Command::new("systemd-socket-activate");
    service
        .args(["--accept", "--inetd", "--listen"])
        .arg(folder.join("media.sock"))
        .arg(&script)
        .stderr(Stdio::null());
    Service(service.spawn().unwrap())
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn emoji_and_role_icons_over_http() {
    over_http("expressions.exs");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn stickers_and_the_banner_over_http() {
    over_http("stickers.exs");
}

/// Five members are there, and a sixth can join.
fn over_http(script: &str) {
    let fixture = Fixture::create();
    let _service = thumbnail_service(&fixture.dir);
    let mut port = Port::start(&fixture);
    let people = ["ann", "bob", "cara", "dan", "erin", "late"];
    let people = people.map(|name| (name, format!("m_{}A", &hash(name)[..42])));
    for (name, member) in &people[..5] {
        assert_eq!(port.send(proof(member, name, Some(0)))["revision"], 1);
    }
    let channels = json!([{"id":"general","name":"general","type":"text","position":0}]);
    let channels = port.send(replace_channels("ann", 0, channels));
    assert_eq!(channels["ok"], true, "{channels}");
    drop(port);
    let people = people.iter().map(|(name, member)| {
        let token = format!("{}A", &hash(&format!("gateway-{name}"))[..42]);
        // This one joins when the others have set everything up.
        let revision = (*name == "late").then_some(0);
        let enter = proof(member, &token, revision);
        let person = json!({"enter":enter, "token":token, "member":member});
        ((*name).to_owned(), person)
    });
    let people: serde_json::Map<_, _> = people.collect();
    let file = fixture.dir.join("people.json");
    fs::write(&file, json!({ "people": people }).to_string()).unwrap();
    let mut mix = Command::new("mix");
    fixture.configure(&mut mix);
    let script = format!("{}/tests/port/{script}", env!("CARGO_MANIFEST_DIR"));
    mix.current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args(["run", "--no-start", script.as_str()])
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(&file)
        .arg(&fixture.dir);
    succeeded(&mut mix);
}
