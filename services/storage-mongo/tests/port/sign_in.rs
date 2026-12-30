//! The ordinary desktop build against the real gateway and worker, signing in
//! through the ID service's own startup. sign-in.mjs drives both.
use super::{phase_at, Fixture, Service, TESTS};
use crate::fixture::{Checked, COMMUNITY, ORIGIN};
use mongodb::{
    bson::{doc, Document},
    sync::Database,
};
use std::{path::Path, process::Command};

// The ID service refuses .test names, so this community has its own scope.
const HOST: &str = "https://host.unregisteredzone";
const ISSUER: &str = "https://signin.unregisteredzone";

fn seed(db: &Database) {
    for name in [
        "policies",
        "community_settings",
        "chat_counters",
        "role_config",
        // One row for each upgrade step.
        "upgrades",
    ] {
        let rows = db.collection::<Document>(name);
        let copies: Vec<_> = rows
            .find(doc! {"_id.origin":ORIGIN,"_id.community":COMMUNITY})
            .run()
            .checked()
            .map(|row| {
                let mut row = row.checked();
                row.get_document_mut("_id").unwrap().insert("origin", HOST);
                row
            })
            .collect();
        rows.insert_many(copies).run().checked();
    }
}

fn count(db: &Database, name: &str) -> u64 {
    db.collection::<Document>(name)
        .count_documents(doc! {"_id.origin":HOST,"_id.community":COMMUNITY})
        .run()
        .checked()
}

#[test]
#[ignore = "requires pinned mongod, precompiled Phoenix and Node desktop fixtures"]
fn ordinary_build() {
    let host = Fixture::create();
    let db = host.database();
    seed(&db);
    let mut cmd = Command::new("node");
    cmd.env_clear()
        .current_dir(&host.dir)
        .arg(Path::new(TESTS).join("sign-in.mjs"));
    let mut desktop = Service::start(cmd, &host.dir);
    desktop.expect("issuer\n", 20);

    // A host that trusts another service gets no sign-in and no member.
    phase_at(
        &host,
        &mut desktop,
        "refused",
        HOST,
        "https://signin.otherzone",
    );
    assert_eq!((count(&db, "members"), count(&db, "messages")), (0, 0));

    phase_at(&host, &mut desktop, "members", HOST, ISSUER);
    assert_eq!((count(&db, "members"), count(&db, "messages")), (2, 3));
    // The desktop build handed over the profile of both.
    assert_eq!(count(&db, "member_profiles"), 2);
    desktop.finish();
}
