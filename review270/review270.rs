//! Review only: a private MongoDB for review270/drive.mjs.
use super::*;
#[test]
#[ignore = "review"]
fn drive() {
    let fixture = Fixture::create();
    let mut cmd = std::process::Command::new("node");
    cmd.arg(std::env::var_os("R270_DRIVER").unwrap())
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../.."))
        .env("R270_DIR", &fixture.dir);
    fixture.configure(&mut cmd);
    assert!(cmd.status().unwrap().success());
}
