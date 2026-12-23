//! Exercise the admission planner with a synthetic writer and, separately, the private adapter.
//! There is no identity check, gateway integration or session issuance here.

mod adapter;
mod drill;
mod replica;

use intercord_storage::admission::{
    plan, Invite, InviteDigest, Member, Membership, Method, Plan, Policy, Request, Scope,
};
use intercord_storage_mongo::{Admission, State, Store, StoreError};
use mongodb::{
    bson::{doc, spec::BinarySubtype, Binary, DateTime, Document},
    error::{Error, Result},
    event::{command::CommandEvent, EventHandler},
    options::{ReadConcern, WriteConcern},
    sync::{Client, Collection},
};
use std::{
    sync::{mpsc, Arc, Mutex},
    thread,
    time::Duration,
};

const HOST: Scope = Scope {
    origin: "https://chat.example",
    community_id: "retro",
};
const OTHER_HOST: Scope = Scope {
    origin: "https://other.example",
    ..HOST
};
const OTHER_COMMUNITY: Scope = Scope {
    community_id: "arcade",
    ..HOST
};
const DIGEST: InviteDigest = InviteDigest([7; 32]);

fn request(scope: Scope<'static>, id: &'static str) -> Request<'static> {
    Request {
        member: Member { scope, id },
        previous_generation: 0,
        method: Method::Invite(DIGEST),
    }
}

fn binary(digest: InviteDigest) -> Binary {
    Binary {
        subtype: BinarySubtype::Generic,
        bytes: digest.0.to_vec(),
    }
}

fn digest(row: &Document) -> InviteDigest {
    InviteDigest(
        row.get_binary_generic("digest")
            .unwrap()
            .as_slice()
            .try_into()
            .unwrap(),
    )
}

fn key(scope: Scope) -> Document {
    doc! { "origin": scope.origin, "community": scope.community_id }
}

fn member_key(member: Member) -> Document {
    let mut id = key(member.scope);
    id.insert("member", member.id);
    id
}

fn invite_key(scope: Scope, digest: InviteDigest) -> Document {
    let mut id = key(scope);
    id.insert("digest", binary(digest));
    id
}

fn rows(client: &Client, name: &str) -> Collection<Document> {
    client.database("intercord_test").collection(name)
}

