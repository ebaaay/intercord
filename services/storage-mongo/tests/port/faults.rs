//! Database errors in the middle of a transaction.
use super::*;
use mongodb::bson::Bson;
use std::{
    thread,
    time::{Duration, Instant},
};

/// Reading the members while checking a role configuration can fail for a
/// moment. The driver must see that error to retry. Reporting it as an invalid
/// configuration would refuse a correct request.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_passing_read_error_does_not_make_roles_invalid() {
    let fixture = Fixture::create();
    let owner = format!("m_{}", "a".repeat(43));
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&owner, "a", Some(0)))["revision"], 1);
    let assigned = json!([{"member":owner,"generation":1,"roleIds":["writer"]}]);

    // Fail every read of `members` after the first few, so that each read in
    // the transaction is the first to fail once.
    for skip in 0..8 {
        fixture.fail_commands(
            doc! {"skip": skip},
            doc! {
                "failCommands": ["find"], "namespace": "intercord.members", "errorCode": 112,
                "errorLabels": ["TransientTransactionError"]
            },
        );
        let reply = thread::scope(|scope| {
            scope.spawn(|| {
                thread::sleep(Duration::from_millis(400));
                fixture.fail_commands("off", doc! {});
            });
            port.send(role_replace("a", skip.into(), assigned.clone(), json!([])))
        });
        assert_eq!(
            reply,
            json!({"ok":true,"revision":skip + 1}),
            "read {skip} failed first"
        );
    }
}

/// Just after MongoDB has started it can have no committed moment to read from
/// yet. `--check`, `--verify` and a backup wait for it instead of failing.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_check_just_after_a_restart_waits_for_the_first_snapshot() {
    let mut fixture = Fixture::create();
    let target = backup::target(&fixture);
    // The server itself has none until this fail point goes.
    fixture.stop();
    fixture.start_with(&[
        "--setParameter",
        "enableTestCommands=1",
        "--setParameter",
        r#"failpoint.disableSnapshotting={"mode":"alwaysOn"}"#,
    ]);
    let (mut checking, mut verifying) = (command(&fixture), command(&fixture));
    let commands = [
        checking.arg("--check"),
        verifying.arg("--verify"),
        &mut backup::backing_up(&fixture, &target),
    ]
    .map(|cmd| {
        cmd.stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap()
    });
    thread::sleep(Duration::from_secs(1));
    fixture.fail_point("disableSnapshotting", "off", doc! {});
    // The next commit makes one. This is a row of another community.
    let policies = fixture.database().collection::<Document>("policies");
    let other = doc! {"_id": {"origin": "https://other.test", "community": COMMUNITY}};
    policies.insert_one(other).run().checked();
    for (tool, run) in ["--check", "--verify", "--backup"].iter().zip(commands) {
        let output = run.wait_with_output().unwrap();
        assert!(output.status.success(), "{tool}: {}", backup::said(&output));
    }
}

/// Only that answer is worth waiting for, and not for ever.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_check_does_not_wait_for_other_faults_or_without_end() {
    let fixture = Fixture::create();
    let fail = |mode: Bson, code: i32| {
        fixture.fail_commands(
            mode,
            doc! {"failCommands": ["find"], "namespace": "intercord.audit", "errorCode": code},
        );
    };
    for tool in ["--check", "--verify"] {
        // A second try would succeed.
        fail(doc! {"times": 1}.into(), 8);
        let output = command(&fixture).arg(tool).output().unwrap();
        assert!(!output.status.success(), "{tool} tried again");
    }
    fail("alwaysOn".into(), 246);
    let started = Instant::now();
    let output = command(&fixture).arg("--verify").output().unwrap();
    let said = backup::said(&output);
    assert!(said.contains("If MongoDB has just started"), "{said}");
    assert!(started.elapsed() < Duration::from_secs(20));
    fixture.fail_commands("off", doc! {});
    check(&fixture, true);
}
