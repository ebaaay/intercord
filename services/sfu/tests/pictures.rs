//! Cameras and screens: who sees which one, and when that stops.

mod support;

use std::time::{Duration, Instant};

use intercord_sfu::config::Limits;
use serde_json::{Value, json};
use support::*;

fn voice(channel: &str) -> Value {
    claims("one", channel, "publish")
}

/// Packets that arrive in order and without a hole.
fn assert_whole(client: &Client) {
    for (index, heard) in client.heard.iter().enumerate() {
        assert_eq!(heard.seq, 1 + index as u64);
    }
}

#[test]
fn a_viewer_sees_the_picture_it_asked_for_and_nobody_else_does() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (ann, ben, eve) = (voice("voice"), voice("voice"), voice("other"));
    let mut clients = vec![
        join_with(&mut gateway, 1, &ann),
        join_with(&mut gateway, 2, &ben),
        join_with(&mut gateway, 3, &eve),
        picture(&mut gateway, 11, &ann, "camera", "send"),
        picture(&mut gateway, 12, &ann, "screen", "send"),
        // The same channel has its pictures, and another channel its own.
        picture(&mut gateway, 13, &eve, "camera", "send"),
    ];
    clients.push(picture(&mut gateway, 21, &ben, "camera", "watch"));
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "the camera", |_, c| {
        c[6].count(11) >= 60
    });
    let camera = &clients[6];
    assert!(camera.heard.iter().all(|heard| heard.from == 11));
    assert!(camera.heard[0].key, "it starts with a key frame");
    assert_whole(camera);

    // Somebody who comes later does not have to wait for a key frame, and has
    // the numbers from the start.
    let came = Instant::now();
    clients.push(picture(&mut gateway, 22, &ben, "screen", "watch"));
    clients.push(picture(&mut gateway, 23, &ann, "camera", "watch"));
    until(&mut gateway, &mut clients, "both pictures", |_, c| {
        c[7].count(12) >= 20 && c[8].count(11) >= 20
    });
    assert!(
        came.elapsed() < Duration::from_secs(4),
        "{:?}",
        came.elapsed()
    );
    for (viewer, from) in [(7, 12), (8, 11)] {
        assert!(clients[viewer].heard.iter().all(|heard| heard.from == from));
        assert!(clients[viewer].heard[0].key);
        assert_whole(&clients[viewer]);
    }
    // The voice seats got only voices, and the call does not count pictures.
    assert!(clients[0].heard.iter().all(|heard| heard.from == 2));
    assert!(clients[2].heard.is_empty());
    let health = gateway.ask(json!({"type": "health"}));
    assert_eq!((&health["seats"], &health["rooms"]), (&json!(3), &json!(2)));
    assert!(!gateway.saw("speaking", &clients[3].seat));
}

#[test]
fn a_lost_packet_is_sent_again() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (ann, ben) = (voice("voice"), voice("voice"));
    let mut clients = vec![
        join_with(&mut gateway, 1, &ann),
        join_with(&mut gateway, 2, &ben),
        picture(&mut gateway, 11, &ann, "screen", "send"),
    ];
    clients.push(picture(&mut gateway, 21, &ben, "screen", "watch"));
    until(&mut gateway, &mut clients, "the screen", |_, c| {
        c[3].count(11) >= 30
    });
    let (before, asked) = (clients[3].heard.len(), clients[2].asked.len());
    clients[3].lose = true;
    until(&mut gateway, &mut clients, "more of it", |_, c| {
        c[3].count(11) >= before + 60
    });
    let mut seqs: Vec<_> = clients[3].heard.iter().map(|heard| heard.seq).collect();
    let in_order = seqs.is_sorted();
    seqs.sort_unstable();
    assert!(!in_order, "one came late");
    assert!(seqs.iter().zip(1..).all(|(seq, expected)| *seq == expected));
    assert_eq!(clients[2].asked.len(), asked, "without a new key frame");
}

