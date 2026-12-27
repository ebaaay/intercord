//! Session renewal against the durable state. The rules are in
//! docs/host-membership-increment.md. grants.rs tests the seven days and the
//! two clocks, which no test here could wait for.
use super::*;
use std::{
    thread,
    time::{Duration, Instant},
};

fn name(letter: char) -> String {
    format!("m_{}", letter.to_string().repeat(43))
}

fn renew(seed: &str, next: &str) -> Value {
    json!({"op":"renew","session":hash(seed),"next":hash(next)})
}

fn auth(seed: &str) -> Value {
    json!({"op":"auth","session":hash(seed)})
}

const ENDED: &str = "unauthorized";

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn renewal_needs_a_member_in_good_standing() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = Port::start(&fixture);
    let owner = name('a');
    for (letter, seed) in [
        ('a', "owner"),
        ('b', "kicked"),
        ('c', "left"),
        ('d', "timed-out"),
        ('e', "moved"),
        ('f', "stays"),
        ('g', "signed-out"),
    ] {
        assert_eq!(
            port.send(proof(&name(letter), seed, Some(0)))["revision"],
            1
        );
    }

    let before = port.send(auth("stays"));
    let renewed = port.send(renew("stays", "stays-2"));
    assert_eq!(
        (&renewed["member"], &renewed["active"], &renewed["revision"]),
        (&json!(name('f')), &json!(true), &json!(1))
    );
    let left = renewed["expires"].as_i64().unwrap() - DateTime::now().timestamp_millis();
    assert!((890_000..=900_000).contains(&left));
    // The ID stays, belongs to one sign-in and can act, but not renew.
    let id = before["sign_in"].as_str().unwrap().to_owned();
    assert_eq!(renewed["sign_in"], json!(id));
    assert_ne!(port.send(auth("owner"))["sign_in"], json!(id));
    let by_id = json!({"op":"auth","session":id});
    assert_eq!(port.send(by_id)["member"], json!(name('f')));
    port.reject(
        json!({"op":"renew","session":id,"next":hash("by-id")}),
        ENDED,
    );

    // Another worker changes the durable state, so this one still holds each
    // session and must find out from the database.
    let mut other = Port::start(&fixture);
    assert_eq!(other.send(proof(&owner, "elsewhere", None))["active"], true);
    assert_eq!(
        other.send(proof(&name('c'), "leaving", None))["active"],
        true
    );
    for request in [
        kick("elsewhere", &name('b'), 1, "kick-one"),
        apply_timeout("elsewhere", &name('d'), 1, 600, "timeout-one"),
        json!({"op":"leave","session":hash("leaving")}),
    ] {
        assert_eq!(other.send(request)["ok"], true);
    }
    db.collection::<Document>("members")
        .update_one(
            doc! {"_id": member_key(&name('e'))},
            doc! {"$set":{"discord_id":"42"}},
        )
        .run()
        .checked();
    port.send(json!({"op":"revoke","session":hash("signed-out")}));
    // A timeout ends no session.
    let renewed = port.send(renew("timed-out", "timed-out-2"));
    assert_eq!(renewed["active"], true, "{renewed}");
    for seed in ["kicked", "left", "moved", "signed-out", "nobody"] {
        let next = format!("{seed}-2");
        let expected = if seed == "kicked" {
            "unauthorized: kicked"
        } else {
            ENDED
        };
        port.reject(renew(seed, &next), expected);
        port.reject(auth(&next), ENDED);
    }

    // The same worker ends a renewed session too, under every name it has.
    assert_eq!(
        port.send(kick("owner", &name('f'), 1, "kick-two"))["ok"],
        true
    );
    for seed in ["stays", "stays-2"] {
        port.reject(auth(seed), "unauthorized: kicked");
    }
    port.reject(renew("stays-2", "stays-3"), "unauthorized: kicked");
    port.reject(json!({"op":"auth","session":id}), "unauthorized: kicked");
    // A replaced bearer still ends the sign-in that it belonged to.
    port.reject(renew("stays", "stays-3"), "reused");
    port.reject(auth("stays-2"), ENDED);
    // Coming back is a new sign-in. The old bearers stay dead.
    assert_eq!(
        port.send(proof(&name('f'), "back", Some(2)))["active"],
        true
    );
    port.reject(renew("stays-2", "stays-4"), ENDED);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kick_and_a_renewal_leave_no_session_in_either_order() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let mut other = Port::start(&fixture);
    let owner = name('a');
    assert_eq!(port.send(proof(&owner, "owner", Some(0)))["revision"], 1);
    assert_eq!(other.send(proof(&owner, "elsewhere", None))["active"], true);
    for round in 0..8 {
        let member = name(char::from(b'b' + round));
        let (old, new) = (format!("old-{round}"), format!("new-{round}"));
        assert_eq!(port.send(proof(&member, &old, Some(0)))["revision"], 1);
        // Two workers at once, so the database decides who comes first.
        let reply = thread::scope(|scope| {
            let kicked = scope.spawn(|| {
                let request = kick("elsewhere", &member, 1, &format!("kick-{round}"));
                assert_eq!(other.send(request)["ok"], true);
            });
            if round % 2 == 0 {
                thread::sleep(Duration::from_millis(3));
            }
            let reply = port.send(renew(&old, &new));
            kicked.join().unwrap();
            reply
        });
        // Only a bearer that belongs to the sign-in learns about the kick.
        let kicked = "unauthorized: kicked";
        let renewed = reply["ok"] == true;
        assert!(renewed || reply == json!({"ok":false,"error":ENDED,"because":"kicked"}));
        port.reject(auth(&old), kicked);
        let known = if renewed { kicked } else { ENDED };
        port.reject(auth(&new), known);
        port.reject(renew(&new, "later"), known);
    }
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_renewal_during_an_outage_changes_nothing_and_can_be_repeated() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&name('a'), "one", Some(0)))["revision"], 1);
    let before = port.send(auth("one"));
    // Every read of the members fails, as when the server steps down for good.
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["find"], "namespace": "intercord.members", "errorCode": 8000},
    );
    for _ in 0..2 {
        port.reject(renew("one", "two"), "unavailable");
    }
    fixture.fail_commands("off", doc! {});
    // The old bearer was not replaced, so it still renews with any new one.
    port.reject(auth("two"), ENDED);
    assert_eq!(port.send(auth("one"))["active"], true);
    let renewed = port.send(renew("one", "two"));
    assert_eq!(renewed["sign_in"], before["sign_in"]);
    assert_eq!(port.send(auth("two"))["active"], true);
    // A restarted worker knows no bearer at all.
    let mut restarted = Port::start(&fixture);
    for (seed, next) in [("one", "two"), ("two", "three")] {
        restarted.reject(auth(seed), ENDED);
        restarted.reject(renew(seed, next), ENDED);
    }
}

