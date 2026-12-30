//! `intercord-mongo --restore` against a real server.
use super::{
    backup::{said, target},
    init::contents,
    verify::populate,
    *,
};

const UNFINISHED: &str = "A restore of this community has not finished, and no worker serves it.";

/// No command and no worker uses this community.
#[track_caller]
fn locked(place: &Fixture) {
    let refusals = [
        (&["--check"][..], 1, UNFINISHED),
        // The worker, as the gateway starts it.
        (&[], 1, ""),
        (&["--upgrade"], 1, UNFINISHED),
        (&["--verify"], 2, UNFINISHED),
    ];
    let refusals = refusals.map(|(args, code, reason)| {
        let mut cmd = command(place);
        let cmd = cmd.args(args).stdin(Stdio::null()).stdout(Stdio::piped());
        (
            args,
            code,
            reason,
            cmd.stderr(Stdio::piped()).spawn().unwrap(),
        )
    });
    for (args, code, reason, child) in refusals {
        let output = child.wait_with_output().unwrap();
        assert_eq!(
            output.status.code(),
            Some(code),
            "{args:?}: {}",
            said(&output)
        );
        assert!(output.stdout.is_empty() && said(&output).starts_with(reason));
    }
    assert!(!place.init(COMMUNITY, "Again").status.success());
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_community_with_the_mark_is_closed() {
    let fixture = Fixture::create();
    let mut port = populate(&fixture);
    let db = fixture.database();
    let policies = db.collection::<Document>("policies");
    let policy = policies
        .find_one(doc! {"_id":key()})
        .run()
        .checked()
        .unwrap();
    let mark = doc! {"_id":key(),"restoring":"now"};
    policies
        .replace_one(doc! {"_id":key()}, &mark)
        .run()
        .checked();
    let before = contents(&db);
    // Also one that was already running.
    for request in [json!({"op":"ping"}), history("bob"), post("bob", "x")] {
        port.reject(request, "unavailable");
    }
    locked(&fixture);
    let mut backup = command(&fixture);
    let output = backup
        .arg("--backup")
        .arg(target(&fixture))
        .output()
        .unwrap();
    assert_eq!(output.status.code(), Some(2));
    assert!(said(&output).starts_with(UNFINISHED), "{}", said(&output));
    assert!(contents(&db) == before);
    policies.replace_one(mark, policy).run().checked();
    assert_eq!(port.send(json!({"op":"ping"}))["ok"], true);
}
