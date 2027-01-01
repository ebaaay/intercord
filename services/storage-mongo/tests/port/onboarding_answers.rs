//! What members answer: who is asked, which channels they get, what an answer
//! never tells or gives, and what goes with the member.
use super::message_reactions::while_reading;
use super::onboarding::*;
use super::*;

pub fn mine(seed: &str) -> Value {
    json!({"op":"onboarding_mine","session":hash(seed),"guild":discord_guild::id(COMMUNITY)})
}

/// An answer on top of what the member has read.
pub fn answer(seed: &str, (revision, of): (i64, i64), options: &[&Value]) -> Value {
    json!({"op":"onboarding_answer","session":hash(seed),"guild":discord_guild::id(COMMUNITY),
        "revision":revision,"onboarding_revision":of,"onboarding_responses":options,
        "added_channel_ids":[],"removed_channel_ids":[],"show_all_channels":false})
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
fn asked(fixture: &Fixture) -> (Port, [Value; 2]) {
    let mut port = start(fixture);
    ok(&mut port, save("ann", "setup", setup()));
    ok(&mut port, proof(&member("new"), "new", Some(0)));
    let options = shown(&mut port, "new")["prompts"][0]["options"].clone();
    (port, [0, 1].map(|n| options[n]["id"].clone()))
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn who_joins_is_asked_and_gets_the_chosen_channels() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, [games, art]) = asked(&fixture);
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

    let request = answer("new", (0, 1), &[&games]);
    let mut first = Value::Null;
    let reads = fixture.profiled(|| first = ok(&mut port, request.clone())["responses"].clone());
    for read in &reads {
        let plan = read.get_str("planSummary").unwrap_or_default();
        assert!(
            !plan.contains("COLLSCAN"),
            "reads other communities: {read}"
        );
    }
    assert_eq!(
        (&first["pending"], &first["revision"]),
        (&json!(false), &json!(1))
    );
    assert_eq!(first["onboarding_responses"], json!([games]));
    assert_eq!(list(&first), and(&["games"]));
    // Lost on the way and sent again: nothing happens twice.
    assert_eq!(ok(&mut port, request)["responses"], first);
    assert_eq!(state(&mut port, "new"), first);
    // Another device that read before that.
    port.reject(answer("new", (0, 1), &[&art]), "conflict");

    // Their own choice of a channel wins over the answers and the first list.
    let mut both = answer("new", (1, 1), &[&art, &games]);
    both["added_channel_ids"] = channels(&["quiet"]);
    both["removed_channel_ids"] = channels(&["news", "art"]);
    let reply = ok(&mut port, both.clone())["responses"].clone();
    let mut expected = and(&["games", "quiet"]);
    expected.retain(|id| id != "news");
    assert_eq!(list(&reply), expected);
    both["revision"] = json!(2);
    both["show_all_channels"] = json!(true);
    let reply = ok(&mut port, both)["responses"].clone();
    assert_eq!(
        (&reply["channel_ids"], &reply["revision"]),
        (&json!(null), &json!(3))
    );

    // Bob answers by himself. Nobody else's answers change.
    let bob = ok(&mut port, answer("bob", (0, 1), &[]))["responses"].clone();
    assert_eq!(list(&bob), and(&[]));
    assert_eq!(state(&mut port, "new"), reply);
    assert_eq!(rows(&db).len(), 2);
    let logged = db.collection::<Document>("audit_log");
    let theirs = logged.count_documents(doc! {"actor":{"$ne":member("ann")},"action":{"$gte":163}});
    assert_eq!(
        theirs.run().checked(),
        0,
        "what members answer is not logged"
    );
    // The same after a restart.
    drop(port);
    let mut port = Port::start(&fixture);
    ok(&mut port, proof(&member("new"), "again", None));
    assert_eq!(state(&mut port, "again"), reply);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_answer_fits_the_questions() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, [games, art]) = asked(&fixture);
    let good = answer("new", (0, 1), &[&games]);
    for (field, bad, error) in [
        ("onboarding_responses", json!(["7"]), "invalid"),
        ("onboarding_responses", json!([games, games]), "invalid"),
        ("onboarding_responses", json!([1]), "invalid"),
        ("added_channel_ids", json!(["general"]), "invalid"),
        ("added_channel_ids", channels(&["top"]), "invalid"),
        ("added_channel_ids", channels(&["art", "art"]), "invalid"),
        ("removed_channel_ids", channels(&["nowhere"]), "invalid"),
        ("unknown", json!(1), "invalid"),
        ("revision", json!(-1), "invalid"),
        ("revision", json!(1), "conflict"),
        ("onboarding_revision", json!(0), "conflict"),
        ("onboarding_revision", json!(2), "conflict"),
        ("guild", json!("7"), "not_found"),
    ] {
        let what = format!("{field} {bad}");
        let reply = port.send(with(good.clone(), field, bad));
        assert_eq!(reply, json!({"ok":false,"error":error}), "{what}");
    }
    let mut twice = with(good.clone(), "added_channel_ids", channels(&["art"]));
    twice["removed_channel_ids"] = channels(&["art"]);
    port.reject(twice, "invalid");
    assert_eq!(state(&mut port, "new")["pending"], true);

    // One answer at most, and one at least. A question for later holds up nobody.
    let strict = |id: &Value| {
        let mut one = setup()["prompts"][0].clone();
        one["id"] = id.clone();
        one["single_select"] = json!(true);
        one["required"] = json!(true);
        let options = one["options"].as_array_mut().unwrap().iter_mut();
        options
            .zip([&games, &art])
            .for_each(|(option, id)| option["id"] = id.clone());
        let mut later = question("Later?", json!([option("One", &["one"])]));
        later["required"] = json!(true);
        later["in_onboarding"] = json!(false);
        json!({"prompts":[one, later]})
    };
    let id = shown(&mut port, "ann")["prompts"][0]["id"].clone();
    // Somebody who had answered before is not held up by it.
    ok(&mut port, answer("bob", (0, 1), &[]));
    ok(&mut port, answer("gil", (0, 1), &[&games, &art]));
    ok(&mut port, save("ann", "strict", strict(&id)));
    port.reject(answer("new", (0, 2), &[]), "invalid");
    port.reject(answer("new", (0, 2), &[&games, &art]), "invalid");
    port.reject(answer("new", (0, 1), &[&games]), "conflict");
    let adds = with(
        answer("bob", (1, 2), &[]),
        "added_channel_ids",
        channels(&["quiet"]),
    );
    assert_eq!(list(&ok(&mut port, adds)["responses"]), and(&["quiet"]));
    // Nor by two answers from when it took several. Another answer has to fit.
    let mut less = answer("gil", (1, 2), &[&games, &art]);
    less["removed_channel_ids"] = channels(&["art"]);
    let less = ok(&mut port, less)["responses"].clone();
    assert_eq!(list(&less), and(&["games", "quiet"]));
    ok(&mut port, answer("gil", (2, 2), &[&art]));
    port.reject(answer("gil", (3, 2), &[&games, &art]), "invalid");
    ok(&mut port, answer("new", (0, 2), &[&games]));
    port.reject(answer("new", (1, 2), &[]), "invalid");

    // An option that is gone is no answer any more.
    let only = json!({"prompts":[question("New?", json!([option("Art", &["art"])]))]});
    ok(&mut port, save("ann", "only", only));
    let now = state(&mut port, "new");
    assert_eq!(
        (&now["onboarding_responses"], &now["pending"]),
        (&json!([]), &json!(false))
    );
    assert_eq!(list(&now), and(&[]));
    // While it is off, everything is shown and nothing can be answered.
    ok(&mut port, save("ann", "off", json!({"enabled":false})));
    let now = state(&mut port, "new");
    assert_eq!(
        (&now["enabled"], &now["channel_ids"]),
        (&json!(false), &json!(null))
    );
    port.reject(answer("new", (1, 4), &[]), "conflict");
    // Who joins then is not asked later either.
    ok(&mut port, proof(&member("late"), "late", Some(0)));
    assert_eq!(rows(&db).len(), 3);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_answer_gives_no_right_and_tells_of_no_hidden_channel() {
    let fixture = Fixture::create();
    let (mut port, [games, art]) = asked(&fixture);
    let rights = |port: &mut Port| {
        let seen = ok(port, json!({"op":"channels","session":hash("new")}));
        seen["channels"].clone()
    };
    let before = rights(&mut port);
    let mut request = answer("new", (0, 1), &[&games, &art]);
    for field in ["added_channel_ids", "removed_channel_ids"] {
        let hidden = port.send(with(request.clone(), field, channels(&["secret"])));
        let unknown = port.send(with(request.clone(), field, channels(&["nowhere"])));
        assert_eq!((&hidden["error"], &hidden), (&json!("invalid"), &unknown));
    }
    request["added_channel_ids"] = channels(&["quiet", "one"]);
    ok(&mut port, request);
    assert_eq!(rights(&mut port), before);
    port.reject(
        json!({"op":"history","session":hash("new"),"channel":"secret"}),
        "denied",
    );

    // Hidden later, from everybody or only from them.
    let hide = |port: &mut Port, seed: &str, rules: &[(&str, &str, u64)]| {
        let request = roles(port, seed, &[("ann", "editor"), ("new", "blind")], rules);
        ok(port, request);
    };
    hide(
        &mut port,
        "owner",
        &[
            ("art", "everyone", 1 << 10),
            ("quiet", "blind", 1 << 10),
            ("games", "blind", 1 << 10),
        ],
    );
    let now = state(&mut port, "new");
    assert_eq!(list(&now), and(&[]));
    let all = format!("{now} {}", shown(&mut port, "new"));
    for id in ["art", "quiet", "games", "secret"] {
        assert!(!all.contains(&channel(id)), "{id}");
    }
    // The answers to what they cannot see are gone as well.
    assert_eq!(
        (&now["onboarding_responses"], &now["added_channel_ids"]),
        (&json!([]), &channels(&["one"]))
    );
    port.reject(answer("new", (1, 1), &[&games]), "invalid");
    // What is there again counts again.
    hide(&mut port, "owner", &[]);
    assert_eq!(
        list(&state(&mut port, "new")),
        and(&["art", "games", "quiet"])
    );

    // A timeout stops nobody in the questions.
    ok(
        &mut port,
        apply_timeout("owner", &member("new"), 1, 600, "t"),
    );
    ok(&mut port, answer("new", (1, 1), &[&games]));
    assert_eq!(list(&state(&mut port, "new")), and(&["games"]));

    // Answers share the allowance of reactions.
    let limited = (2..100).find_map(|at| {
        let options: &[&Value] = if at % 2 == 0 { &[] } else { &[&games] };
        let reply = port.send(answer("new", (at, 1), options));
        rate_limited(&reply).map(|_| at)
    });
    assert!(limited.is_some_and(|at| at > 5), "{limited:?}");
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn answers_go_with_the_membership() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, [games, _]) = asked(&fixture);
    let person = member("new");
    let mut at = 1;
    let mut seed = "new".to_owned();
    for end in ["leave", "kick", "ban"] {
        ok(&mut port, answer(&seed, (0, 1), &[&games]));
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
    ok(&mut port, answer("kim", (0, 1), &[&games]));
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

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_answer_meets_others_at_the_same_moment() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let (mut port, [games, art]) = asked(&fixture);
    let mut other = second(&fixture);
    ok(&mut other, proof(&member("new"), "new-2", None));
    let refused = |error: &str| json!({"ok":false,"error":error});

    // Two devices of one member.
    let (first, late, met) = while_committing(
        &server_admin(&fixture),
        (&mut port, answer("new", (0, 1), &[&art])),
        (&mut other, answer("new-2", (0, 1), &[&games])),
    );
    assert_eq!((&first["responses"]["revision"], met), (&json!(1), true));
    assert_eq!(late, refused("conflict"));

    let hidden = roles(
        &mut other,
        "owner-2",
        &MEMBERS,
        &[("games", "everyone", 1 << 10)],
    );
    let mut during = while_reading(&fixture, "onboarding_answers", (&mut port, &mut other));
    // The questions change, a chosen channel is hidden, and the member is kicked.
    let request = answer("new", (1, 1), &[&games]);
    assert_eq!(
        during(
            request,
            save(
                "ann-2",
                "b",
                json!({"prompts":[setup()["prompts"][0], 
        question("More?", json!([option("One", &["one"])]))]})
            )
        ),
        refused("conflict")
    );
    assert_eq!(
        during(answer("new", (1, 2), &[&games]), hidden),
        refused("invalid")
    );
    let kicked = kick("owner-2", &member("new"), 1, "k");
    assert_eq!(
        during(answer("new", (1, 2), &[]), kicked),
        json!({"ok":false,"error":"unauthorized","because":"kicked"})
    );
    drop(during);
    assert!(rows(&db).is_empty());
}

