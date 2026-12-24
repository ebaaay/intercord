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
    StoreError::{self, Conflict, Corrupt, Denied, Invalid, Unavailable},
};
use mongodb::{
    bson::{doc, DateTime, RawDocumentBuf},
    error::Result as MongoResult,
    event::{command::CommandEvent, EventHandler},
    options::IndexOptions,
    sync::Client,
    IndexModel,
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

#[test]
#[ignore = "requires a fresh adapter replica set from tools/run-mongo-it.sh"]
fn canonical_discord_binding() -> MongoResult<()> {
    let (client, _) = replica::start("binding")?;
    let members = rows(&client, "members");
    members
        .create_index(
            IndexModel::builder()
                .keys(doc! {"_id.origin":1,"_id.community":1,"discord_id":1})
                .options(
                    IndexOptions::builder()
                        .name("scoped_canonical_discord_id".to_string())
                        .unique(true)
                        .partial_filter_expression(doc! {
                            "discord_id": {"$type": "string"}
                        })
                        .build(),
                )
                .build(),
        )
        .run()?;
    rows(&client, "policies")
        .insert_many(vec![
            doc! {"_id":key(HOST),"direct":true,"joins":0_i64},
            doc! {"_id":key(OTHER_HOST),"direct":true,"joins":0_i64},
            doc! {"_id":key(OTHER_COMMUNITY),"direct":true,"joins":0_i64},
        ])
        .run()?;
    let db = client.database("intercord_test");
    for name in ["audit", "ownership"] {
        db.run_command(doc! {"create": name}).run()?;
    }

    let writes = Arc::new(Mutex::new(0_usize));
    let counted = writes.clone();
    let mut options = replica::options()?;
    options.command_event_handler = Some(EventHandler::callback(move |event| {
        if let CommandEvent::Started(event) = event {
            if matches!(
                event.command_name.as_str(),
                "insert" | "update" | "delete" | "findAndModify" | "bulkWrite"
            ) {
                *counted.lock().unwrap() += 1;
            }
        }
    }));
    let observed = Client::with_options(options)?;
    let store = Store::new(&observed, "intercord_test", HOST);
    let alice = Request {
        method: Method::Direct,
        ..request(HOST, "alice")
    };
    let bob = Request {
        method: Method::Direct,
        ..request(HOST, "bob")
    };
    let alice_id = "810000000000000001";
    let bob_id = "810000000000000002";
    let legacy = Request {
        method: Method::Direct,
        ..request(HOST, "legacy")
    };
    let legacy_id = "810000000000000000";

    // Legacy recover/admit retain the pre-canonical unbound semantics and
    // never invent a canonical Discord ID.
    assert_eq!(store.recover(legacy.member), Ok(Inactive(0)));
    assert_eq!(store.admit(legacy), Ok(Committed(1)));
    let legacy_row = members
        .find_one(doc! {"_id": member_key(legacy.member)})
        .run()?
        .unwrap();
    assert!(legacy_row.get("discord_id").is_none());
    assert_eq!(legacy_row.get_bool("active"), Ok(true));
    assert_eq!(legacy_row.get_i64("generation"), Ok(1));
    assert_eq!(store.recover(legacy.member), Ok(Active(1)));
    assert_eq!(store.admit(legacy), Ok(Retry(1)));

    // A later canonical resume upgrades the legacy row once. Legacy commands
    // continue to work and preserve that mapping rather than clearing it.
    assert_eq!(store.recover_bound(legacy.member, legacy_id), Ok(Active(1)));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(legacy.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(legacy_id)
    );
    assert_eq!(store.recover(legacy.member), Ok(Active(1)));
    assert_eq!(store.admit(legacy), Ok(Retry(1)));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(legacy.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(legacy_id)
    );

    // Confirmed absence is not a write; the first join binds the mapping.
    *writes.lock().unwrap() = 0;
    assert_eq!(store.recover_bound(alice.member, alice_id), Ok(Inactive(0)));
    assert_eq!(*writes.lock().unwrap(), 0, "absent resume wrote");
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(alice.member)})
            .run()?,
        0,
        "resume must not insert a member"
    );
    assert_eq!(store.admit_bound(alice, alice_id), Ok(Committed(1)));
    assert!(*writes.lock().unwrap() > 0, "first bind did not write");
    let alice_row = members
        .find_one(doc! {"_id": member_key(alice.member)})
        .run()?
        .unwrap();
    assert_eq!(alice_row.get_str("discord_id"), Ok(alice_id));
    assert_eq!(alice_row.get_bool("active"), Ok(true));

    // Modern exact retries and reads verify without writing.
    *writes.lock().unwrap() = 0;
    assert_eq!(store.admit_bound(alice, alice_id), Ok(Retry(1)));
    assert_eq!(*writes.lock().unwrap(), 0, "exact retry wrote");
    *writes.lock().unwrap() = 0;
    assert_eq!(store.recover_bound(alice.member, alice_id), Ok(Active(1)));
    assert_eq!(*writes.lock().unwrap(), 0, "bound resume wrote");

    // A conflicting ID for the same member never overwrites the mapping.
    assert_eq!(store.recover_bound(alice.member, bob_id), Err(Conflict));
    assert_eq!(store.admit_bound(alice, bob_id), Err(Conflict));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(alice.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(alice_id)
    );

    // Another member in the same scope cannot claim the mapping, and the
    // unique partial index rejects a direct duplicate write.
    assert_eq!(store.admit_bound(bob, alice_id), Err(Conflict));
    assert_eq!(
        members
            .count_documents(doc! {"_id": member_key(bob.member)})
            .run()?,
        0
    );
    assert!(members
        .insert_one(doc! {
            "_id": member_key(bob.member), "active": false, "generation": 0_i64,
            "discord_id": alice_id
        })
        .run()
        .is_err());

    // A legacy active row is upgraded by an exact retry without an audit event.
    let carol = Request {
        method: Method::Direct,
        ..request(HOST, "carol")
    };
    let carol_id = "810000000000000003";
    members
        .insert_one(doc! {
            "_id": member_key(carol.member), "active": true, "generation": 1_i64,
            "receipt": {"previous": 0_i64, "direct": true}
        })
        .run()?;
    assert_eq!(store.admit_bound(carol, carol_id), Ok(Retry(1)));
    let carol_row = members
        .find_one(doc! {"_id": member_key(carol.member)})
        .run()?
        .unwrap();
    assert_eq!(carol_row.get_str("discord_id"), Ok(carol_id));
    assert_eq!(
        rows(&client, "audit")
            .count_documents(doc! {"_id.member": member_key(carol.member)})
            .run()?,
        0
    );

    // A legacy inactive row is upgraded on resume, then keeps the mapping on
    // admission.
    let dave = Request {
        method: Method::Direct,
        ..request(HOST, "dave")
    };
    let dave_id = "810000000000000004";
    members
        .insert_one(doc! {
            "_id": member_key(dave.member), "active": false, "generation": 0_i64
        })
        .run()?;
    assert_eq!(store.recover_bound(dave.member, dave_id), Ok(Inactive(0)));
    assert_eq!(store.admit_bound(dave, dave_id), Ok(Committed(1)));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(dave.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(dave_id)
    );

    // The same canonical public ID is independent when only the origin differs
    // and when only the community differs, even with the same host-local key.
    let other = Store::new(&observed, "intercord_test", OTHER_HOST);
    let other_alice = Request {
        method: Method::Direct,
        ..request(OTHER_HOST, "alice")
    };
    assert_eq!(
        other.recover_bound(other_alice.member, alice_id),
        Ok(Inactive(0))
    );
    assert_eq!(other.admit_bound(other_alice, alice_id), Ok(Committed(1)));
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(other_alice.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(alice_id)
    );
    let other_community = Store::new(&observed, "intercord_test", OTHER_COMMUNITY);
    let community_alice = Request {
        method: Method::Direct,
        ..request(OTHER_COMMUNITY, "alice")
    };
    assert_eq!(
        other_community.recover_bound(community_alice.member, alice_id),
        Ok(Inactive(0))
    );
    assert_eq!(
        other_community.admit_bound(community_alice, alice_id),
        Ok(Committed(1))
    );
    assert_eq!(
        members
            .find_one(doc! {"_id": member_key(community_alice.member)})
            .run()?
            .unwrap()
            .get_str("discord_id"),
        Ok(alice_id)
    );

    // Every store entry point rejects malformed canonical IDs before touching
    // the database; persisted malformed values are corrupt, never legacy.
    for bad in [
        "",
        "0",
        "01",
        "-1",
        "+1",
        " 1",
        "1 ",
        "1a",
        "100000000000000000000",
        "18446744073709551616",
    ] {
        assert_eq!(store.recover_bound(alice.member, bad), Err(Invalid));
        assert_eq!(store.admit_bound(alice, bad), Err(Invalid));
    }
    let mallory = Request {
        method: Method::Direct,
        ..request(HOST, "mallory")
    };
    members
        .insert_one(doc! {
            "_id": member_key(mallory.member), "active": false, "generation": 0_i64,
            "discord_id": "01"
        })
        .run()?;
    assert_eq!(
        store.recover_bound(mallory.member, "810000000000000005"),
        Err(Corrupt)
    );

    // Without the unique index, two scoped owners are ambiguous and fail
    // closed rather than choosing one.
    members.drop_index("scoped_canonical_discord_id").run()?;
    let frank = Request {
        method: Method::Direct,
        ..request(HOST, "frank")
    };
    let grace = Request {
        method: Method::Direct,
        ..request(HOST, "grace")
    };
    let ambiguous = "810000000000000006";
    members
        .insert_many(vec![
            doc! {
                "_id": member_key(frank.member), "active": false, "generation": 0_i64,
                "discord_id": ambiguous
            },
            doc! {
                "_id": member_key(grace.member), "active": false, "generation": 0_i64,
                "discord_id": ambiguous
            },
        ])
        .run()?;
    assert_eq!(store.recover_bound(frank.member, ambiguous), Err(Corrupt));
    assert_eq!(store.admit_bound(frank, ambiguous), Err(Corrupt));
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
