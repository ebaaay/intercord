//! Real clients, real packets: who hears whom, and when that stops.

mod support;

use std::time::{Duration, Instant};

use intercord_sfu::config::Limits;
use serde_json::json;
use support::*;

/// Frames of 20 ms that show a stream goes on, while another one is silent.
const ENOUGH: usize = 20;

#[test]
fn seats_in_one_room_hear_each_other_and_nobody_else_does() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        // The same channel ID elsewhere is another room.
        join(&mut gateway, 3, "one", "other"),
        join(&mut gateway, 4, "two", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    until(
        &mut gateway,
        &mut clients,
        "audio both ways",
        |_, clients| clients[0].count(2) >= 50 && clients[1].count(1) >= 50,
    );

    assert!(clients[0].heard.iter().all(|heard| heard.from == 2));
    assert!(clients[1].heard.iter().all(|heard| heard.from == 1));
    assert!(clients[2].heard.is_empty() && clients[3].heard.is_empty());

    // One unbroken stream, with the speaker's own frame spacing.
    let first = &clients[0].heard[0];
    for (index, heard) in clients[0].heard.iter().enumerate() {
        assert_eq!(heard.seq, first.seq + index as u64);
        assert_eq!(heard.time, first.time + 960 * index as u32);
    }

    // The replies told the gateway which slot carries whom.
    let slot = clients[1].hears(&clients[0]).unwrap();
    assert!(clients[1].heard.iter().all(|heard| heard.slot == slot));
    let slot = clients[1].heard_by(&clients[0]).unwrap();
    assert!(clients[0].heard.iter().all(|heard| heard.slot == slot));
    assert_eq!(clients[2].reply["hears"], json!([]));
    assert_eq!(clients[3].reply["heard_by"], json!([]));
    let speaking = gateway.last("speaking", &clients[0].seat).unwrap();
    assert_eq!(speaking["speaking"], true);

    clients[0].level = -90;
    let seat = clients[0].seat.clone();
    until(&mut gateway, &mut clients, "silence", |gateway, _| {
        gateway.last("speaking", &seat).unwrap()["speaking"] == false
    });

    let health = gateway.ask(json!({"type": "health"}));
    let expected = json!({
        "version": 1, "id": health["id"], "type": "health",
        "seats": 4, "connected": 4, "rooms": 3, "max_seats": 64
    });
    assert_eq!(health, expected);
}

#[test]
fn a_listener_hears_but_cannot_publish() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();

    // A listen grant with an offer to send.
    let (_, sending) = Client::new(9, true);
    let refused = gateway.open(&claims("one", "voice", "listen"), &sending);
    assert_eq!(refused["code"], "offer");

    let (mut listener, offer) = Client::new(1, false);
    let reply = gateway.open(&claims("one", "voice", "listen"), &offer);
    listener.accept(&reply);
    let mut clients = [
        listener,
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);

    until(&mut gateway, &mut clients, "audio", |_, clients| {
        clients[0].count(2) >= 50 && clients[1].count(3) >= 50
    });
    for other in &clients[1..] {
        assert_eq!(other.hears(&clients[0]), None);
        assert_eq!(
            other.heard_by(&clients[0]).unwrap(),
            other.name as usize - 2
        );
    }
    // A modified client sends audio in a receive section all the same.
    let mid = clients[0].slots[0];
    for _ in 0..50 {
        clients[0].say_as(mid, Some(77.into()));
        run(&mut gateway, &mut clients, Duration::from_millis(5));
    }
    assert_eq!(clients[1].count(1) + clients[2].count(1), 0);
    assert!(!gateway.saw("speaking", &clients[0].seat));
}