#[test]
#[ignore = "requires pinned MongoDB and Phoenix dependencies"]
fn onboarding_over_http() {
    use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    // The gateway checks the form of a member's key, so these have real ones.
    let id = |name: &str| {
        let digest = hex::decode(hash(name)).unwrap();
        format!("m_{}", URL_SAFE_NO_PAD.encode(digest))
    };
    for (name, _) in MEMBERS {
        ok(&mut port, proof(&id(name), name, Some(0)));
    }
    set_up(&mut port, &id);
    drop(port);
    let token = |name: &str| {
        let digest = hex::decode(hash(&format!("gateway-{name}"))).unwrap();
        URL_SAFE_NO_PAD.encode(digest)
    };
    let sign_in = |name: &str, suffix: &str, revision| {
        proof(&id(name), &token(&format!("{name}{suffix}")), revision)
    };
    let enter: Vec<_> = MEMBERS
        .iter()
        .map(|(name, _)| sign_in(name, "", None))
        .collect();
    let again = [sign_in("owner", "-2", None), sign_in("new", "-2", None)];
    let names = [
        "owner", "ann", "gil", "rob", "bob", "new", "owner-2", "new-2", "new-3",
    ];
    let tokens: serde_json::Map<_, _> = names
        .iter()
        .map(|name| ((*name).to_owned(), json!(token(name))))
        .collect();
    let all = OPEN.iter().chain(&["games", "art", "secret"]);
    let ids: serde_json::Map<_, _> = all
        .map(|name| ((*name).to_owned(), json!(channel(name))))
        .collect();
    let input = fixture.dir.join("onboarding.json");
    let people = json!({"enter":enter,"late":[sign_in("new", "", Some(0))],"again":again,
        "back":[sign_in("new", "-3", Some(2))],"tokens":tokens,"channels":ids,"new":id("new"),
        "guild":discord_guild::id(COMMUNITY)});
    fs::write(&input, people.to_string()).unwrap();
    let mut mix = std::process::Command::new("mix");
    fixture.configure(&mut mix);
    let output = mix
        .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../elixir/gateway"))
        .env("MIX_ENV", "test")
        .args(["run", "--no-start"])
        .arg(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/tests/port/onboarding.exs"
        ))
        .arg(env!("CARGO_BIN_EXE_intercord-mongo"))
        .arg(input)
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
}
