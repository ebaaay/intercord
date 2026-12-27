//! One member uploads far more at once than the gateway accepts.
use crate::{
    desktop::{gateway_with, Service},
    fixture::Fixture,
};
use std::{path::Path, process::Command};

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node"]
fn costs_nobody_else_a_request_or_a_session() {
    let host = Fixture::create();
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port")).join("uploads.mjs"));
    let mut members = Service::start(cmd, &host.dir);
    members.expect("keys\n", 20);
    let (service, port) = gateway_with(&host, "8388608");
    members.send(&port.to_string());
    members.expect("done\n", 150);
    service.finish();
    members.finish();
}
