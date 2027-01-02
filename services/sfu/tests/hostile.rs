//! What a stolen grant, a modified client or a confused gateway can not do.

mod support;

use std::net::UdpSocket;
use std::time::{Duration, Instant};

use ed25519_dalek::SigningKey;
use intercord_sfu::config::Limits;
use intercord_sfu::contract::PACKET_OVERHEAD;
use serde_json::json;
use support::*;

#[test]
fn only_a_fresh_exact_grant_opens_a_seat() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (_, offer) = Client::new(1, true);
    let good = claims("one", "voice", "publish");
    let change = |claim: &str, value| {
        let mut claims = good.clone();
        claims[claim] = value;
        claims
    };
    let now = now_ms();

    let mut expired = change("expires_at", json!(now - 1));
    expired["issued_at"] = json!(now - 60_000);
    let (community, channel) = (json!("one"), json!("voice"));
    for (what, token) in [
        (
            "forged",
            sign(&SigningKey::from_bytes(&[1; 32]), "icvg2", &good),
        ),
        ("icvg1", sign(&signer(), "icvg1", &good)),
        ("unsigned", grant(&good).rsplit_once('.').unwrap().0.into()),
        ("expired", grant(&expired)),
        ("future", grant(&change("issued_at", json!(now + 10_000)))),
        (
            "too long",
            grant(&change("expires_at", json!(now + 90_000))),
        ),
        (
            "wrong audience",
            grant(&change("audience", json!("intercord-gateway"))),
        ),
        (
            "wrong origin",
            grant(&change("origin", json!("https://other.test"))),
        ),
        ("wrong community", grant(&change("community", json!("two")))),
        ("wrong room", grant(&change("channel_id", json!("other")))),
        ("another claim", grant(&change("admin", json!(true)))),
    ] {
        let reply = gateway.open_with(&community, &channel, &token, &offer);
        assert_eq!(reply["code"], "grant", "{what}: {reply}");
    }
    assert_eq!(gateway.ask(json!({"type": "health"}))["seats"], 0);

    assert_eq!(gateway.open(&good, &offer)["type"], "answer");
    // Once open, and after closing, the same seat ID never opens again.
    assert_eq!(gateway.open(&good, &offer)["code"], "ended");
    let seat = good["seat_id"].clone();
    assert_eq!(
        gateway.ask(json!({"type": "close", "seat_id": seat}))["type"],
        "done"
    );
    assert_eq!(gateway.open(&good, &offer)["code"], "ended");
    let mut later = good.clone();
    later["issued_at"] = json!(now_ms());
    later["expires_at"] = json!(now_ms() + 50_000);
    assert_eq!(gateway.open(&later, &offer)["code"], "ended");

    // A close that overtakes the grant wins.
    let unseen = claims("one", "voice", "publish");
    let close = json!({"type": "close", "seat_id": unseen["seat_id"]});
    assert_eq!(gateway.ask(close)["type"], "done");
    assert_eq!(gateway.open(&unseen, &offer)["code"], "ended");

    let set = json!({"type": "set", "seat_id": seat, "muted": true, "deafened": false});
    assert_eq!(gateway.ask(set)["code"], "unknown");
}

#[test]
fn other_media_and_shapes_are_refused() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (_, offer) = Client::new(1, true);
    let mut open = |offer: &str| gateway.open(&claims("one", "voice", "publish"), offer);

    let (sections, last) = offer.rsplit_once("m=audio").unwrap();
    assert_eq!(open(&format!("{sections}m=video{last}"))["code"], "offer");
    assert_eq!(open(sections)["code"], "offer");
    assert_eq!(open(&format!("{offer}m=audio{last}"))["code"], "offer");
    assert_eq!(open(&"x".repeat(40_000))["code"], "offer");
    assert_eq!(open("")["code"], "offer");
    // The right shape without keys or codecs gets past our check only.
    let bare: String = (0..17)
        .map(|n| {
            let direction = if n == 0 { "sendonly" } else { "recvonly" };
            format!("m=audio 9 UDP/TLS/RTP/SAVPF 111\r\na=mid:{n}\r\na={direction}\r\n")
        })
        .collect();
    let session = "v=0\r\no=- 1 1 IN IP4 0.0.0.0\r\ns=-\r\nt=0 0\r\n";
    assert_eq!(open(&format!("{session}{bare}"))["code"], "offer");
    // A refused offer does not use up a seat or break the connection.
    assert_eq!(open(&offer)["type"], "answer");
}