// Independent expected rows for every tenant, including overlapping invite and member IDs.
fn expected(
    expires: i64,
    winner: Option<&str>,
    other_joined: bool,
) -> [(&'static str, Vec<Document>); 14] {
    let mut policies = vec![];
    let mut invites = vec![];
    let mut members = vec![];
    let mut audit = vec![];
    let mut ownership = vec![];
    let ownership_consents = vec![];
    let member_timeouts = vec![];
    let chat_counters = vec![];
    let messages = vec![];
    let nonces = vec![];
    let proofs = vec![];
    let mut community_settings = vec![];
    let mut role_config = vec![];
    let channel_tombstones = vec![];
    for (scope, uses, joined) in [
        (HOST, 1, winner),
        (OTHER_HOST, 2, other_joined.then_some("alice")),
        (OTHER_COMMUNITY, 1, None),
    ] {
        let count = i32::from(joined.is_some());
        policies.push(doc! { "_id": key(scope), "direct": false, "joins": count });
        community_settings.push(doc! {
            "_id": key(scope), "name": "Retro Games",
            "description": "A community for classic games, hardware and high scores.",
            "icon": null, "revision": 0_i64
        });
        role_config.push(doc! {
            "_id": key(scope), "revision": 0_i64,
            "roles": [{"id":"everyone", "name":"@everyone", "position":0_i32,
                "color":null, "hoist":false, "permissions":"68608"}],
            "assignments": [], "channels": [{"id":"general", "overwrites":[]}]
        });
        invites.push(doc! {
            "_id": invite_key(scope, DIGEST), "remaining": uses - count,
            "expires": expires, "revoked": false
        });
        for id in ["alice", "bob"] {
            let key = member_key(Member { scope, id });
            if Some(id) == joined {
                members.push(doc! {
                    "_id": &key, "active": true, "generation": 1_i64,
                    "receipt": { "previous": 0_i64, "digest": binary(DIGEST) }
                });
                audit.push(doc! {
                    "_id": { "member": key, "generation": 1_i64 }, "event": "joined"
                });
            } else {
                members.push(doc! { "_id": key, "active": false, "generation": 0_i64 });
            }
        }
        if let Some(owner) = joined {
            ownership.push(doc! {
                "_id": key(scope), "member": owner, "generation": 1_i64,
                "revision": 0_i64
            });
        }
    }
    [
        ("policies", policies),
        ("invites", invites),
        ("members", members),
        ("audit", audit),
        ("ownership", ownership),
        ("ownership_consents", ownership_consents),
        ("member_timeouts", member_timeouts),
        ("chat_counters", chat_counters),
        ("messages", messages),
        ("nonces", nonces),
        ("proofs", proofs),
        ("community_settings", community_settings),
        ("role_config", role_config),
        ("channel_tombstones", channel_tombstones),
    ]
}

fn verify(client: &Client, expires: i64, winner: Option<&str>, other_joined: bool) -> Result<()> {
    for (name, expected) in expected(expires, winner, other_joined) {
        let actual = rows(client, name)
            .find(doc! {})
            .run()?
            .collect::<Result<Vec<_>>>()?;
        assert_eq!(actual.len(), expected.len(), "row count in {name}");
        assert!(
            expected.iter().all(|row| actual.contains(row)),
            "unexpected state in {name}"
        );
    }
    Ok(())
}

fn membership(row: &Document) -> Membership<'_> {
    let id = row.get_document("_id").unwrap();
    let member = Member {
        scope: Scope {
            origin: id.get_str("origin").unwrap(),
            community_id: id.get_str("community").unwrap(),
        },
        id: id.get_str("member").unwrap(),
    };
    let generation = row.get_i64("generation").unwrap();
    if !row.get_bool("active").unwrap() {
        return Membership::Inactive { member, generation };
    }
    // Never build a retry receipt from the incoming request.
    let receipt = row.get_document("receipt").unwrap();
    Membership::Active {
        generation,
        receipt: Request {
            member,
            previous_generation: receipt.get_i64("previous").unwrap(),
            method: Method::Invite(digest(receipt)),
        },
    }
}

enum Mode {
    Normal,
    Interrupt,
    Race(mpsc::Sender<()>, mpsc::Receiver<()>),
}

struct Interrupted;

#[derive(Debug, PartialEq)]
enum Outcome {
    Denied,
    Committed(i64),
    Retry(i64),
}

