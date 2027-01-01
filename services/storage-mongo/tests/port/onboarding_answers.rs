//! Who is asked the questions, and what goes with the member.
use super::onboarding::*;
use super::*;

pub fn mine(seed: &str) -> Value {
    json!({"op":"onboarding_mine","session":hash(seed),"guild":discord_guild::id(COMMUNITY)})
}

#[track_caller]
fn state(port: &mut Port, seed: &str) -> Value {
    ok(port, mine(seed))["responses"].clone()
}

/// The row of a member who answered with nothing, where nobody is asked.
pub fn keep(db: &Database, community: &str, member: &str) {
    let key = doc! {"origin":ORIGIN,"community":community,"member":member};
    let wishes = doc! {"options":[],"added":["general"],"removed":[],"all":false};
    db.collection::<Document>("onboarding_answers")
        .insert_one(doc! {"_id":key,"generation":1_i64,"revision":1_i64,"wishes":wishes})
        .run()
        .checked();
}

/// The list of the member, by the names of this test.
#[track_caller]
fn list(reply: &Value) -> Vec<String> {
    let ids = reply["channel_ids"]
        .as_array()
        .unwrap_or_else(|| panic!("{reply}"));
    let all = ["games", "art", "quiet", "secret"].into_iter().chain(OPEN);
    let mut found: Vec<_> = all
        .filter(|id| ids.contains(&json!(channel(id))))
        .map(str::to_owned)
        .collect();
    assert_eq!(found.len(), ids.len(), "{reply}");
    found.sort_unstable();
    found
}

fn and(more: &[&str]) -> Vec<String> {
    let mut all: Vec<_> = OPEN.iter().chain(more).map(|id| (*id).to_owned()).collect();
    all.sort_unstable();
    all
}

fn rows(db: &Database) -> Vec<Document> {
    let rows = db.collection::<Document>("onboarding_answers");
    rows.find(doc! {})
        .run()
        .checked()
        .map(Checked::checked)
        .collect()
}

/// Onboarding is on, and "new" has joined since.
fn asked(fixture: &Fixture) -> Port {
    let mut port = start(fixture);
    ok(&mut port, save("ann", "setup", setup()));
    ok(&mut port, proof(&member("new"), "new", Some(0)));
    port
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn who_joins_is_asked() {
    let fixture = Fixture::create();
    let mut port = asked(&fixture);
    // Who was there before is not asked and sees everything.
    let bob = state(&mut port, "bob");
    assert_eq!(
        bob,
        json!({"guild_id":discord_guild::id(COMMUNITY),"intercord_id":member("bob"),
        "enabled":true,"pending":false,"onboarding_responses":[],"added_channel_ids":[],
        "removed_channel_ids":[],"show_all_channels":false,"channel_ids":null,"revision":0,
        "onboarding_revision":1})
    );
    let new = state(&mut port, "new");
    assert_eq!(
        (&new["pending"], &new["revision"]),
        (&json!(true), &json!(0))
    );
    assert_eq!(list(&new), and(&[]));

    // The same after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    ok(&mut port, proof(&member("new"), "again", None));
    assert_eq!(state(&mut port, "again"), new);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn answers_go_with_the_membership() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = asked(&fixture);
    let person = member("new");
    let mut at = 1;
    let mut seed = "new".to_owned();
    for end in ["leave", "kick", "ban"] {
        assert_eq!(rows(&db).len(), 1);
        let request = match end {
            "leave" => json!({"op":"leave","session":hash(&seed)}),
            "kick" => kick("owner", &person, at, "kick"),
            _ => json!({"op":"ban","session":hash("owner"),"target":person,"request_id":"ban"}),
        };
        ok(&mut port, request);
        assert!(rows(&db).is_empty(), "{end}");
        assert_eq!(port.send(mine(&seed))["error"], "unauthorized");
        if end == "ban" {
            break;
        }
        at += 2;
        seed = format!("new-{at}");
        ok(&mut port, proof(&person, &seed, Some(at - 1)));
        let now = state(&mut port, &seed);
        assert_eq!(
            (&now["pending"], &now["revision"]),
            (&json!(true), &json!(0)),
            "{end}"
        );
    }

    // A worker from before leaves the row. It counts for nothing, and the next
    // joining replaces it.
    ok(&mut port, proof(&member("kim"), "kim", Some(0)));
    let old = rows(&db).remove(0);
    ok(&mut port, json!({"op":"leave","session":hash("kim")}));
    let answers = db.collection::<Document>("onboarding_answers");
    answers.insert_one(&old).run().checked();
    let output = command(&fixture).arg("--verify").output().unwrap();
    let note =
        "Note onboarding_answers: answers of an earlier membership, which an older worker left: 1";
    assert!(output.status.success() && String::from_utf8_lossy(&output.stdout).contains(note));
    ok(&mut port, proof(&member("kim"), "kim-2", Some(2)));
    assert_eq!(state(&mut port, "kim-2")["pending"], true);
    answers.delete_many(doc! {}).run().checked();
    answers.insert_one(&old).run().checked();
    let now = state(&mut port, "kim-2");
    assert_eq!(
        (&now["pending"], &now["channel_ids"]),
        (&json!(false), &json!(null))
    );
    answers.delete_many(doc! {}).run().checked();

    // Questions that cannot be read keep nobody out.
    let questions = db.collection::<Document>("onboarding");
    let broken = questions.update_one(doc! {}, doc! {"$set":{"setup.questions":7}});
    assert_eq!(broken.run().checked().modified_count, 1);
    ok(&mut port, proof(&member("lee"), "lee", Some(0)));
    port.reject(mine("lee"), "unavailable");
    fixture.skip_final_check("the questions were broken on purpose");
}
