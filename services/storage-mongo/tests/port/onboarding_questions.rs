//! The questions of onboarding: what they may say, which are offered, their
//! numbers, repeats and the audit log.
use super::onboarding::*;
use super::{custom_emoji, discord_history::scoped_id, *};
use mongodb::bson::Bson;

/// The entries about onboarding, the oldest first: action, target and changes.
fn entries(db: &Database) -> Vec<(i32, Option<String>, Vec<String>)> {
    let log = db.collection::<Document>("audit_log");
    let found = log.find(doc! {"action":{"$gte":163,"$lte":167}});
    let found = found.sort(doc! {"createdAt":1,"action":1}).run().checked();
    let text = |value: Option<&Bson>| match value {
        None => "-".to_owned(),
        Some(Bson::String(text)) => text.clone(),
        Some(other) => other.to_string(),
    };
    let entry = |row: Document| {
        assert_eq!(row.get_str("actor"), Ok(member("ann").as_str()));
        let changes = row.get_array("changes").unwrap().iter();
        let changes = changes.map(|change| {
            let change = change.as_document().unwrap();
            let [old, new] = ["old", "new"].map(|side| text(change.get(side)));
            format!("{}: {old} > {new}", change.get_str("key").unwrap())
        });
        let target = row.get_str("target").ok().map(str::to_owned);
        (row.get_i32("action").unwrap(), target, changes.collect())
    };
    found.map(|row| entry(row.checked())).collect()
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_save_has_discords_fields_and_limits() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    let art = || option("Art", &["art"]);
    let asks = |options: Value| json!({"prompts":[question("What?", options)]});
    let one = |field: &str, to: Value| asks(json!([with(art(), field, to)]));
    let of = |field: &str, to: Value| json!({"prompts":[with(question("What?", json!([art()])), field, to)]});
    let many = |count: usize, one: Value| json!(vec![one; count]);
    for (n, bad) in [
        json!({"prompts":many(4, question("What?", json!([art()])))}),
        asks(json!([])),
        asks(many(11, art())),
        of("title", json!("")),
        of("title", json!("x".repeat(101))),
        of("title", json!("two\nlines")),
        of("type", json!(2)),
        of("unknown", json!(1)),
        of("id", json!("abc")),
        of("id", json!(null)),
        of("required", json!(null)),
        json!({"prompts":[with(question("A", json!([art()])), "id", json!("1")),
            with(question("B", json!([art()])), "id", json!("1"))]}),
        one("title", json!("x".repeat(51))),
        one("description", json!("x".repeat(101))),
        one("channel_ids", json!([])),
        one("channel_ids", channels(&["secret"])),
        one("channel_ids", channels(&["art", "art"])),
        one("role_ids", json!([scoped_id(COMMUNITY, "role", "admin")])),
        one("unknown", json!(1)),
        one(
            "emoji",
            json!({"id":null,"name":"\u{1f3a8}","animated":false}),
        ),
        one("emoji_id", json!("1585000000000000000")),
        one("emoji_name", json!("art")),
        one("emoji_animated", json!(true)),
    ]
    .into_iter()
    .enumerate()
    {
        let reply = port.send(save("ann", &format!("bad-{n}"), bad.clone()));
        assert_eq!(reply, json!({"ok":false,"error":"invalid"}), "{bad}");
    }
    for field in [
        "type",
        "title",
        "single_select",
        "required",
        "in_onboarding",
        "options",
    ] {
        let mut less = question("What?", json!([art()]));
        less.as_object_mut().unwrap().remove(field);
        port.reject(save("ann", field, json!({"prompts":[less]})), "invalid");
    }
    assert_eq!(shown(&mut port, "ann")["intercord_revision"], 0);

    // The largest that fits, with an emoji of each kind.
    let retro = custom_emoji::add("owner", "retro", &custom_emoji::still("x"), "e");
    let retro = ok(&mut port, retro)["emoji"].clone();
    for (field, wrong) in [
        ("emoji_name", json!("other")),
        ("emoji_animated", json!(true)),
    ] {
        let wrong = with(with(art(), "emoji_id", retro.clone()), field, wrong);
        port.reject(save("ann", field, asks(json!([wrong]))), "invalid");
    }
    let mut wide = option(&"y".repeat(50), &["games", "art"]);
    wide["description"] = json!("z".repeat(100));
    let mut options = vec![wide; 10];
    options[0]["emoji_name"] = json!("\u{1f3a8}");
    options[1]["emoji_id"] = retro.clone();
    options[1]["emoji_name"] = json!("retro");
    options[2]["description"] = json!("");
    options[2]["role_ids"] = json!([]);
    let titled = "x".repeat(100);
    let largest = json!({"mode":0,"prompts":many(3, question(&titled, json!(options)))});
    let saved = ok(&mut port, save("ann", "largest", largest))["onboarding"].clone();
    let first = &saved["prompts"][0]["options"];
    assert_eq!(saved["prompts"].as_array().unwrap().len(), 3);
    assert_eq!(
        first[0]["emoji"],
        json!({"id":null,"name":"\u{1f3a8}","animated":false})
    );
    assert_eq!(
        first[1]["emoji"],
        json!({"id":retro,"name":"retro","animated":false})
    );
    assert_eq!(
        (first[2].get("emoji"), &first[2]["description"]),
        (None, &json!(null))
    );
    assert_eq!(first[2]["role_ids"], json!([]));
    let mut ids = std::collections::BTreeSet::new();
    for one in saved["prompts"].as_array().unwrap() {
        ids.insert(one["id"].as_str().unwrap());
        let options = one["options"].as_array().unwrap().iter();
        ids.extend(options.map(|option| option["id"].as_str().unwrap()));
    }
    assert_eq!(
        ids.len(),
        33,
        "every question and option has its own number"
    );
    // A deleted emoji is left out.
    let gone = custom_emoji::remove("owner", retro.as_str().unwrap(), "e-2");
    ok(&mut port, gone);
    let now = shown(&mut port, "ann");
    assert!(now["prompts"][0]["options"][1].get("emoji").is_none());
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn an_option_goes_with_its_channels() {
    let fixture = Fixture::create();
    let mut port = start(&fixture);
    ok(&mut port, save("ann", "a", setup()));
    let options = |port: &mut Port, seed: &str| {
        let prompts = shown(port, seed)["prompts"].clone();
        let options = prompts[0]["options"].as_array().cloned();
        let option = |one: Value| {
            let count = one["channel_ids"].as_array().unwrap().len();
            (one["title"].as_str().unwrap().to_owned(), count)
        };
        options
            .unwrap_or_default()
            .into_iter()
            .map(option)
            .collect::<Vec<_>>()
    };
    let hide = |port: &mut Port, rules: &[(&str, &str, u64)]| {
        let holders = [("ann", "editor"), ("bob", "blind")];
        let request = roles(port, "owner", &holders, rules);
        ok(port, request);
    };
    let [games, art] = [("Games", 1), ("Art", 2)].map(|(title, count)| (title.to_owned(), count));
    assert_eq!(options(&mut port, "bob"), [games.clone(), art.clone()]);
    // Hidden only from Bob, and then from everybody.
    hide(
        &mut port,
        &[("games", "blind", 1 << 10), ("art", "blind", 1 << 10)],
    );
    assert_eq!(options(&mut port, "bob"), [("Art".to_owned(), 1)]);
    assert_eq!(options(&mut port, "rob"), [games.clone(), art.clone()]);
    hide(&mut port, &[("games", "everyone", 1 << 10)]);
    assert_eq!(options(&mut port, "rob"), std::slice::from_ref(&art));
    assert_eq!(
        options(&mut port, "ann"),
        [("Games".to_owned(), 0), art.clone()]
    );
    // A question without an answer is not asked.
    let all = ["games", "art", "quiet"].map(|id| (id, "everyone", 1 << 10));
    hide(&mut port, &all);
    let now = shown(&mut port, "bob");
    assert_eq!(
        (&now["enabled"], &now["prompts"]),
        (&json!(true), &json!([]))
    );
    hide(&mut port, &[]);
    assert_eq!(options(&mut port, "bob"), [games, art]);
}

#[test]
#[ignore = "requires pinned MongoDB"]
fn a_repeated_save_happens_and_is_logged_once() {
    let fixture = Fixture::create();
    let db = fixture.database();
    let mut port = start(&fixture);
    let mut other = second(&fixture);
    // The commit took effect, and nobody learned of it. The repeat finds it.
    let first = save("ann", "a", setup());
    undecided(&fixture, &mut port, first.clone());
    let (reply, _) = within(&mut port, HELD_MS, first.clone());
    assert_eq!(
        (&reply["ok"], &reply["changed"], &reply["retry"]),
        (&json!(true), &json!(false), &json!(true))
    );
    let now = reply["onboarding"].clone();
    assert_eq!(now["intercord_revision"], 1);
    // The same content under another ID changes nothing and keeps every number,
    // although the questions came without any.
    let same = ok(&mut other, save("ann-2", "b", setup()));
    assert_eq!(
        (&same["changed"], &same["onboarding"]),
        (&json!(false), &now)
    );
    // The ID means one request of one member.
    port.reject(save("ann", "a", json!({"enabled":false})), "conflict");
    port.reject(save("owner", "a", setup()), "conflict");

    // Only what has another content gets another number.
    let was = &now["prompts"][0];
    let (asked, games, art) = (
        &was["id"],
        &was["options"][0]["id"],
        &was["options"][1]["id"],
    );
    let mut edited = setup()["prompts"][0].clone();
    edited["id"] = asked.clone();
    edited["title"] = json!("What now?");
    edited["options"][0]["title"] = json!("Play");
    edited["options"][0]["id"] = games.clone();
    edited["options"]
        .as_array_mut()
        .unwrap()
        .push(option("More", &["one"]));
    let second = question("Later?", json!([option("No", &["two"])]));
    let change = json!({"revision":1,"prompts":[with(second, "id", json!("1")), edited],
        "default_channel_ids":channels(&["art", "general", "one", "two", "three", "help", "news"])});
    let after = ok(&mut port, save("ann", "c", change.clone()))["onboarding"].clone();
    let [later, kept] = [&after["prompts"][0], &after["prompts"][1]];
    assert_eq!(
        (
            &kept["id"],
            &kept["options"][0]["id"],
            &kept["options"][1]["id"]
        ),
        (asked, games, art)
    );
    assert_ne!(later["id"], "1", "the host numbers what is new");
    assert_eq!(after["intercord_revision"], 2);
    // From an old page, and without a revision, as Discord's own clients.
    port.reject(save("ann", "d", change), "conflict");
    ok(&mut port, save("ann", "e", json!({"prompts":[]})));
    ok(&mut port, save("ann", "f", json!({})));

    let text = |id: &Value| Some(id.as_str().unwrap().to_owned());
    let found = entries(&db);
    let added = |id: &&str| format!("default_channel_ids: - > {id}");
    let fresh: Vec<_> = ["enabled: - > true".to_owned()]
        .into_iter()
        .chain(OPEN.iter().map(added))
        .collect();
    let strings = |list: &[&str]| list.iter().map(|one| (*one).to_owned()).collect::<Vec<_>>();
    assert_eq!(found.len(), 7, "{found:?}");
    assert_eq!(
        found[0],
        (
            163,
            text(asked),
            strings(&[
                "title: - > What do you like?",
                "type: - > 0",
                "single_select: - > false",
                "required: - > false",
                "in_onboarding: - > true",
                "options: - > Games: games",
                "options: - > Art: art, quiet"
            ])
        )
    );
    assert_eq!(found[1], (166, None, fresh));
    assert_eq!((found[2].0, &found[2].1), (163, &text(&later["id"])));
    assert_eq!(
        found[3],
        (
            164,
            text(asked),
            strings(&[
                "title: What do you like? > What now?",
                "options: Games: games > Play: games",
                "options: - > More: one"
            ])
        )
    );
    assert_eq!(
        found[4],
        (
            167,
            None,
            strings(&[
                "default_channel_ids: talk > -",
                "default_channel_ids: - > art"
            ])
        )
    );
    let last: Vec<_> = found[5..].iter().map(|(action, ..)| *action).collect();
    assert_eq!(last, [165, 165], "{found:?}");

    // The row, its receipt and its entries are saved together or not at all.
    fixture.fail_commands(
        doc! {"times": 1},
        doc! {"failCommands":["insert"],"namespace":"intercord.audit_log","errorCode":8000},
    );
    port.reject(save("ann", "g", json!({"enabled":false})), "unavailable");
    fixture.fail_commands("off", doc! {});
    assert_eq!(shown(&mut port, "ann")["intercord_revision"], 3);
    assert!(!verified(&fixture).contains("onboarding"));

    // Ten changes in ten seconds. What changes nothing does not count.
    forget_the_limit(&db);
    for n in 0..10 {
        let flag = json!({"enabled":n % 2 == 1});
        ok(&mut port, save("ann", &format!("h-{n}"), flag));
    }
    ok(&mut port, save("ann", "i", json!({"enabled":true})));
    port.limited(save("ann", "j", json!({"enabled":false})));
}