fn join(client: &Client, scope: Scope, request: Request, mode: Mode) -> Result<Outcome> {
    let policies = rows(client, "policies");
    let members = rows(client, "members");
    let invites = rows(client, "invites");
    let audit = rows(client, "audit");
    let ownership = rows(client, "ownership");
    let Method::Invite(token) = request.method else {
        panic!("invite-only fixture")
    };
    let mut session = client.start_session().run()?;
    let mut raced = false;
    // A transient write conflict restarts the entire callback against fresh rows.
    // No driver error counts as a denial. Keep the original request on every attempt.
    let result = session.start_transaction()
        .read_concern(ReadConcern::snapshot())
        .write_concern(WriteConcern::majority())
        .and_run(|session| {
            let policy = policies.find_one(doc! { "_id": key(scope) })
                .session(&mut *session).run()?.expect("missing policy");
            let first_join = policy.get_i32("joins").unwrap() == 0;
            let member = members.find_one(doc! { "_id": member_key(request.member) })
                .session(&mut *session).run()?.expect("missing member");
            let offer = invites.find_one(doc! { "_id": invite_key(scope, token), "revoked": false })
                .session(&mut *session).run()?;
            let invite = offer.as_ref().map(|row| Invite {
                scope,
                digest: digest(row.get_document("_id").unwrap()),
                remaining: row.get_i32("remaining").unwrap().try_into().unwrap(),
                expires_at_unix_ms: row.get_i64("expires").unwrap(),
            });
            let proposal = plan(
                Policy { scope, allow_direct: policy.get_bool("direct").unwrap() },
                request, membership(&member), invite, DateTime::now().timestamp_millis(),
            );
            let (receipt, generation, spend) = match proposal {
                None => return Ok(Outcome::Denied),
                Some(Plan::Retry { generation, .. }) => return Ok(Outcome::Retry(generation)),
                Some(Plan::Commit { receipt, generation, spend, .. }) =>
                    (receipt, generation, spend.expect("one invite debit")),
            };

            // Hold both initial snapshots after planning and before the first write.
            // The driver must not wait for a second rendezvous on transaction retry.
            if let Mode::Race(ready, peer) = &mode {
                if !raced {
                    ready.send(()).unwrap();
                    peer.recv_timeout(Duration::from_secs(10)).expect("peer did not propose a join");
                    raced = true;
                }
            }

            // Match every observed field, including revocation and the expiry timestamp.
            // Also check against the server's clock at the debit itself.
            let mut filter = offer.unwrap();
            filter.insert("$expr", doc! { "$gt": ["$expires", { "$toLong": "$$NOW" }] });
            let debit = invites.update_one(filter, doc! { "$inc": { "remaining": -1 } })
                .session(&mut *session).run()?;
            assert_eq!(debit.modified_count, 1);
            // Fence the observed policy with a real write, not a snapshot read alone.
            let count = policies.update_one(policy, doc! { "$inc": { "joins": 1 } })
                .session(&mut *session).run()?;
            assert_eq!(count.modified_count, 1);
            let member_id = member_key(receipt.member);
            let update = doc! {
                "$set": {
                    "active": true, "generation": generation,
                    "receipt": { "previous": receipt.previous_generation, "digest": binary(spend.digest) }
                }
            };
            let changed = members.update_one(member, update).session(&mut *session).run()?;
            assert_eq!(changed.modified_count, 1);
            audit.insert_one(doc! {
                "_id": { "member": member_id, "generation": generation },
                "event": "joined"
            }).session(&mut *session).run()?;
            if first_join {
                ownership.insert_one(doc! {
                    "_id": key(scope), "member": request.member.id,
                    "generation": generation, "revision": 0_i64
                }).session(&mut *session).run()?;
            }
            if matches!(mode, Mode::Interrupt) {
                return Err(Error::custom(Interrupted));
            }
            Ok(Outcome::Committed(generation))
        })?;
    if matches!(mode, Mode::Race(..)) {
        assert!(raced, "both contenders must have received a Commit plan");
    }
    Ok(result)
}

#[test]
#[ignore = "requires three fresh mongod processes from tools/run-mongo-it.sh"]
fn last_invite_transaction() -> Result<()> {
    let (client, path) = replica::start("source")?;
    let expires = DateTime::now().timestamp_millis() + 3_600_000;
    for (name, documents) in expected(expires, None, false) {
        if documents.is_empty() {
            client
                .database("intercord_test")
                .create_collection(name)
                .run()?;
        } else {
            rows(&client, name).insert_many(documents).run()?;
        }
    }
    let alice = request(HOST, "alice");
    let bob = request(HOST, "bob");
    for scope in [OTHER_HOST, OTHER_COMMUNITY] {
        assert_eq!(join(&client, scope, alice, Mode::Normal)?, Outcome::Denied);
    }
    let err = join(&client, HOST, alice, Mode::Interrupt).unwrap_err();
    if err.get_custom::<Interrupted>().is_none() {
        return Err(err);
    }
    verify(&client, expires, None, false)?;

    let (a_tx, a_rx) = mpsc::channel();
    let (b_tx, b_rx) = mpsc::channel();
    let (left, right) = thread::scope(|s| {
        let a = s.spawn(|| join(&client, HOST, alice, Mode::Race(a_tx, b_rx)));
        let b = join(&client, HOST, bob, Mode::Race(b_tx, a_rx));
        (a.join().unwrap(), b)
    });
    let winner = match (left?, right?) {
        (Outcome::Committed(1), Outcome::Denied) => alice,
        (Outcome::Denied, Outcome::Committed(1)) => bob,
        outcomes => panic!("expected exactly one first-generation join, got {outcomes:?}"),
    };
    let id = Some(winner.member.id);
    verify(&client, expires, id, false)?;
    assert_eq!(
        join(&client, HOST, winner, Mode::Normal)?,
        Outcome::Retry(1)
    );
    for changed in [
        Request {
            previous_generation: 1,
            ..winner
        },
        Request {
            method: Method::Invite(InviteDigest([8; 32])),
            ..winner
        },
    ] {
        assert_eq!(join(&client, HOST, changed, Mode::Normal)?, Outcome::Denied);
    }
    verify(&client, expires, id, false)?;

    // Discard the application reply after commit. Here a second debit really
    // would be possible: this same member and digest have two uses on another host.
    let other = request(OTHER_HOST, "alice");
    join(&client, OTHER_HOST, other, Mode::Normal)?;
    verify(&client, expires, id, true)?;
    assert_eq!(
        join(&client, OTHER_HOST, other, Mode::Normal)?,
        Outcome::Retry(1)
    );
    verify(&client, expires, id, true)?;
    drill::capture(&client, &path, expires, winner.member.id)
}