#[test]
fn a_grant_opens_only_what_it_names() {
    let sfu = Sfu::start(Limits {
        viewers_per_picture: 2,
        pictures: 5,
        seats: 6,
        seats_per_room: 6,
        ..Limits::default()
    });
    let mut gateway = sfu.gateway();
    let (_, audio) = Client::new(1, true);
    let (_, sending) = Client::picture(1, true);
    let (_, watching) = Client::picture(1, false);
    let people: Vec<Value> = (0..5).map(|_| voice("voice")).collect();
    let (ann, ben) = (&people[0], &people[1]);
    let mut code = |claims: &Value, offer: &str| {
        let reply = gateway.open(claims, offer);
        let code = reply["code"].as_str().unwrap_or("answer");
        code.to_owned()
    };
    let camera = picture_claims(ann, "camera", "send");
    assert_eq!(code(&camera, &sending), "unknown", "without a voice seat");
    for person in &people {
        assert_eq!(code(person, &audio), "answer");
    }

    // A voice grant opens no picture, and the other way round.
    assert_eq!(code(&voice("voice"), &sending), "offer");
    assert_eq!(code(&claims("one", "voice", "listen"), &watching), "offer");
    for (seat, offer) in [("send", &audio), ("watch", &audio), ("send", &watching)] {
        assert_eq!(
            code(&picture_claims(ann, "camera", seat), offer),
            if seat == "watch" { "unknown" } else { "offer" }
        );
    }
    // The voice seat must be of the same member, sign-in, membership and room.
    for (claim, value) in [
        ("member", ben["member"].clone()),
        ("session", ben["session"].clone()),
        ("generation", json!(2)),
        ("channel_id", json!("other")),
    ] {
        let mut wrong = picture_claims(ann, "camera", "send");
        wrong[claim] = value;
        assert_eq!(code(&wrong, &sending), "unknown", "{claim}");
    }

    let watch = |person: &Value, source: &str| picture_claims(person, source, "watch");
    assert_eq!(
        code(&watch(ben, "camera"), &watching),
        "unknown",
        "nobody sends"
    );
    assert_eq!(code(&camera, &sending), "answer");
    assert_eq!(code(&camera, &sending), "ended", "the same grant again");
    assert_eq!(code(&watch(ben, "screen"), &watching), "unknown");
    assert_eq!(
        code(&watch(ben, "camera"), &sending),
        "offer",
        "a viewer that sends"
    );
    // One camera and one screen in a room, whoever it is.
    for person in [ann, ben] {
        assert_eq!(
            code(&picture_claims(person, "camera", "send"), &sending),
            "limit"
        );
    }
    assert_eq!(
        code(&picture_claims(ann, "screen", "send"), &sending),
        "answer"
    );
    assert_eq!(
        code(&picture_claims(ben, "screen", "send"), &sending),
        "limit"
    );

    assert_eq!(code(&watch(ben, "camera"), &watching), "answer");
    assert_eq!(
        code(&watch(ben, "camera"), &watching),
        "limit",
        "twice the same"
    );
    assert_eq!(code(&watch(&people[2], "camera"), &watching), "answer");
    assert_eq!(
        code(&watch(&people[3], "camera"), &watching),
        "limit",
        "a third viewer"
    );
    assert_eq!(code(&watch(&people[3], "screen"), &watching), "answer");
    assert_eq!(
        code(&watch(&people[4], "screen"), &watching),
        "limit",
        "a sixth picture"
    );
    // All of that takes no place from voice.
    let late = gateway.open(&voice("voice"), &audio);
    assert_eq!(late["type"], "answer");
    for list in ["hears", "heard_by"] {
        assert_eq!(late[list].as_array().unwrap().len(), 5, "only voices");
    }

    // A picture has nothing to mute.
    let muted = json!({
        "type": "open", "origin": ORIGIN, "community": "one", "channel_id": "voice", "muted": true,
        "grant": grant(&picture_claims(ann, "camera", "watch")), "deafened": false, "sdp": watching
    });
    assert_eq!(gateway.ask(muted)["code"], "grant");
    let set = |muted: bool| json!({"type": "set", "seat_id": camera["seat_id"], "muted": muted, "deafened": false});
    assert_eq!(gateway.ask(set(true))["code"], "unknown");
    assert_eq!(gateway.ask(set(false))["type"], "done");

    // A renewal is for the same source and direction.
    let mut renew = |source: &str, seat: &str| {
        let mut claims = picture_claims(ann, source, seat);
        claims["seat_id"] = camera["seat_id"].clone();
        gateway.ask(json!({"type": "renew", "seat_id": camera["seat_id"], "grant": grant(&claims)}))
    };
    assert_eq!(renew("camera", "send")["type"], "renewed");
    assert_eq!(renew("screen", "send")["code"], "grant");
    assert_eq!(renew("camera", "watch")["code"], "grant");
}

#[test]
fn a_viewer_cannot_send() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (ann, ben, eve) = (voice("voice"), voice("voice"), voice("voice"));
    let mut clients = vec![
        join_with(&mut gateway, 1, &ann),
        join_with(&mut gateway, 2, &ben),
        join_with(&mut gateway, 3, &eve),
        picture(&mut gateway, 11, &ann, "camera", "send"),
    ];
    clients.push(picture(&mut gateway, 21, &ben, "camera", "watch"));
    clients.push(picture(&mut gateway, 22, &eve, "camera", "watch"));
    until(&mut gateway, &mut clients, "the camera", |_, c| {
        c[4].count(11) >= 20 && c[5].count(11) >= 20
    });
    // A modified client sends in the section in which it receives.
    let mid = clients[4].slots[0];
    for _ in 0..50 {
        clients[4].say_as(mid, Some(77.into()));
        run(&mut gateway, &mut clients, Duration::from_millis(4));
    }
    for client in &clients {
        assert_eq!(client.heard.iter().filter(|h| h.from == 21).count(), 0);
    }
}

