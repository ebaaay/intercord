//! End-to-end database assertions against the private adapter, not the planner
//! fixture's transaction writer. Use the same independent expected rows.
use super::{
    expected, invite_key, key, member_key, replica, request, rows, verify, DIGEST, HOST,
    OTHER_COMMUNITY, OTHER_HOST,
};
use intercord_storage::admission::{InviteDigest, Method, Request};
use intercord_storage_mongo::{
    Admission::{self, Committed, Retry},
    State::{Active, Inactive},
    Store,
    StoreError::{self, Corrupt, Denied, Unavailable},
};
use mongodb::{
    bson::{doc, DateTime, RawDocumentBuf},
    error::Result as MongoResult,
    event::{command::CommandEvent, EventHandler},
    sync::Client,
};
use std::{
    sync::{Arc, Condvar, Mutex},
    thread,
    time::Duration,
};

type Attempt = Result<Admission, StoreError>;

// The driver's synchronous callback runs before MongoDB receives the write.
// Hold the two initial policy fences until both sessions have read and planned;
// never hold a retried transaction at the gate a second time.
fn race(left: Request, right: Request) -> MongoResult<[Attempt; 2]> {
    let gate = Arc::new((Mutex::new(0), Condvar::new()));
    let observed = gate.clone();
    let mut options = replica::options()?;
    options.command_event_handler = Some(EventHandler::callback(move |event| {
        let CommandEvent::Started(event) = event else {
            return;
        };
        if event.command.get_str("update") != Ok("policies") {
            return;
        }
        assert_eq!(event.command.get_bool("autocommit"), Ok(false));
        let (count, signal) = &*observed;
        let mut count = count.lock().unwrap();
        if *count == 2 {
            return;
        }
        *count += 1;
        signal.notify_all();
        let (count, _) = signal
            .wait_timeout_while(count, Duration::from_secs(10), |n| *n < 2)
            .unwrap();
        assert_eq!(*count, 2, "both attempts must reach their first write");
    }));
    let client = Client::with_options(options)?;
    let contend =
        |join: Request| Store::new(&client, "intercord_test", join.member.scope).admit(join);
    let outcomes = thread::scope(|s| {
        let first = s.spawn(|| contend(left));
        let second = contend(right);
        [first.join().unwrap(), second]
    });
    assert_eq!(*gate.0.lock().unwrap(), 2, "the write gate must have run");
    Ok(outcomes)
}

fn identical_race(request: Request, generation: i64) -> MongoResult<()> {
    let pair = race(request, request)?;
    let commit = Ok(Committed(generation));
    let retry = Ok(Retry(generation));
    assert!(
        pair == [commit, retry] || pair == [retry, commit],
        "expected one commit and one replay, got {pair:?}"
    );
    Ok(())
}