#[test]
fn mute_and_deafen_stop_forwarding_at_once() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    let all_heard = |clients: &[Client], note: u8, count: usize| {
        (0..3).all(|to| {
            (0..3)
                .filter(|from| *from != to)
                .all(|from| clients[to].count_note(from as u8 + 1, note) >= count)
        })
    };
    until(&mut gateway, &mut clients, "audio", |_, c| {
        all_heard(c, 0, 20)
    });

    // Everything said after the reply is dropped, although the client goes on.
    gateway.set(&clients[0], true, false);
    clients.iter_mut().for_each(|client| client.note = 1);
    until(&mut gateway, &mut clients, "the others", |_, c| {
        c[0].count_note(2, 1) >= ENOUGH && c[1].count_note(3, 1) >= ENOUGH
    });
    assert_eq!(clients[1].count_note(1, 1) + clients[2].count_note(1, 1), 0);
    let speaking = gateway.last("speaking", &clients[0].seat).unwrap();
    assert_eq!(speaking["speaking"], false);

    gateway.set(&clients[0], false, true);
    clients.iter_mut().for_each(|client| client.note = 2);
    until(&mut gateway, &mut clients, "the others", |_, c| {
        c[1].count_note(3, 2) >= ENOUGH && c[2].count_note(2, 2) >= ENOUGH
    });
    assert_eq!(clients[0].count_note(2, 2) + clients[0].count_note(3, 2), 0);
    // Deafened counts as muted, whatever the other flag says.
    assert_eq!(clients[1].count_note(1, 2) + clients[2].count_note(1, 2), 0);

    // Undeafening does not unmute.
    gateway.set(&clients[0], true, true);
    gateway.set(&clients[0], true, false);
    clients.iter_mut().for_each(|client| client.note = 4);
    until(&mut gateway, &mut clients, "hearing again", |_, c| {
        c[0].count_note(2, 4) >= ENOUGH
    });
    assert_eq!(clients[1].count_note(1, 4) + clients[2].count_note(1, 4), 0);

    gateway.set(&clients[0], false, false);
    clients.iter_mut().for_each(|client| client.note = 3);
    until(&mut gateway, &mut clients, "audio again", |_, c| {
        all_heard(c, 3, 20)
    });
    // Every break is hidden from the receiver's decoder.
    for client in &clients {
        let mut last = std::collections::HashMap::new();
        for heard in &client.heard {
            if let Some(seq) = last.insert(heard.slot, heard.seq) {
                assert_eq!(heard.seq, seq + 1);
            }
        }
    }
}

#[test]
fn a_close_is_acknowledged_after_media_stopped_both_ways() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "audio", |_, clients| {
        clients[0].count(2) >= 20 && clients[1].count(1) >= 20
    });

    gateway.close(&clients[0]);
    // Loopback delivers at once, so what was sent before the reply is here now.
    // It includes a DTLS alert, and DTLS was silent since the handshake.
    let mut buffer = [0; 2_048];
    let mut goodbye = false;
    while clients[0].socket.recv_from(&mut buffer).is_ok() {
        goodbye |= (20..=63).contains(&buffer[0]);
    }
    assert!(goodbye);
    clients[0].datagrams = 0;
    clients.iter_mut().for_each(|client| client.note = 1);

    // The kicked client keeps talking and checking its connection.
    run(&mut gateway, &mut clients, Duration::from_millis(1_500));
    assert_eq!(clients[0].datagrams, 0, "nothing at all is sent to it");
    assert_eq!(clients[1].count_note(1, 1) + clients[2].count_note(1, 1), 0);
    until(&mut gateway, &mut clients, "the others", |_, c| {
        c[1].count_note(3, 1) >= ENOUGH && c[2].count_note(2, 1) >= ENOUGH
    });

    // Asked-for closes are answered, not announced. Closing again is harmless.
    assert!(!gateway.saw("seat_closed", &clients[0].seat));
    gateway.close(&clients[0]);
}