// Only the synchronous store calls below use this client. Count CRUD attempts
// before dispatch: an aborted or no-op write can leave the same final rows.
fn observe_recovery() -> Result<(Client, impl Fn())> {
    #[derive(Default)]
    struct Counts {
        member_reads: usize,
        writes: usize,
    }

    let counts = Arc::new(Mutex::new(Counts::default()));
    let observed = counts.clone();
    let mut options = replica::options()?;
    options.command_event_handler = Some(EventHandler::callback(move |event| {
        let CommandEvent::Started(event) = event else {
            return;
        };
        let mut seen = observed.lock().unwrap();
        match event.command_name.as_str() {
            "find"
                if event.db == "intercord_test"
                    && event.command.get_str("find") == Ok("members") =>
            {
                seen.member_reads += 1;
            }
            "insert" | "update" | "delete" | "findAndModify" | "bulkWrite" => seen.writes += 1,
            _ => {} // Transaction controls are not data writes.
        }
    }));

    let assert_read_only = move || {
        let mut seen = counts.lock().unwrap();
        assert!(seen.member_reads > 0, "missing membership read");
        assert_eq!(seen.writes, 0, "unexpected write during recovery");
        seen.member_reads = 0;
    };
    Ok((Client::with_options(options)?, assert_read_only))
}

#[test]
#[ignore = "requires the private checkpoint and fresh target from tools/run-mongo-it.sh"]
fn fresh_replica_restore() -> Result<()> {
    let (client, path) = replica::start("target")?;
    let (expires, winner) = drill::restore(&client, &path)?;
    verify(&client, expires, Some(winner), true)?;
    let loser = if winner == "alice" { "bob" } else { "alice" };
    let retry = request(HOST, winner);
    let loser_request = request(HOST, loser);
    let spare = request(OTHER_HOST, "alice");

    // Read the imported rows through the private adapter before replaying
    // them with the synthetic writer. Neither path may change any collection.
    let (observed, assert_read_only) = observe_recovery()?;
    let host = Store::new(&observed, "intercord_test", HOST);
    assert_eq!(host.recover(retry.member), Ok(State::Active(1)));
    assert_read_only();
    assert_eq!(host.recover(loser_request.member), Ok(State::Inactive(0)));
    assert_read_only();
    assert_eq!(host.admit(retry), Ok(Admission::Retry(1)));
    assert_read_only();
    assert_eq!(host.admit(loser_request), Err(StoreError::Denied));
    assert_read_only();

    // A second debit really is possible on the independent host.
    let other = Store::new(&observed, "intercord_test", OTHER_HOST);
    assert_eq!(other.recover(spare.member), Ok(State::Active(1)));
    assert_read_only();
    assert!(DateTime::now().timestamp_millis() < expires);
    assert_eq!(other.admit(spare), Ok(Admission::Retry(1)));
    assert_read_only();
    verify(&client, expires, Some(winner), true)?;

    assert_eq!(join(&client, HOST, retry, Mode::Normal)?, Outcome::Retry(1));
    assert_eq!(
        join(&client, HOST, loser_request, Mode::Normal)?,
        Outcome::Denied
    );
    assert_eq!(
        join(&client, OTHER_COMMUNITY, retry, Mode::Normal)?,
        Outcome::Denied
    );
    // The independent host still has a spare use. A retry must not debit it.
    assert!(DateTime::now().timestamp_millis() < expires);
    assert_eq!(
        join(&client, OTHER_HOST, spare, Mode::Normal)?,
        Outcome::Retry(1)
    );
    verify(&client, expires, Some(winner), true)
}
