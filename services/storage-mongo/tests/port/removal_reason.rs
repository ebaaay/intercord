//! What a member who was kicked or banned learns, and that nobody else does.
use super::*;
use intercord_storage_mongo::{commands, Access};

const OWNER: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TARGET: &str = "m_ddddddddddddddddddddddddddddddddddddddddddd";

fn auth(seed: &str) -> Value {
    json!({"op":"auth","session":hash(seed)})
}

fn because(mut request: Value) -> Value {
    request["reason"] = json!("Secret reason");
    request
}

fn ban(request_id: &str) -> Value {
    because(json!({"op":"ban","session":hash("owner"),"target":TARGET,"request_id":request_id}))
}

fn start(fixture: &Fixture) -> (Port, Port) {
    let mut left = Port::start(fixture);
    for (member, seed) in [(OWNER, "owner"), (TARGET, "target")] {
        assert_eq!(left.send(proof(member, seed, Some(0)))["revision"], 1);
    }
    let mut right = Port::start(fixture);
    assert_eq!(right.send(proof(TARGET, "phone", None))["active"], true);
    (left, right)
}

/// `reject` compares the whole answer, so neither the moderator nor their reason
/// can be in one.
#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_kicked_member_learns_it_on_every_worker() {
    let fixture = Fixture::create();
    let (mut left, mut right) = start(&fixture);
    let kicked = left.send(because(kick("owner", TARGET, 1, "kick-1")));
    assert_eq!(kicked["ok"], true, "{kicked}");
    for (port, seed) in [(&mut left, "target"), (&mut right, "phone")] {
        for command in commands() {
            let expected = match command.access {
                Access::Public | Access::Gateway | Access::Proof | Access::SignOut => continue,
                Access::Member | Access::Permission => "unauthorized: kicked",
                // These have always answered an ended session like this.
                Access::Owner => "denied",
            };
            let mut request = (command.example)();
            request["session"] = json!(hash(seed));
            port.reject(request, expected);
        }
        // Somebody without their session learns nothing.
        port.reject(auth("nobody"), "unauthorized");
    }

    // They come back as a new member. What was said about the old one still holds
    // for its session alone.
    assert_eq!(left.send(proof(TARGET, "back", Some(2)))["revision"], 3);
    assert_eq!(left.send(auth("back"))["active"], true);
    right.reject(auth("phone"), "unauthorized: kicked");
    // Signing out works, and then the session is unknown.
    let sign_out = json!({"op":"revoke","session":hash("target")});
    assert_eq!(left.send(sign_out), json!({"ok":true,"ended":true}));
    left.reject(auth("target"), "unauthorized");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_ban_is_told_only_while_it_holds_and_a_departure_never() {
    let fixture = Fixture::create();
    fixture.skip_final_check("it changes a Discord ID by hand");
    let (mut left, mut right) = start(&fixture);
    assert_eq!(left.send(ban("ban-1"))["ok"], true);
    left.reject(auth("target"), "unauthorized: banned");
    right.reject(auth("phone"), "unauthorized: banned");
    let lift = json!({"op":"unban","session":hash("owner"),"target":TARGET,"request_id":"lift"});
    assert_eq!(left.send(lift)["ok"], true);
    right.reject(auth("phone"), "unauthorized");

    // Leaving by oneself is no secret and no news.
    assert_eq!(left.send(proof(TARGET, "back", Some(2)))["revision"], 3);
    assert_eq!(right.send(proof(TARGET, "tablet", None))["active"], true);
    let leave = json!({"op":"leave","session":hash("back")});
    assert_eq!(left.send(leave)["ok"], true);
    right.reject(auth("tablet"), "unauthorized");
    // A ban after that is told to the session they had.
    assert_eq!(left.send(ban("ban-2"))["ok"], true);
    right.reject(auth("tablet"), "unauthorized: banned");

    // Another Discord account behind the same row is somebody else.
    let db = fixture.database();
    db.collection::<Document>("members")
        .update_one(
            doc! {"_id": member_key(TARGET)},
            doc! {"$set":{"discord_id":"42"}},
        )
        .run()
        .checked();
    right.reject(auth("tablet"), "unauthorized");
}
