//! Uploads through the real gateway: far more at once than it accepts, and slow
//! ones whose session changes meanwhile.
use crate::{
    desktop::{gateway_with, Service},
    fixture::{Checked, Fixture},
};
use mongodb::bson::{doc, Document};
use std::{path::Path, process::Command};

/// Run one phase of uploads.mjs. Returns how many files are stored after it.
fn uploads(phase: &str) -> u64 {
    let host = Fixture::create();
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(concat!(env!("CARGO_MANIFEST_DIR"), "/tests/port")).join("uploads.mjs"));
    let mut members = Service::start(cmd, &host.dir);
    members.expect("keys\n", 20);
    let (service, port) = gateway_with(&host, "8388608");
    members.send(&format!("{phase} {port}"));
    members.expect("done\n", 150);
    service.finish();
    members.finish();
    host.database()
        .collection::<Document>("attachments")
        .count_documents(doc! {})
        .run()
        .checked()
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node"]
fn costs_nobody_else_a_request_or_a_session() {
    assert!(uploads("flood") > 0);
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node"]
fn a_slow_upload_survives_a_renewal_but_no_kick_and_no_sign_out() {
    assert_eq!(uploads("sessions"), 1);
}