#[test]
#[ignore = "requires a fresh adapter replica set from tools/run-mongo-it.sh"]
fn atomic_admission() -> MongoResult<()> {
    let (client, _) = replica::start("adapter")?;
    let expires = DateTime::now().timestamp_millis() + 3_600_000;
    for (name, documents) in expected(expires, None, false) {
        if !documents.is_empty() {
            rows(&client, name).insert_many(documents).run()?;
        }
    }

    let host = || Store::new(&client, "intercord_test", HOST);
    let alice = request(HOST, "alice");
    let bob = request(HOST, "bob");

    // Regression: the fixture seeds an inactive tombstone for every member
    // before the scope has any joins. First-owner creation must key off the
    // scope's join count, not the presence of a member row, or the winning
    // first join commits without an ownership row.
    assert_eq!(
        rows(&client, "ownership").count_documents(doc! {}).run()?,
        0
    );
    assert!(
        rows(&client, "members")
            .find_one(doc! { "_id": member_key(alice.member), "active": false })
            .run()?
            .is_some(),
        "fixture must seed an inactive member row before the first join"
    );

    // Force the last insert to fail on MongoDB's unique _id constraint.
    // Removing only the sentinel must reveal the untouched starting state.
    let audit = rows(&client, "audit");
    let sentinel = doc! {
        "_id": { "member": member_key(alice.member), "generation": 1_i64 },
        "event": "reserved"
    };
    audit.insert_one(&sentinel).run()?;
    assert_eq!(host().admit(alice), Err(Unavailable));
    assert_eq!(audit.delete_one(sentinel).run()?.deleted_count, 1);
    verify(&client, expires, None, false)?;

    let (winner, loser) = match race(alice, bob)? {
        [Ok(Committed(1)), Err(Denied)] => (alice, bob),
        [Err(Denied), Ok(Committed(1))] => (bob, alice),
        outcomes => panic!("expected a single winner, got {outcomes:?}"),
    };
    let id = Some(winner.member.id);
    verify(&client, expires, id, false)?;
    assert!(
        rows(&client, "ownership")
            .find_one(doc! {
                "_id": key(HOST), "member": winner.member.id,
                "generation": 1_i64, "revision": 0_i64
            })
            .run()?
            .is_some(),
        "first join over a seeded inactive member row must create ownership"
    );
    assert_eq!(host().recover(winner.member), Ok(Active(1)));
    assert_eq!(host().recover(loser.member), Ok(Inactive(0)));
    assert_eq!(host().admit(winner), Ok(Retry(1)));

    // Discard a committed response on a host where another debit is possible.
    // Reopen the store for the retry and compare all four collections afterwards.
    let other = || Store::new(&client, "intercord_test", OTHER_HOST);
    let spare = request(OTHER_HOST, "alice");
    assert_eq!(host().admit(spare), Err(Denied));
    assert_eq!(host().recover(spare.member), Err(Denied));
    verify(&client, expires, id, false)?;
    other().admit(spare).expect("initial admission");
    verify(&client, expires, id, true)?;
    assert_eq!(other().admit(spare), Ok(Retry(1)));
    for changed in [
        Request {
            previous_generation: 1,
            ..spare
        },
        Request {
            method: Method::Invite(InviteDigest([8; 32])),
            ..spare
        },
        Request {
            method: Method::Direct,
            ..spare
        },
    ] {
        assert_eq!(other().admit(changed), Err(Denied));
    }
    verify(&client, expires, id, true)?;
    direct_admission(&client)?;
    rejoin(&client, spare, expires)?;

    // A driver read failure must not look like a confirmed absent membership.
    let disconnected = host();
    client.clone().shutdown().run();
    assert_eq!(disconnected.recover(winner.member), Err(Unavailable));
    assert_eq!(disconnected.admit(winner), Err(Unavailable));
    Ok(())
}

fn direct_admission(client: &Client) -> MongoResult<()> {
    let store = Store::new(client, "intercord_test", OTHER_COMMUNITY);
    let direct = Request {
        method: Method::Direct,
        ..request(OTHER_COMMUNITY, "carol")
    };
    let id = member_key(direct.member);
    let policies = rows(client, "policies");
    let members = rows(client, "members");
    let invites = rows(client, "invites");
    let audit = rows(client, "audit");
    let invite = doc! { "_id": invite_key(OTHER_COMMUNITY, DIGEST) };
    let original = invites.find_one(invite).run()?.unwrap();
    assert_eq!(store.recover(direct.member), Ok(Inactive(0)));
    assert_eq!(store.admit(direct), Err(Denied));
    assert_eq!(
        policies
            .update_one(
                doc! { "_id": key(OTHER_COMMUNITY) },
                doc! { "$set": { "direct": true } }
            )
            .run()?
            .modified_count,
        1
    );

    // An invalid explicit invite cannot fall back to the now-open direct policy.
    let invalid = Request {
        method: Method::Invite(InviteDigest([8; 32])),
        ..direct
    };
    assert_eq!(store.admit(invalid), Err(Denied));
    assert_eq!(
        store.admit(Request {
            previous_generation: 1,
            ..direct
        }),
        Err(Denied)
    );
    let broken = doc! { "_id": &id, "active": false, "generation": "0" };
    members.insert_one(&broken).run()?;
    assert_eq!(store.recover(direct.member), Err(Corrupt));
    assert_eq!(store.admit(direct), Err(Corrupt));
    assert_eq!(members.delete_one(broken).run()?.deleted_count, 1);

    // Both attempts begin with the same confirmed-absent identity.
    identical_race(direct, 1)?;
    assert_eq!(store.recover(direct.member), Ok(Active(1)));
    assert!(members
        .find_one(doc! {
            "_id": &id, "active": true, "generation": 1_i64,
            "receipt": { "previous": 0_i64, "direct": true }
        })
        .run()?
        .is_some());
    assert!(audit
        .find_one(doc! {
            "_id": { "member": id, "generation": 1_i64 }, "event": "joined"
        })
        .run()?
        .is_some());
    assert_eq!(audit.count_documents(doc! {}).run()?, 3);
    // Closing direct admission must not invalidate an existing receipt.
    assert_eq!(
        policies
            .update_one(
                doc! { "_id": key(OTHER_COMMUNITY), "direct": true, "joins": 1 },
                doc! { "$set": { "direct": false } }
            )
            .run()?
            .modified_count,
        1
    );
    assert_eq!(store.admit(direct), Ok(Retry(1)));
    assert!(invites.find_one(original).run()?.is_some());
    Ok(())
}

