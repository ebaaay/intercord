//! Database errors in the middle of a transaction.
use super::*;
use std::{thread, time::Duration};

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
