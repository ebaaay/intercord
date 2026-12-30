//! One check of a channel for many signed-in members.
use super::*;

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn one_question_answers_like_channel_read_for_every_member() {
    let fixture = Fixture::create();
    let id = |ch: char| format!("m_{}", ch.to_string().repeat(43));
    let (mut port, mut other) = (Port::start(&fixture), Port::start(&fixture));
    let people = [
        ('a', "owner"),
        ('b', "crew"),
        ('c', "plain"),
        ('d', "timed-out"),
        ('e', "kicked"),
        ('f', "gone"),
        ('b', "crew-phone"),
    ];
    for (nth, (person, seed)) in people.into_iter().enumerate() {
        let joins = (nth < 6).then_some(0);
        assert_eq!(port.send(proof(&id(person), seed, joins))["active"], true);
    }
    assert_eq!(
        other.send(proof(&id('a'), "moderator", None))["active"],
        true
    );
    let role = |id: &str, position: u16, permissions: u64| {
        json!({"id":id,"name":id,"position":position,"color":null,"hoist":false,
            "permissions":permissions.to_string()})
    };
    let made = port.send(json!({
        "op":"replace_roles","session":hash("owner"),"revision":0,
        "roles":[role("everyone", 0, 68_608), role("crew", 1, 0)],
        "assignments":[{"member":id('b'),"generation":1,"roleIds":["crew"]}],
        "channels":[{"id":"general","overwrites":[]}]
    }));
    assert_eq!(made, json!({"ok":true,"revision":1}));
    let view = (1_u64 << 10).to_string();
    let channel = |id: &str, kind: &str, position: u16, overwrites: Value| {
        json!({"id":id,"name":id,"type":kind,"parentId":null,"position":position,"topic":null,
            "slowmode":0,"permissionsMode":"custom","overwrites":overwrites})
    };
    let hidden = json!([
        {"type":"role","id":"everyone","generation":null,"allow":"0","deny":view},
        {"type":"role","id":"crew","generation":null,"allow":view,"deny":"0"}
    ]);
    let channels = json!([
        channel("general", "text", 0, json!([])),
        channel("crew-only", "announcement", 1, hidden),
        channel("talk", "voice", 2, json!([]))
    ]);
    let made = port.send(replace_channels("owner", 1, channels));
    assert_eq!(made, json!({"ok":true,"revision":2}));

    let ask = |port: &mut Port, channel: &str, seeds: &[&str]| {
        let sessions: Vec<_> = seeds.iter().map(|seed| hash(seed)).collect();
        port.send(json!({"op":"channel_readers","channel":channel,"sessions":sessions}))
    };
    let everybody = [
        "owner",
        "crew",
        "plain",
        "timed-out",
        "kicked",
        "gone",
        "crew-phone",
        "nobody",
    ];
    // The answer is the one that each of them would get.
    let same = |port: &mut Port, channel: &str, expected: [bool; 8]| {
        let answer = json!({"ok":true,"allowed":expected});
        assert_eq!(ask(port, channel, &everybody), answer, "{channel}");
        for (seed, expected) in everybody.iter().zip(expected) {
            let one = json!({"op":"channel_read","session":hash(seed),"channel":channel});
            assert_eq!(port.send(one)["ok"], expected, "{channel} {seed}");
        }
    };
    let (yes, no) = (true, false);
    same(
        &mut port,
        "general",
        [yes, yes, yes, yes, yes, yes, yes, no],
    );
    same(&mut port, "crew-only", [yes, yes, no, no, no, no, yes, no]);
    same(&mut port, "talk", [no; 8]);
    same(&mut port, "missing", [no; 8]);

    // Another worker changes rights. This one keeps the sign-ins in its memory.
    let timeout = apply_timeout("moderator", &id('d'), 1, 600, "t-1");
    assert_eq!(other.send(timeout)["ok"], true);
    assert_eq!(
        other.send(kick("moderator", &id('e'), 1, "k-1"))["ok"],
        true
    );
    let left = port.send(json!({"op":"revoke","session":hash("gone")}));
    assert_eq!(left["ok"], true);
    let back = other.send(proof(&id('e'), "back", Some(2)));
    assert_eq!(
        back["revision"], 3,
        "a new membership does not revive an old sign-in"
    );
    let expected = json!({"ok":true,"allowed":[yes, yes, yes, yes, no, no, yes, no]});
    assert_eq!(ask(&mut port, "general", &everybody), expected);
    assert_eq!(
        ask(&mut other, "general", &["back", "crew"]),
        json!({"ok":true,"allowed":[true, false]}),
        "each worker knows its own sign-ins"
    );

    // A live socket keeps the sign-in's ID, which a renewal does not change.
    let auth = port.send(json!({"op":"auth","session":hash("crew")}));
    let by_id = json!({"op":"channel_readers","channel":"crew-only","sessions":[auth["sign_in"]]});
    assert_eq!(port.send(by_id), json!({"ok":true,"allowed":[true]}));

    // A Discord account that was bound to somebody else ends the right as well.
    let members = fixture.database().collection::<Document>("members");
    let bind = |discord_id: &str| {
        members
            .update_one(
                doc! {"_id":member_key(&id('c'))},
                doc! {"$set":{"discord_id":discord_id}},
            )
            .run()
            .checked();
    };
    for (discord_id, may) in [("7", false), (&canonical(&id('c')), true)] {
        bind(discord_id);
        assert_eq!(
            ask(&mut port, "general", &["plain", "crew"]),
            json!({"ok":true,"allowed":[may, true]})
        );
    }

    for sessions in [json!([]), json!(vec![hash("crew"); 257]), json!(["crew"])] {
        let request = json!({"op":"channel_readers","channel":"general","sessions":sessions});
        port.reject(request, "invalid");
    }
    let request = json!({"op":"channel_readers","channel":"a/b","sessions":[hash("crew")]});
    port.reject(request, "invalid");
}

#[test]
#[ignore = "supply a pinned local mongod for the private temporary server"]
fn a_full_question_reads_as_often_as_one_for_a_single_member() {
    let fixture = Fixture::create();
    let mut port = Port::start(&fixture);
    let seeds: Vec<_> = (0..40).map(|n| format!("s-{n}")).collect();
    for (n, seed) in seeds.iter().enumerate() {
        let joined = port.send(proof(&format!("m_{n:043}"), seed, Some(0)));
        assert_eq!(joined["active"], true);
    }
    let mut reads = |asked: usize| {
        let sessions: Vec<_> = (0..asked).map(|n| hash(&seeds[n % seeds.len()])).collect();
        let request = json!({"op":"channel_readers","channel":"general","sessions":sessions});
        let entries = fixture.profiled(|| {
            let answer = port.send(request);
            assert_eq!(answer["allowed"], json!(vec![true; asked]));
        });
        entries
            .iter()
            .filter(|entry| entry.get_str("op") == Ok("query"))
            .count()
    };
    let one = reads(1);
    assert!((1..=5).contains(&one), "{one} reads");
    assert_eq!(reads(256), one);
}