#[test]
#[ignore = "takes a minute; supply a pinned local mongod for the private temporary server"]
fn a_replaced_bearer_ends_a_sign_in_only_when_it_is_reused() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    for (letter, seed) in [('a', "a"), ('b', "b"), ('c', "c"), ('d', "d"), ('e', "e")] {
        assert_eq!(
            port.send(proof(&name(letter), seed, Some(0)))["revision"],
            1
        );
    }
    let start = Instant::now();
    let wait_until = |seconds: u64| {
        let end = start + Duration::from_secs(seconds);
        thread::sleep(end.saturating_duration_since(Instant::now()));
    };
    let mut renewed = Vec::new();
    for seed in ["a", "b", "c", "d", "e"] {
        renewed.push(port.send(renew(seed, &format!("{seed}-2"))));
        assert_eq!(renewed.last().unwrap()["ok"], true);
    }
    // Both work now, and an exact retry gets the same answer.
    for seed in ["a", "a-2"] {
        assert_eq!(port.send(auth(seed))["active"], true);
    }
    assert_eq!(port.send(renew("a", "a-2")), renewed[0]);
    let early = port.send(renew("a-2", "a-3"));
    assert_eq!(early["error"], "rate_limited");
    let wait = early["retryAfterMs"].as_i64().unwrap();
    assert!((50_000..=60_000).contains(&wait), "{early}");
    for used in ["a-2", "a", "b", "b-2"] {
        port.reject(renew("a-2", used), "invalid");
    }
    // A different next bearer is reuse, even now.
    port.reject(renew("b", "stolen"), "reused");
    for seed in ["b", "b-2", "stolen"] {
        port.reject(auth(seed), ENDED);
    }

    // After the overlap only the exact retry is harmless.
    wait_until(32);
    assert_eq!(port.send(renew("a", "a-2")), renewed[0]);
    assert_eq!(port.send(auth("a-2"))["active"], true);
    // Any other request ends the sign-in, whoever has the newer bearer.
    port.reject(history("c"), ENDED);
    port.reject(auth("c-2"), ENDED);
    // Signing out with the old one works as well.
    assert_eq!(
        port.send(json!({"op":"revoke","session":hash("d")})),
        json!({"ok":true,"ended":true})
    );
    port.reject(auth("d-2"), ENDED);
    // The second time there is nothing left to end.
    assert_eq!(
        port.send(json!({"op":"revoke","session":hash("d")})),
        json!({"ok":true})
    );
    // Nobody else was affected.
    for seed in ["a-2", "e-2"] {
        assert_eq!(port.send(auth(seed))["active"], true);
    }

    wait_until(62);
    let third = port.send(renew("a-2", "a-3"));
    assert_eq!(third["ok"], true);
    assert!(third["expires"].as_i64() > renewed[0]["expires"].as_i64());
    // The first request again: its bearer has been replaced since.
    port.reject(renew("a", "a-2"), "reused");
    port.reject(auth("a-3"), ENDED);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_transfer_can_still_be_repeated_after_a_renewal() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let (owner, heir) = (name('a'), name('b'));
    for (member, seed) in [(&owner, "owner"), (&heir, "heir")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let consent = json!({"op":"consent_ownership","session":hash("heir"),"revision":0});
    assert_eq!(port.send(consent)["ok"], true);
    let transfer = |seed: &str| {
        json!({"op":"transfer_ownership","session":hash(seed),"target":heir,
            "target_generation":1,"revision":0})
    };
    let first = port.send(transfer("owner"));
    assert_eq!(
        (&first["ok"], &first["retry"]),
        (&json!(true), &json!(false))
    );
    assert_eq!(port.send(renew("owner", "owner-2"))["ok"], true);
    let again = port.send(transfer("owner-2"));
    assert_eq!(
        (&again["ok"], &again["retry"]),
        (&json!(true), &json!(true))
    );
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_member_with_too_many_sign_ins_loses_their_own_oldest() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let (greedy, other) = (name('a'), name('b'));
    for (member, seed) in [(&greedy, "g0"), (&other, "other")] {
        assert_eq!(port.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    // A second worker of the community has a table of its own.
    let mut second = Port::start(&fixture);
    assert_eq!(second.send(proof(&greedy, "s0", None))["active"], true);
    for n in 1..10 {
        assert_eq!(
            port.send(proof(&greedy, &format!("g{n}"), None))["active"],
            true
        );
    }
    assert_eq!(port.send(renew("g0", "g0-2"))["ok"], true);
    // Ten live side by side. Each further one ends the oldest that is left.
    for n in 10..60 {
        let oldest = if n == 10 {
            "g0-2".to_owned()
        } else {
            format!("g{}", n - 10)
        };
        assert_eq!(port.send(auth(&oldest))["active"], true);
        assert_eq!(
            port.send(proof(&greedy, &format!("g{n}"), None))["active"],
            true
        );
        port.reject(auth(&oldest), ENDED);
        port.reject(renew(&oldest, "later"), ENDED);
    }
    for seed in ["other", "g50", "g59"] {
        assert_eq!(port.send(auth(seed))["active"], true);
    }
    assert_eq!(second.send(auth("s0"))["active"], true);
    // A proof for somebody who has left signs nobody in, and ends nothing.
    assert_eq!(
        second.send(json!({"op":"leave","session":hash("s0")}))["error"],
        "denied",
        "the owner cannot leave"
    );
    assert_eq!(port.send(kick("g59", &other, 1, "kick"))["ok"], true);
    assert_eq!(port.send(proof(&other, "again", None))["active"], false);
    assert_eq!(port.send(auth("g50"))["active"], true);
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_renewal_that_was_given_up_replaces_nothing_later() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    assert_eq!(port.send(proof(&name('a'), "one", Some(0)))["revision"], 1);
    fixture.fail_commands(
        "alwaysOn",
        doc! {"failCommands": ["find"], "namespace": "intercord.members",
        "blockConnection": true, "blockTimeMS": 1_000},
    );
    let late = json!({"within_ms":300,"command":renew("one", "two")});
    let reply = port.send_bytes(late.to_string().as_bytes());
    assert_eq!(reply, json!({"ok":false,"error":"unavailable"}));
    fixture.fail_commands("off", doc! {});
    // The database lets it go on, but it was already answered.
    thread::sleep(Duration::from_millis(1_500));
    port.reject(auth("two"), ENDED);
    assert_eq!(port.send(auth("one"))["active"], true);
    assert_eq!(port.send(renew("one", "two"))["ok"], true);
}
