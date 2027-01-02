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