#[test]
fn closing_a_community_ends_its_seats_and_every_older_grant() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "other"),
        join(&mut gateway, 3, "two", "voice"),
        join(&mut gateway, 4, "two", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    let held_back = claims("one", "voice", "publish");
    let elsewhere = claims("two", "voice", "publish");

    std::thread::sleep(Duration::from_millis(5));
    let close = json!({
        "type": "close_community", "origin": ORIGIN, "community": "one", "before": now_ms(), "keep": []
    });
    assert_eq!(gateway.ask(close.clone())["type"], "done");
    assert_eq!(gateway.ask(json!({"type": "health"}))["seats"], 2);

    let (_, offer) = Client::new(5, true);
    assert_eq!(gateway.open(&held_back, &offer)["code"], "ended");
    assert_eq!(gateway.open(&elsewhere, &offer)["type"], "answer");
    std::thread::sleep(Duration::from_millis(5));
    let fresh = claims("one", "voice", "publish");
    assert_eq!(gateway.open(&fresh, &offer)["type"], "answer");

    clients.iter_mut().for_each(|client| client.note = 1);
    until(&mut gateway, &mut clients, "the other community", |_, c| {
        c[2].count_note(4, 1) >= 20 && c[3].count_note(3, 1) >= 20
    });

    let mut unknown = close;
    unknown["community"] = json!("three");
    assert_eq!(gateway.ask(unknown)["code"], "unknown");
}

#[test]
fn a_seat_ends_with_its_grant_unless_the_same_seat_renews() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut open = |name, expires_in| {
        let mut claims = claims("one", "voice", "publish");
        claims["expires_at"] = json!(now_ms() + expires_in);
        let (mut client, offer) = Client::new(name, true);
        let reply = gateway.open(&claims, &offer);
        assert_eq!(reply["expires_at"], claims["expires_at"]);
        client.accept(&reply);
        client.talking = true;
        (client, claims)
    };
    let (short, short_claims) = open(1, 12_000);
    let (renewed, renewed_claims) = open(2, 12_000);
    let (long, _) = open(3, 50_000);
    let mut clients = [short, renewed, long];
    connect(&mut gateway, &mut clients);

    let renew = |gateway: &mut Gateway, seat: &str, claims: &serde_json::Value| {
        gateway.ask(json!({"type": "renew", "seat_id": seat, "grant": grant(claims)}))
    };
    let mut later = renewed_claims.clone();
    later["issued_at"] = json!(now_ms());
    later["expires_at"] = json!(now_ms() + 30_000);
    // The SFU only sees grants, so exercise the facts it can check itself.
    let vectors: serde_json::Value = serde_json::from_str(include_str!(
        "../../../packages/protocol/voice-signal-vectors.json"
    ))
    .unwrap();
    let (_, another_offer) = Client::new(4, true);
    for vector in vectors["resume"].as_array().unwrap() {
        let changes = &vector["changes"];
        let mut wrong = later.clone();
        let mut changed = false;
        for claim in ["member", "session", "generation", "seat", "channel_id"] {
            if let Some(value) = changes.get(claim) {
                wrong[claim] = match claim {
                    "member" | "session" => short_claims[claim].clone(),
                    _ => value.clone(),
                };
                changed = true;
            }
        }
        if changed {
            assert_ne!(vector["outcome"], "resume");
            assert_ne!(vector["outcome"], "admit");
            assert_eq!(
                renew(&mut gateway, &clients[1].seat, &wrong)["code"],
                "grant"
            );
        } else if vector["outcome"] == "resume" {
            // The seat keeps its transport, so a resume never opens another one.
            assert_eq!(gateway.open(&later, &another_offer)["code"], "ended");
        }
    }

    for (claim, other) in [
        ("seat_id", short_claims["seat_id"].clone()),
        ("community", json!("two")),
    ] {
        let mut wrong = later.clone();
        wrong[claim] = other;
        assert_eq!(
            renew(&mut gateway, &clients[1].seat, &wrong)["code"],
            "grant"
        );
    }
    let reply = renew(&mut gateway, &clients[1].seat, &later);
    assert_eq!(reply["type"], "renewed");
    assert_eq!(reply["expires_at"], later["expires_at"]);
    // The older grant can no longer shorten or move it. The same one is harmless.
    assert_eq!(
        renew(&mut gateway, &clients[1].seat, &renewed_claims)["code"],
        "grant"
    );
    assert_eq!(
        renew(&mut gateway, &clients[1].seat, &later)["type"],
        "renewed"
    );

    let end = short_claims["expires_at"].as_u64().unwrap();
    let seat = clients[0].seat.clone();
    until(&mut gateway, &mut clients, "the expiry", |gateway, _| {
        gateway.saw("seat_closed", &seat)
    });
    // The engine tests check the exact moment. This machine may be busy.
    let late = now_ms().saturating_sub(end);
    assert!(now_ms() >= end && late < 5_000, "closed {late} ms late");
    assert_eq!(
        gateway.last("seat_closed", &seat).unwrap()["reason"],
        "expired"
    );

    clients.iter_mut().for_each(|client| client.note = 1);
    until(&mut gateway, &mut clients, "the renewed seat", |_, c| {
        c[2].count_note(2, 1) >= ENOUGH
    });
    assert_eq!(clients[2].count_note(1, 1), 0);
    assert_eq!(renew(&mut gateway, &seat, &short_claims)["code"], "unknown");

    // A signaling hold expires at the gateway. After its close is acknowledged,
    // the SFU must refuse both renewal and reopening of the old transport.
    let expired_hold = vectors["resume"]
        .as_array()
        .unwrap()
        .iter()
        .find(|vector| vector["name"] == "hold expired")
        .unwrap();
    assert_eq!(expired_hold["outcome"], "admit");
    gateway.close(&clients[1]);
    assert_eq!(
        renew(&mut gateway, &clients[1].seat, &later)["code"],
        "unknown"
    );
    assert_eq!(gateway.open(&later, &another_offer)["code"], "ended");
}