/// Ann shows a camera and a screen, and Ben watches both.
fn shown(gateway: &mut Gateway) -> (Value, Vec<Client>) {
    let (ann, ben) = (voice("voice"), voice("voice"));
    let mut clients = vec![
        join_with(gateway, 1, &ann),
        join_with(gateway, 2, &ben),
        join_with(gateway, 3, &voice("voice")),
        picture(gateway, 11, &ann, "camera", "send"),
        picture(gateway, 12, &ann, "screen", "send"),
    ];
    clients.push(picture(gateway, 21, &ben, "camera", "watch"));
    clients.push(picture(gateway, 22, &ben, "screen", "watch"));
    until(gateway, &mut clients, "both pictures", |_, c| {
        c[5].count(11) >= 20 && c[6].count(12) >= 20
    });
    (ann, clients)
}

/// Both of them go on sending. Nothing of it may arrive any more.
fn assert_over(gateway: &mut Gateway, clients: &mut [Client], ended: &[usize]) {
    clients.iter_mut().for_each(Client::pump);
    clients.iter_mut().for_each(|client| client.note = 1);
    for index in ended {
        clients[*index].datagrams = 0;
    }
    until(gateway, clients, "the others talk on", |_, c| {
        c[1].count_note(3, 1) >= 40 && c[2].count_note(2, 1) >= 40
    });
    for index in ended {
        assert_eq!(clients[*index].datagrams, 0, "client {index}");
    }
}

#[test]
fn stopping_one_picture_leaves_the_other_and_the_voice() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (_, mut clients) = shown(&mut gateway);
    gateway.close(&clients[3]);
    assert_over(&mut gateway, &mut clients, &[3, 5]);
    assert_eq!(clients[5].count_note(11, 1), 0);
    until(
        &mut gateway,
        &mut clients,
        "her screen and voice",
        |_, c| c[6].count_note(12, 1) >= 40 && c[1].count_note(1, 1) >= 40,
    );
    // The viewer's seat ended with it, and the gateway hears of that.
    let closed = gateway.last("seat_closed", &clients[5].seat).unwrap();
    assert_eq!(closed["reason"], "media");
    assert!(!gateway.saw("seat_closed", &clients[3].seat));
    assert!(!gateway.saw("seat_closed", &clients[6].seat));
}

#[test]
fn no_picture_outlives_the_voice_seat() {
    // Closed for a kick, and left out after the gateway has come back.
    for reconnect in [false, true] {
        let sfu = Sfu::start(Limits::default());
        let mut gateway = sfu.gateway();
        let (_, mut clients) = shown(&mut gateway);
        if reconnect {
            let seats: Vec<_> = clients[1..]
                .iter()
                .map(|client| json!(client.seat))
                .collect();
            drop(gateway);
            gateway = sfu.link();
            gateway.sync("one", &json!(seats));
        } else {
            gateway.close(&clients[0]);
        }
        assert_over(&mut gateway, &mut clients, &[0, 3, 4, 5, 6]);
        for client in &clients[3..] {
            assert!(gateway.saw("seat_closed", &client.seat), "{reconnect}");
        }
        assert_eq!(gateway.ask(json!({"type": "health"}))["seats"], 2);
    }
}

#[test]
fn a_picture_belongs_to_the_newest_voice_seat() {
    let sfu = Sfu::start(Limits {
        seats_per_member: 2,
        ..Limits::default()
    });
    let mut gateway = sfu.gateway();
    let old = voice("voice");
    let mut new = old.clone();
    new["seat_id"] = voice("voice")["seat_id"].clone();
    let first = join_with(&mut gateway, 1, &old);
    let second = join_with(&mut gateway, 2, &new);
    let camera = picture(&mut gateway, 11, &new, "camera", "send");
    let closed = |gateway: &mut Gateway, voice: &Client| {
        gateway.close(voice);
        // Events of the same turn come before the next answer.
        gateway.ask(json!({"type": "health"}));
        gateway.saw("seat_closed", &camera.seat)
    };
    assert!(!closed(&mut gateway, &first));
    assert!(closed(&mut gateway, &second));
}

#[test]
fn a_picture_ends_when_its_grant_is_not_renewed() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (ann, ben) = (voice("voice"), voice("voice"));
    let mut clients = vec![
        join_with(&mut gateway, 1, &ann),
        join_with(&mut gateway, 2, &ben),
        join_with(&mut gateway, 3, &voice("voice")),
    ];
    let (mut camera, offer) = Client::picture(11, true);
    let mut short = picture_claims(&ann, "camera", "send");
    short["expires_at"] = json!(now_ms() + 1_500);
    camera.accept(&gateway.open(&short, &offer));
    clients.push(camera);
    clients.push(picture(&mut gateway, 21, &ben, "camera", "watch"));
    let (sender, viewer) = (clients[3].seat.clone(), clients[4].seat.clone());
    until(&mut gateway, &mut clients, "the end", |gateway, _| {
        gateway.saw("seat_closed", &sender) && gateway.saw("seat_closed", &viewer)
    });
    assert_eq!(
        gateway.last("seat_closed", &sender).unwrap()["reason"],
        "expired"
    );
    assert!(clients[4].count(11) > 0);
    assert_over(&mut gateway, &mut clients, &[3, 4]);
}