#[test]
fn addresses_that_a_client_names_are_never_contacted() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let victim = UdpSocket::bind("127.0.0.1:0").unwrap();
    victim.set_nonblocking(true).unwrap();
    let service = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    service.set_nonblocking(true).unwrap();
    let udp = victim.local_addr().unwrap().port();
    let tcp = service.local_addr().unwrap().port();
    let candidates: String = [
        format!("1 1 udp 2122260223 127.0.0.1 {udp} typ host"),
        format!("2 1 udp 1686052607 127.0.0.1 {udp} typ srflx raddr 127.0.0.1 rport {udp}"),
        format!("3 1 udp 41885439 127.0.0.1 {udp} typ relay raddr 127.0.0.1 rport {udp}"),
        format!("4 1 tcp 1518280447 127.0.0.1 {tcp} typ host tcptype passive"),
        format!("5 1 udp 2122260223 192.168.1.1 {udp} typ host"),
        format!("6 1 udp 1686052607 10.0.0.1 {udp} typ srflx raddr 0.0.0.0 rport 0"),
    ]
    .iter()
    .map(|candidate| format!("a=candidate:{candidate}\r\n"))
    .collect();

    let mut clients = [1, 2].map(|name| {
        let (mut client, offer) = Client::new(name, true);
        let offer = offer + &candidates;
        client.accept(&gateway.open(&claims("one", "voice", "publish"), &offer));
        client.talking = true;
        client
    });
    connect(&mut gateway, &mut clients);
    until(&mut gateway, &mut clients, "audio all the same", |_, c| {
        c[0].count(2) >= 20 && c[1].count(1) >= 20
    });
    // The same for the offer of an ICE restart.
    let offer = clients[0].restart() + &candidates;
    let seat = clients[0].seat.clone();
    let restarted = gateway.ask(json!({"type": "restart", "seat_id": seat, "sdp": offer}));
    clients[0].accept_sdp(&restarted);
    clients[1].note = 1;
    until(
        &mut gateway,
        &mut clients,
        "audio after a restart",
        |_, c| c[0].count_note(2, 1) >= 20,
    );
    run(&mut gateway, &mut clients, Duration::from_millis(500));
    assert!(victim.recv_from(&mut [0; 2_048]).is_err());
    assert!(service.accept().is_err());
}

#[test]
fn seat_room_and_member_limits_hold() {
    let limits = Limits {
        seats: 6,
        rooms: 3,
        seats_per_room: 3,
        seats_per_member: 2,
        ..Limits::default()
    };
    let sfu = Sfu::start(limits);
    let mut gateway = sfu.gateway();
    let (_, offer) = Client::new(1, true);
    let mut open = |claims: &serde_json::Value| gateway.open(claims, &offer);

    let first = claims("one", "a", "publish");
    let mut again = claims("one", "b", "publish");
    again["member"] = first["member"].clone();
    assert_eq!(open(&first)["type"], "answer");
    assert_eq!(open(&again)["type"], "answer");
    again["seat_id"] = claims("one", "b", "publish")["seat_id"].clone();
    assert_eq!(open(&again)["code"], "limit", "a third seat for one member");

    assert_eq!(open(&claims("one", "a", "publish"))["type"], "answer");
    assert_eq!(open(&claims("one", "a", "publish"))["type"], "answer");
    assert_eq!(
        open(&claims("one", "a", "publish"))["code"],
        "limit",
        "a full room"
    );
    assert_eq!(open(&claims("one", "c", "publish"))["type"], "answer");
    assert_eq!(
        open(&claims("one", "d", "publish"))["code"],
        "limit",
        "a fourth room"
    );
    let last = claims("one", "c", "publish");
    assert_eq!(open(&last)["type"], "answer");
    assert_eq!(
        open(&claims("one", "c", "publish"))["code"],
        "limit",
        "a full SFU"
    );

    // Closing makes room.
    let close = json!({"type": "close", "seat_id": last["seat_id"]});
    assert_eq!(gateway.ask(close)["type"], "done");
    let next = gateway.open(&claims("one", "c", "publish"), &offer);
    assert_eq!(next["type"], "answer");
}