#[test]
fn losing_the_gateway_opens_nothing_and_keeps_seats_until_they_expire() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut open = |name, expires_in| {
        let mut claims = claims("one", "voice", "publish");
        claims["expires_at"] = json!(now_ms() + expires_in);
        let (mut client, offer) = Client::new(name, true);
        let reply = gateway.open(&claims, &offer);
        client.accept(&reply);
        client.talking = true;
        client
    };
    let started = Instant::now();
    let mut clients = [open(1, 12_000), open(2, 50_000), open(3, 50_000)];
    connect(&mut gateway, &mut clients);
    // However long that took, the first grant now has six seconds left. So it
    // ends well within the ten that seats outlive the gateway.
    until(&mut gateway, &mut clients, "six seconds left", |_, _| {
        started.elapsed() > Duration::from_secs(6)
    });

    // A second connection is not served while the first one lives.
    let mut waiting = sfu.dial();
    waiting
        .set_read_timeout(Some(Duration::from_millis(300)))
        .unwrap();
    assert!(std::io::Read::read(&mut waiting, &mut [0; 1]).is_err());
    drop(waiting);
    drop(gateway);

    let pump = |clients: &mut [Client], done: &dyn Fn(&[Client]) -> bool| {
        while !done(clients) {
            assert!(started.elapsed() < Duration::from_secs(40), "timed out");
            clients.iter_mut().for_each(Client::pump);
            std::thread::sleep(Duration::from_millis(2));
        }
    };
    // Live seats keep their audio.
    clients.iter_mut().for_each(|client| client.note = 1);
    pump(&mut clients, &|c| c[1].count_note(1, 1) >= ENOUGH);
    pump(&mut clients, &|_| {
        started.elapsed() > Duration::from_millis(12_300)
    });
    // The first one has expired.
    clients.iter_mut().for_each(|client| client.note = 2);
    pump(&mut clients, &|c| c[1].count_note(3, 2) >= ENOUGH);
    assert_eq!(clients[1].count_note(1, 2), 0);

    // The next gateway learns what is live and stays in control.
    let mut gateway = sfu.gateway();
    let live = [&clients[1].seat, &clients[2].seat];
    assert_eq!(gateway.events[0]["seats"], json!(live));
    gateway.close(&clients[1]);
    assert_eq!(gateway.ask(json!({"type": "health"}))["seats"], 1);
}

