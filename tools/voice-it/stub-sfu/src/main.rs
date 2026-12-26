//! TEST ONLY. A stand-in for `services/sfu` while the harness is built. It admits every offer it is given:
//! no grants, no expiry, no limits. Never deploy it.
//!
//! One JSON object per line. In: `{"id":1,"op":"admit","seat":"a-1","sdp":"..."}` or
//! `{"id":2,"op":"remove","seat":"a-1"}`. Out: `{"id":1,"sdp":"..."}`, `{"id":2}` or `{"id":1,"error":"..."}`.
//! The reply to `remove` is written after the seat is gone.

use std::{
    collections::VecDeque,
    io::{BufRead, Write},
    net::UdpSocket,
    sync::mpsc,
    thread,
    time::{Duration, Instant},
};

use serde_json::{Value, json};
use str0m::{
    Candidate, Event, Input, Output, Rtc,
    change::SdpOffer,
    media::{Direction, MediaData, Mid},
    net::{Protocol, Receive},
};

type Error = Box<dyn std::error::Error>;

struct Seat {
    name: String,
    rtc: Rtc,
    /// Outgoing audio lines, each with the seat it currently carries.
    slots: Vec<(Mid, Option<String>)>,
}

fn say(value: Value) -> Result<(), Error> {
    let mut out = std::io::stdout().lock();
    writeln!(out, "{value}")?;
    Ok(out.flush()?)
}

fn admit(name: &str, sdp: &str, socket: &UdpSocket) -> Result<(Seat, String), Error> {
    let mut rtc = Rtc::builder().set_ice_lite(true).build(Instant::now());
    rtc.add_local_candidate(Candidate::host(socket.local_addr()?, "udp")?);
    let answer = rtc
        .sdp_api()
        .accept_offer(SdpOffer::from_sdp_string(sdp)?)?;
    let seat = Seat {
        name: name.to_owned(),
        rtc,
        slots: vec![],
    };
    Ok((seat, answer.to_sdp_string()))
}

fn command(command: &Value, seats: &mut Vec<Seat>, socket: &UdpSocket) -> Result<Value, Error> {
    let name = command["seat"].as_str().ok_or("no seat")?;
    match command["op"].as_str() {
        Some("admit") => {
            let (seat, sdp) = admit(name, command["sdp"].as_str().ok_or("no sdp")?, socket)?;
            seats.push(seat);
            Ok(json!({ "sdp": sdp }))
        }
        Some("remove") => {
            seats.retain(|seat| seat.name != name);
            for (_, source) in seats.iter_mut().flat_map(|seat| &mut seat.slots) {
                if source.as_deref() == Some(name) {
                    *source = None;
                }
            }
            Ok(json!({}))
        }
        _ => Err("unknown command".into()),
    }
}

/// Drain one seat's output. Returns when the seat next needs attention, or nothing if it has ended.
fn poll(
    seat: &mut Seat,
    socket: &UdpSocket,
    heard: &mut VecDeque<(String, MediaData)>,
) -> Option<Instant> {
    while seat.rtc.is_alive() {
        match seat.rtc.poll_output() {
            Ok(Output::Timeout(at)) => return Some(at),
            Ok(Output::Transmit(packet)) => {
                // A lost packet is normal for UDP.
                let _ = socket.send_to(&packet.contents, packet.destination);
            }
            Ok(Output::Event(Event::MediaAdded(media))) => {
                if media.direction == Direction::SendOnly {
                    seat.slots.push((media.mid, None));
                }
            }
            Ok(Output::Event(Event::MediaData(data))) => heard.push_back((seat.name.clone(), data)),
            Ok(Output::Event(_)) => {}
            Err(_) => break,
        }
    }
    None
}

fn forward(from: &str, data: &MediaData, seats: &mut [Seat]) {
    for seat in seats.iter_mut().filter(|seat| seat.name != from) {
        let taken = seat
            .slots
            .iter()
            .position(|slot| slot.1.as_deref() == Some(from));
        let Some(index) = taken.or_else(|| seat.slots.iter().position(|slot| slot.1.is_none()))
        else {
            continue;
        };
        let slot = &mut seat.slots[index];
        slot.1 = Some(from.to_owned());
        if let Some(writer) = seat.rtc.writer(slot.0)
            && let Some(payload) = writer.match_params(data.params)
        {
            let _ = writer.write(payload, data.network_time, data.time, data.data.clone());
        }
    }
}

fn main() -> Result<(), Error> {
    str0m::crypto::from_feature_flags().install_process_default();
    let address = std::env::args()
        .nth(1)
        .ok_or("usage: voice-it-stub-sfu <address:port>")?;
    let socket = UdpSocket::bind(address)?;
    let local = socket.local_addr()?;
    let (sender, commands) = mpsc::channel();
    thread::spawn(move || {
        for line in std::io::stdin().lock().lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
        // The harness is gone.
        std::process::exit(0);
    });
    say(json!({ "ready": true }))?;

    let mut seats: Vec<Seat> = vec![];
    let mut heard = VecDeque::new();
    let mut buffer = vec![0; 2000];
    loop {
        while let Ok(line) = commands.try_recv() {
            let request: Value = serde_json::from_str(&line)?;
            let mut reply = command(&request, &mut seats, &socket)
                .unwrap_or_else(|error| json!({ "error": error.to_string() }));
            reply["id"] = request["id"].clone();
            say(reply)?;
        }

        let mut wake = Instant::now() + Duration::from_millis(20);
        seats.retain_mut(|seat| match poll(seat, &socket, &mut heard) {
            Some(at) => {
                wake = wake.min(at);
                true
            }
            None => false,
        });
        if !heard.is_empty() {
            while let Some((from, data)) = heard.pop_front() {
                forward(&from, &data, &mut seats);
            }
            continue;
        }

        let pause = wake.saturating_duration_since(Instant::now());
        socket.set_read_timeout(Some(pause.max(Duration::from_millis(1))))?;
        if let Ok((length, source)) = socket.recv_from(&mut buffer)
            && let Ok(contents) = buffer[..length].try_into()
        {
            let packet = Receive {
                proto: Protocol::Udp,
                source,
                destination: local,
                contents,
            };
            let input = Input::Receive(Instant::now(), packet);
            if let Some(seat) = seats.iter_mut().find(|seat| seat.rtc.accepts(&input)) {
                let _ = seat.rtc.handle_input(input);
            }
        }
        let now = Instant::now();
        for seat in &mut seats {
            let _ = seat.rtc.handle_input(Input::Timeout(now));
        }
    }
}