// The fixture is quiescent outside the controlled races. Compare each
// collection in stable key order without normalizing BSON types or fields.
fn fixture_rows(client: &Client) -> MongoResult<Vec<Vec<RawDocumentBuf>>> {
    ["policies", "invites", "members", "audit"]
        .into_iter()
        .map(|name| {
            rows(client, name)
                .clone_with_type::<RawDocumentBuf>()
                .find(doc! {})
                .sort(doc! { "_id": 1 })
                .run()?
                .collect()
        })
        .collect()
}

fn rejoin(client: &Client, original: Request, expires: i64) -> MongoResult<()> {
    let member = original.member;
    let store = Store::new(client, "intercord_test", member.scope);
    let id = member_key(member);
    // Synthetic post-leave tombstone, not a test of a leave operation.
    let result = rows(client, "members")
        .replace_one(
            doc! { "_id": &id, "active": true, "generation": 1_i64 },
            doc! { "_id": &id, "active": false, "generation": 2_i64 },
        )
        .run()?;
    assert_eq!(result.modified_count, 1);
    assert_eq!(store.recover(member), Ok(Inactive(2)));
    assert_eq!(store.admit(original), Err(Denied));

    // Race a fresh two-use invite for the same member and generation.
    let digest = InviteDigest([8; 32]);
    let offer = invite_key(member.scope, digest);
    let invites = rows(client, "invites");
    invites
        .insert_one(doc! {
            "_id": &offer, "remaining": 2, "expires": expires, "revoked": false
        })
        .run()?;
    let current = Request {
        member,
        previous_generation: 2,
        method: Method::Invite(digest),
    };

    // Fail the final insert, then remove only the test's reservation. The
    // tombstone, both invite balances and all prior history must survive.
    let before = fixture_rows(client)?;
    let audit = rows(client, "audit");
    let sentinel = doc! {
        "_id": { "member": &id, "generation": 3_i64 },
        "event": "reserved"
    };
    audit.insert_one(&sentinel).run()?;
    let failed = store.admit(current);
    assert_eq!(audit.delete_one(sentinel).run()?.deleted_count, 1);
    assert_eq!(failed, Err(Unavailable));
    assert!(fixture_rows(client)? == before, "partial rejoin persisted");
    assert_eq!(store.recover(member), Ok(Inactive(2)));

    identical_race(current, 3)?;
    assert_eq!(store.recover(member), Ok(Active(3)));
    let removed = invites
        .delete_one(doc! { "_id": offer, "remaining": 1 })
        .run()?;
    assert_eq!(removed.deleted_count, 1, "exactly one debit");
    assert_eq!(store.admit(current), Ok(Retry(3)));
    assert_eq!(store.admit(original), Err(Denied));
    assert!(invites
        .find_one(doc! { "_id": invite_key(member.scope, DIGEST), "remaining": 1 })
        .run()?
        .is_some());
    assert!(rows(client, "policies")
        .find_one(doc! { "_id": key(member.scope), "joins": 2 })
        .run()?
        .is_some());
    for generation in [1_i64, 3] {
        assert!(audit
            .find_one(
                doc! { "_id": { "member": &id, "generation": generation }, "event": "joined" }
            )
            .run()?
            .is_some());
    }
    assert_eq!(audit.count_documents(doc! {}).run()?, 4);
    Ok(())
}