#[test]
fn a_slot_belongs_to_one_publisher_until_they_leave() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = vec![
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    let slot = clients[1].heard_by(&clients[0]).unwrap();
    assert_ne!(clients[2].heard_by(&clients[0]), Some(slot));
    // Silence does not give the slot away.
    clients[1].talking = false;
    until(&mut gateway, &mut clients, "audio", |_, c| {
        c[0].count(3) >= 20
    });
    clients[1].talking = true;
    until(&mut gateway, &mut clients, "more audio", |_, c| {
        c[0].count(2) >= 20
    });

    // The next publisher gets a slot that has been empty for longer.
    gateway.close(&clients[1]);
    clients.remove(1);
    clients.push(join(&mut gateway, 4, "one", "voice"));
    let next = clients[2].heard_by(&clients[0]).unwrap();
    assert_ne!(next, slot);
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "the next one", |_, c| {
        c[0].count(4) >= 20
    });
    for heard in &clients[0].heard {
        assert_eq!(heard.slot == slot, heard.from == 2);
        assert_eq!(heard.slot == next, heard.from == 4);
    }
}

#[test]
fn an_ice_restart_keeps_the_seat_from_a_new_address() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "audio", |_, c| {
        c[0].count(2) >= 20 && c[1].count(1) >= 20
    });

    // More moves than one ICE session may use addresses.
    for note in 1..=10 {
        let offer = clients[0].restart();
        let seat = clients[0].seat.clone();
        let restart = json!({"type": "restart", "seat_id": seat, "sdp": offer});
        let reply = gateway.ask(restart);
        assert_eq!(reply["type"], "restarted", "{reply}");
        clients[0].accept_sdp(&reply);
        clients.iter_mut().for_each(|client| client.note = note);
        until(&mut gateway, &mut clients, "audio again", |_, c| {
            c[0].count_note(2, note) >= 5 && c[1].count_note(1, note) >= 5
        });
    }
    let unknown = json!({"type": "restart", "seat_id": "CQkJCQkJCQkJCQkJCQkJCQ", "sdp": ""});
    assert_eq!(gateway.ask(unknown)["code"], "unknown");
    let broken = json!({"type": "restart", "seat_id": clients[0].seat, "sdp": "v=0"});
    assert_eq!(gateway.ask(broken)["code"], "offer");
    assert_eq!(gateway.ask(json!({"type": "health"}))["connected"], 2);
}

#[test]
fn bandwidth_probes_do_not_look_like_loss() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
    ];
    clients.iter_mut().for_each(|client| client.talking = false);
    connect(&mut gateway, &mut clients);
    for round in 0..20 {
        clients[0].say();
        (0..round % 4).for_each(|_| clients[0].probe());
        run(&mut gateway, &mut clients, Duration::from_millis(5));
    }
    until(&mut gateway, &mut clients, "every frame", |_, c| {
        c[1].count(1) == 20
    });
    let seqs: Vec<_> = clients[1].heard.iter().map(|heard| heard.seq).collect();
    assert!(
        seqs.windows(2).all(|pair| pair[1] == pair[0] + 1),
        "{seqs:?}"
    );
}

/// Run the clients without a gateway.
fn alone(clients: &mut [Client], done: &dyn Fn(&[Client]) -> bool) {
    let end = Instant::now() + Duration::from_secs(15);
    while !done(clients) {
        assert!(Instant::now() < end, "timed out");
        clients.iter_mut().for_each(Client::pump);
        std::thread::sleep(Duration::from_millis(2));
    }
}