#[test]
fn nobody_is_admitted_who_would_not_be_heard() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let (_, sending) = Client::new(1, true);
    let (_, listening) = Client::new(2, false);
    let mut open = |channel: &str, role: &str| {
        let offer = if role == "publish" {
            &sending
        } else {
            &listening
        };
        let claims = claims("one", channel, role);
        let reply = gateway.open(&claims, offer);
        if reply["type"] == "answer" {
            Ok((claims, reply))
        } else {
            Err(reply["code"].as_str().unwrap().to_owned())
        }
    };

    assert!(open("voice", "listen").is_ok());
    let speakers: Vec<_> = (0..16).map(|_| open("voice", "publish").unwrap()).collect();
    assert_eq!(
        open("voice", "publish").unwrap_err(),
        "limit",
        "a 17th publisher"
    );
    let mut slots: Vec<_> = speakers
        .iter()
        .map(|(_, reply)| reply["heard_by"][0]["slot"].as_u64().unwrap())
        .collect();
    assert!((0..47).all(|_| open("voice", "listen").is_ok()));
    assert_eq!(
        open("voice", "listen").unwrap_err(),
        "limit",
        "a 65th person"
    );

    // The first listener has no slot but the freed one, and that rests first.
    // The next publisher is admitted all the same.
    let listener = &speakers[0].1["heard_by"][0]["seat_id"];
    let close = |claims: &serde_json::Value| json!({"type": "close", "seat_id": claims["seat_id"]});
    assert_eq!(gateway.ask(close(&speakers[5].0))["type"], "done");
    let freed = Instant::now();
    let gone = claims("one", "voice", "publish");
    let reply = gateway.open(&gone, &sending);
    assert_eq!(
        reply["heard_by"][0],
        json!({"seat_id": listener, "slot": null})
    );
    // One that leaves while it waits is forgotten.
    assert_eq!(gateway.ask(close(&gone))["type"], "done");
    let next = claims("one", "voice", "publish");
    assert!(gateway.open(&next, &sending)["heard_by"][0]["slot"].is_null());
    until(&mut gateway, &mut [], "the slot", |gateway, _| {
        gateway.saw("slot", listener.as_str().unwrap())
    });
    assert!(freed.elapsed() >= Duration::from_millis(1_900));
    let expected = json!({
        "version": 1, "type": "slot", "seat_id": listener,
        "speaker_id": next["seat_id"], "slot": slots[5]
    });
    let of_listener = |event: &&serde_json::Value| event["seat_id"] == *listener;
    let events: Vec<_> = gateway.events.iter().filter(of_listener).collect();
    assert_eq!(events, [&expected]);
    slots.sort_unstable();
    assert_eq!(slots, (0..16).collect::<Vec<_>>());
}

#[test]
fn a_flood_from_one_seat_is_cut_to_its_rate() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    // Small packets run into the packet limit, large ones into the bytes.
    for (room, frame, per_second) in [("small", 80, 100), ("large", 1_000, 12)] {
        let mut clients = [
            join(&mut gateway, 1, "one", room),
            join(&mut gateway, 2, "one", room),
            join(&mut gateway, 3, "one", room),
        ];
        clients[0].talking = false;
        clients[0].frame = frame;
        connect(&mut gateway, &mut clients);

        let start = Instant::now();
        for _ in 0..50 {
            (0..10).for_each(|_| clients[0].say());
            run(&mut gateway, &mut clients, Duration::from_millis(2));
        }
        run(&mut gateway, &mut clients, Duration::from_millis(100));
        let seconds = 0.5 + start.elapsed().as_secs_f64();
        let allowed = (seconds * f64::from(per_second)) as usize + 1;
        let heard = clients[1].count(1);
        assert!(
            (per_second as usize / 2..=allowed).contains(&heard),
            "{heard} of {allowed}"
        );
        until(
            &mut gateway,
            &mut clients,
            "others are still heard",
            |_, c| c[1].count(3) >= 20,
        );
    }
}

#[test]
fn a_datagram_that_no_browser_sends_is_dropped() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [1, 2, 3].map(|name| join(&mut gateway, name, "one", "voice"));
    connect(&mut gateway, &mut clients);
    clients[0].talking = false;
    run(&mut gateway, &mut clients, Duration::from_millis(100));
    let before = clients[1].count(1);
    clients[0].frame = 1_900;
    clients[0].say();
    run(&mut gateway, &mut clients, Duration::from_millis(500));
    assert_eq!(clients[1].count(1), before);
    for client in &clients {
        assert!(!gateway.saw("seat_closed", &client.seat));
    }
    clients[0].frame = 1_200;
    clients[0].say();
    let heard = "a large one that fits is heard";
    until(&mut gateway, &mut clients, heard, |_, c| {
        c[1].count(1) > before && c[1].count(3) > 20
    });
}

#[test]
fn headers_are_as_small_as_the_limits_assume() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
    ];
    clients.iter_mut().for_each(|client| client.talking = false);
    connect(&mut gateway, &mut clients);
    for _ in 0..20 {
        clients[0].say();
        run(&mut gateway, &mut clients, Duration::from_millis(5));
    }
    until(&mut gateway, &mut clients, "every frame", |_, c| {
        c[1].count(1) == 20
    });
    // The relay adds at most four bytes to each packet of a channel.
    let overhead = clients[1].largest - clients[0].frame + 4;
    assert!(overhead <= PACKET_OVERHEAD, "{overhead} bytes");
}

#[test]
fn many_streams_and_garbage_do_not_disturb_a_call() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    let mut clients = [
        join(&mut gateway, 1, "one", "voice"),
        join(&mut gateway, 2, "one", "voice"),
        join(&mut gateway, 3, "one", "voice"),
    ];
    connect(&mut gateway, &mut clients);

    // Every packet of one client claims to be a new stream.
    let mid = clients[0].publish.unwrap();
    clients[0].talking = false;
    clients[0].note = 1;
    for ssrc in 1..60_u32 {
        let mut direct = clients[0].rtc.direct_api();
        assert!(
            direct
                .reset_stream_tx(mid, None, ssrc.into(), None)
                .is_some()
        );
        clients[0].say();
        run(&mut gateway, &mut clients, Duration::from_millis(2));
    }
    let streams = clients[1].count_note(1, 1);
    assert!(streams <= 16, "{streams} streams got through");

    // Strangers send noise that looks like each protocol.
    let stranger = UdpSocket::bind("127.0.0.1:0").unwrap();
    for first in [0_u8, 1, 20, 22, 23, 63, 128, 144, 191, 255] {
        for length in [0, 1, 11, 12, 13, 20, 100, 1_200, 2_000] {
            let noise: Vec<u8> = (0..length)
                .map(|n| if n == 0 { first } else { (n * 31 + 7) as u8 })
                .collect();
            stranger.send_to(&noise, sfu.media).unwrap();
            clients[0].socket.send_to(&noise, sfu.media).unwrap();
        }
    }
    clients[1].note = 2;
    clients[2].note = 2;
    until(&mut gateway, &mut clients, "the call goes on", |_, c| {
        c[1].count_note(3, 2) >= 20 && c[2].count_note(2, 2) >= 20
    });
}

#[test]
fn media_is_taken_from_the_relay_only() {
    let sfu = Sfu::behind(Limits::default(), "127.0.0.2".parse().unwrap());
    let mut gateway = sfu.gateway();
    let mut open = |address: &str, name| {
        let (mut client, offer) = Client::at(address, name, true);
        client.accept(&gateway.open(&claims("one", "voice", "publish"), &offer));
        client
    };
    let mut clients = [open("127.0.0.1", 1), open("127.0.0.2", 2)];
    until(&mut gateway, &mut clients, "the relayed client", |_, c| {
        c[1].connected
    });
    run(&mut gateway, &mut clients, Duration::from_millis(500));
    assert!(!clients[0].connected);
    assert_eq!(clients[0].datagrams, 0);
}

#[test]
fn a_confused_gateway_is_disconnected() {
    let sfu = Sfu::start(Limits::default());
    for bad in [
        &b"{}"[..],
        br#"{"version":2,"id":1,"type":"health"}"#,
        br#"{"version":1,"id":1,"type":"health","extra":1}"#,
        br#"{"version":1,"id":1,"type":"shutdown"}"#,
        b"\xff\xff",
        br#"["health",1,1]"#,
        b"",
    ] {
        let mut gateway = sfu.link();
        gateway.send(bad);
        assert!(gateway.is_dropped());
    }
    let mut gateway = sfu.gateway();
    std::io::Write::write_all(&mut gateway.stream, &100_000_u32.to_be_bytes()).unwrap();
    assert!(gateway.is_dropped());

    // The SFU itself is fine.
    assert_eq!(
        sfu.gateway().ask(json!({"type": "health"}))["type"],
        "health"
    );
}

#[test]
fn an_idle_sfu_sleeps() {
    let sfu = Sfu::start(Limits::default());
    let mut gateway = sfu.gateway();
    assert_eq!(gateway.ask(json!({"type": "health"}))["type"], "health");
    let turns = |wait: &mut dyn FnMut()| {
        let before = sfu.turns();
        wait();
        sfu.turns() - before
    };
    // It wakes 20 times a second here only to see whether the test is over.
    let empty = turns(&mut || std::thread::sleep(Duration::from_secs(1)));
    assert!(empty < 100, "{empty} turns without seats");

    let mut clients = [1, 2].map(|name| join(&mut gateway, name, "one", "voice"));
    connect(&mut gateway, &mut clients);
    clients.iter_mut().for_each(|client| client.talking = false);
    run(&mut gateway, &mut clients, Duration::from_millis(500));
    let quiet = turns(&mut || run(&mut gateway, &mut clients, Duration::from_secs(1)));
    assert!(quiet < 500, "{quiet} turns with two quiet seats");
}