#[test]
fn a_short_gateway_outage_drops_only_the_seats_it_does_not_keep() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
        join(&mut gateway, 4, "two", "voice"),
        join(&mut gateway, 5, "two", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    let cut_off = claims("one", "voice", "publish");
    drop(gateway);
    let lost = Instant::now();
    clients.iter_mut().for_each(|client| client.note = 1);
    alone(&mut clients, &|c| c[0].count_note(2, 1) >= ENOUGH);

    // The next connection keeps two seats and says nothing about "two".
    let mut gateway = sfu.link();
    assert_eq!(gateway.events[0]["seats"].as_array().unwrap().len(), 5);
    // It may not open anything before it has said what it keeps.
    let (_, early) = Client::new(7, true);
    let unsynced = gateway.open(&claims("two", "voice", "publish"), &early);
    assert_eq!(unsynced["code"], "unsynced");
    let keep = json!({
        "type": "close_community", "origin": ORIGIN, "community": "one", "before": now_ms(),
        "keep": [clients[0].seat, clients[1].seat, clients[3].seat, cut_off["seat_id"]]
    });
    assert_eq!(gateway.ask(keep)["type"], "done");
    // The kept seats are described again, and they go on speaking.
    until(
        &mut gateway,
        &mut clients,
        "the kept seats",
        |gateway, c| {
            c[..2].iter().all(|kept| {
                let speaking = gateway.last("speaking", &kept.seat);
                gateway.saw("connected", &kept.seat)
                    && speaking.is_some_and(|event| event["speaking"] == true)
            })
        },
    );
    assert!(!gateway.saw("connected", &clients[2].seat));
    assert_eq!(gateway.ask(json!({"type": "health"}))["seats"], 4);
    let (_, offer) = Client::new(6, true);
    assert_eq!(gateway.open(&cut_off, &offer)["code"], "ended");

    // Naming a seat under another community does not keep it.
    let unmentioned = [clients[3].seat.clone(), clients[4].seat.clone()];
    until(&mut gateway, &mut clients, "the deadline", |gateway, _| {
        unmentioned
            .iter()
            .all(|seat| gateway.saw("seat_closed", seat))
    });
    let waited = lost.elapsed();
    let expected = Duration::from_millis(9_500)..Duration::from_millis(11_500);
    assert!(expected.contains(&waited), "{waited:?}");
    for seat in &unmentioned {
        let closed = gateway.last("seat_closed", seat).unwrap();
        assert_eq!(closed["reason"], "unconfirmed");
    }

    // The kept call never noticed, and the third seat was gone at once.
    clients.iter_mut().for_each(|client| client.note = 2);
    until(&mut gateway, &mut clients, "the kept call", |_, c| {
        c[0].count_note(2, 2) >= ENOUGH && c[1].count_note(1, 2) >= ENOUGH
    });
    assert_eq!(clients[0].count_note(3, 2) + clients[3].count_note(5, 2), 0);
    let from_two = clients[0].heard.iter().filter(|heard| heard.from == 2);
    let seqs: Vec<_> = from_two.map(|heard| heard.seq).collect();
    assert!(seqs.windows(2).all(|pair| pair[1] == pair[0] + 1));
}

#[test]
fn a_long_gateway_outage_ends_every_seat() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);
    drop(gateway);
    let lost = Instant::now();
    alone(&mut clients, &|_| lost.elapsed() > Duration::from_secs(5));
    clients.iter_mut().for_each(|client| client.note = 1);
    alone(&mut clients, &|c| {
        c[0].count_note(2, 1) >= 5 && c[1].count_note(1, 1) >= 5
    });
    alone(&mut clients, &|_| {
        lost.elapsed() > Duration::from_millis(11_500)
    });

    // The grants had most of a minute left.
    clients.iter_mut().for_each(|client| client.note = 2);
    clients.iter_mut().for_each(|client| client.datagrams = 0);
    alone(&mut clients, &|_| {
        lost.elapsed() > Duration::from_millis(12_500)
    });
    assert_eq!(clients[0].count_note(2, 2) + clients[1].count_note(1, 2), 0);
    assert_eq!(clients[0].datagrams + clients[1].datagrams, 0);
    assert_eq!(sfu.link().events[0]["seats"], json!([]));
}
