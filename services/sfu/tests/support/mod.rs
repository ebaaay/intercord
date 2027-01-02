//! A gateway stand-in and WebRTC clients that use real UDP sockets.
#![allow(dead_code)] // Each test binary uses its own part.

use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::JoinHandle;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use data_encoding::BASE64URL_NOPAD;
use ed25519_dalek::{Signer, SigningKey};
use intercord_sfu::config::{Community, Limits};
use intercord_sfu::server::Server;
use serde_json::{Value, json};
use str0m::change::{SdpAnswer, SdpPendingOffer};
use str0m::media::{Direction, KeyframeRequestKind, MediaKind, Mid};
use str0m::net::{Protocol, Receive};
use str0m::rtp::{ExtensionValues, RtpWrite, Ssrc};
use str0m::{Candidate, Event, Input, Output, Rtc};

#[cfg(windows)]
pub type Stream = std::net::TcpStream;
#[cfg(unix)]
pub type Stream = std::os::unix::net::UnixStream;

pub const ORIGIN: &str = "https://intercord.test";
pub const FRAME: Duration = Duration::from_millis(20);

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap()
        .as_millis() as u64
}

pub fn signer() -> SigningKey {
    SigningKey::from_bytes(&[42; 32])
}

fn id(bytes: usize) -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    let mut id = vec![0; bytes];
    id[..8].copy_from_slice(&NEXT.fetch_add(1, Ordering::Relaxed).to_be_bytes());
    BASE64URL_NOPAD.encode(&id)
}

/// The user of the gateway stand-in, which is this one.
pub fn uid() -> u32 {
    #[cfg(target_os = "linux")]
    return rustix::process::geteuid().as_raw();
    #[cfg(not(target_os = "linux"))]
    0
}

/// The claims of a good grant. Tests change single claims before signing.
pub fn claims(community: &str, channel: &str, role: &str) -> Value {
    let now = now_ms();
    json!({
        "version": 2,
        "audience": "intercord-sfu",
        "origin": ORIGIN,
        "community": community,
        "member": format!("m_{}", id(32)),
        "generation": 1,
        "session": id(32),
        "seat_id": id(16),
        "channel_id": channel,
        "seat": role,
        "issued_at": now,
        "expires_at": now + 60_000,
    })
}

pub fn sign(key: &SigningKey, prefix: &str, claims: &Value) -> String {
    let payload = BASE64URL_NOPAD.encode(claims.to_string().as_bytes());
    let signed = format!("{prefix}.{payload}");
    let signature = key.sign(signed.as_bytes()).to_bytes();
    format!("{signed}.{}", BASE64URL_NOPAD.encode(&signature))
}

/// The claims for a camera or screen of somebody who is in a call with `voice`.
pub fn picture_claims(voice: &Value, source: &str, seat: &str) -> Value {
    let mut claims = voice.clone();
    claims["version"] = json!(3);
    claims["source"] = json!(source);
    claims["seat"] = json!(seat);
    claims["seat_id"] = json!(id(16));
    claims["issued_at"] = json!(now_ms());
    claims
}

pub fn grant(claims: &Value) -> String {
    let picture = claims["version"] == 3;
    sign(&signer(), if picture { "icvg3" } else { "icvg2" }, claims)
}

/// A running SFU for the communities `one` and `two`.
pub struct Sfu {
    pub media: SocketAddr,
    #[cfg(windows)]
    control: SocketAddr,
    #[cfg(unix)]
    control: std::path::PathBuf,
    stop: Arc<AtomicBool>,
    turns: Arc<AtomicU64>,
    thread: Option<JoinHandle<()>>,
}

impl Sfu {
    pub fn start(limits: Limits) -> Self {
        Self::behind(limits, "127.0.0.1".parse().unwrap())
    }

    pub fn behind(limits: Limits, relay: IpAddr) -> Self {
        let media = UdpSocket::bind("127.0.0.1:0").unwrap();
        let address = media.local_addr().unwrap();
        #[cfg(windows)]
        let (listener, control) = {
            let any = "127.0.0.1:0".parse().unwrap();
            let listener = mio::net::TcpListener::bind(any).unwrap();
            let control = listener.local_addr().unwrap();
            (listener, control)
        };
        #[cfg(unix)]
        let (listener, control) = {
            let name = format!("sfu-{}-{}.sock", std::process::id(), address.port());
            let control = std::env::temp_dir().join(name);
            let _ = std::fs::remove_file(&control);
            (mio::net::UnixListener::bind(&control).unwrap(), control)
        };
        let community = |name: &str| Community {
            origin: ORIGIN.into(),
            community: name.into(),
            key: signer().verifying_key(),
        };
        let communities = vec![community("one"), community("two")];
        let stop = Arc::new(AtomicBool::new(false));
        let turns = Arc::new(AtomicU64::new(0));
        let (stopped, counted) = (stop.clone(), turns.clone());
        let thread = std::thread::spawn(move || {
            let mut server =
                Server::new(listener, media, relay, uid(), communities, limits).unwrap();
            while !stopped.load(Ordering::Relaxed) {
                server.turn(Duration::from_millis(50)).unwrap();
                counted.fetch_add(1, Ordering::Relaxed);
            }
        });
        Self {
            media: address,
            control,
            stop,
            turns,
            thread: Some(thread),
        }
    }

    /// Connect without waiting to be served.
    #[allow(clippy::needless_borrows_for_generic_args)] // A Unix path is not Copy.
    pub fn dial(&self) -> Stream {
        Stream::connect(&self.control).unwrap()
    }

    /// How often the event loop has woken up.
    pub fn turns(&self) -> u64 {
        self.turns.load(Ordering::Relaxed)
    }

    /// A connection that has only been greeted.
    pub fn link(&self) -> Gateway {
        Gateway::new(self.dial())
    }

    /// A connection that keeps every seat and may open more.
    pub fn gateway(&self) -> Gateway {
        let mut gateway = self.link();
        let keep = gateway.events[0]["seats"].clone();
        gateway.sync("one", &keep);
        gateway.sync("two", &keep);
        gateway
    }
}

impl Drop for Sfu {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::Relaxed);
        let result = self.thread.take().unwrap().join();
        #[cfg(unix)]
        let _ = std::fs::remove_file(&self.control);
        if !std::thread::panicking() {
            result.expect("the SFU thread must not panic");
        }
    }
}

pub struct Gateway {
    pub stream: Stream,
    buffer: Vec<u8>,
    next: u64,
    /// Every event so far, starting with `hello`.
    pub events: Vec<Value>,
}

impl Gateway {
    pub fn new(stream: Stream) -> Self {
        let mut gateway = Self {
            stream,
            buffer: Vec::new(),
            next: 1,
            events: Vec::new(),
        };
        let hello = gateway.read(Duration::from_secs(10)).expect("a greeting");
        assert_eq!(hello["type"], "hello");
        assert_eq!(hello["version"], 1);
        gateway.events.push(hello);
        gateway
    }

    pub fn send(&mut self, body: &[u8]) {
        let length = (body.len() as u32).to_be_bytes();
        self.stream.write_all(&[&length, body].concat()).unwrap();
    }

    /// Send one request and return its reply. Events in between are kept.
    pub fn ask(&mut self, mut request: Value) -> Value {
        let id = self.next;
        self.next += 1;
        request["version"] = json!(1);
        request["id"] = json!(id);
        self.send(request.to_string().as_bytes());
        loop {
            let message = self.read(Duration::from_secs(10)).expect("a reply");
            assert_eq!(message["version"], 1);
            if message.get("id").is_none() {
                self.events.push(message);
                continue;
            }
            assert_eq!(message["id"], id);
            return message;
        }
    }

    pub fn sync(&mut self, community: &str, keep: &Value) {
        // Claims from the same millisecond must still be new.
        let before = now_ms() - 1;
        let sync = json!({
            "type": "close_community", "origin": ORIGIN, "community": community,
            "before": before, "keep": keep
        });
        assert_eq!(self.ask(sync)["type"], "done");
    }

    pub fn open(&mut self, claims: &Value, sdp: &str) -> Value {
        self.open_with(
            &claims["community"],
            &claims["channel_id"],
            &grant(claims),
            sdp,
        )
    }

    pub fn open_with(
        &mut self,
        community: &Value,
        channel: &Value,
        grant: &str,
        sdp: &str,
    ) -> Value {
        self.ask(json!({
            "type": "open", "origin": ORIGIN, "community": community, "channel_id": channel,
            "grant": grant, "muted": false, "deafened": false, "sdp": sdp
        }))
    }

    pub fn close(&mut self, client: &Client) {
        let closed = self.ask(json!({"type": "close", "seat_id": client.seat}));
        assert_eq!(closed["type"], "done");
    }

    pub fn set(&mut self, client: &Client, muted: bool, deafened: bool) {
        let set =
            json!({"type": "set", "seat_id": client.seat, "muted": muted, "deafened": deafened});
        assert_eq!(self.ask(set)["type"], "done");
    }

    pub fn collect(&mut self) {
        while let Some(event) = self.read(Duration::from_millis(1)) {
            assert!(event.get("id").is_none(), "no reply is outstanding");
            self.events.push(event);
        }
    }

    pub fn saw(&self, kind: &str, seat: &str) -> bool {
        self.last(kind, seat).is_some()
    }

    pub fn last(&self, kind: &str, seat: &str) -> Option<&Value> {
        self.events
            .iter()
            .rfind(|event| event["type"] == kind && event["seat_id"] == seat)
    }

    /// Whether the SFU has hung up.
    pub fn is_dropped(&mut self) -> bool {
        self.stream
            .set_read_timeout(Some(Duration::from_secs(5)))
            .unwrap();
        loop {
            match self.stream.read(&mut [0; 4_096]) {
                Ok(0) => return true,
                Ok(_) => {}
                Err(error) => {
                    return !matches!(error.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut);
                }
            }
        }
    }

    fn read(&mut self, patience: Duration) -> Option<Value> {
        self.stream.set_read_timeout(Some(patience)).unwrap();
        loop {
            if let Some(header) = self.buffer.first_chunk::<4>() {
                let end = 4 + u32::from_be_bytes(*header) as usize;
                if self.buffer.len() >= end {
                    let message = serde_json::from_slice(&self.buffer[4..end]).unwrap();
                    self.buffer.drain(..end);
                    return Some(message);
                }
            }
            let mut chunk = [0; 16_384];
            match self.stream.read(&mut chunk) {
                Ok(0) => panic!("the SFU hung up"),
                Ok(read) => self.buffer.extend_from_slice(&chunk[..read]),
                Err(error) => match error.kind() {
                    ErrorKind::WouldBlock | ErrorKind::TimedOut => return None,
                    _ => panic!("control connection: {error}"),
                },
            }
        }
    }
}

pub struct Heard {
    pub slot: usize,
    /// The first payload byte names the client that spoke.
    pub from: u8,
    /// The second one is the sender's `note` at the time.
    pub note: u8,
    pub seq: u64,
    pub time: u32,
    /// Whether it starts a key frame of a picture.
    pub key: bool,
}

/// One WebRTC client. str0m plays the browser, with a real socket.
pub struct Client {
    pub name: u8,
    pub note: u8,
    pub seat: String,
    pub talking: bool,
    pub level: i8,
    pub connected: bool,
    pub heard: Vec<Heard>,
    /// How long each frame is, and the largest audio datagram so far.
    pub frame: usize,
    pub largest: usize,
    /// Everything that reached the socket, of any kind.
    pub datagrams: usize,
    pub rtc: Rtc,
    pub socket: UdpSocket,
    pub publish: Option<Mid>,
    /// The sections of the slots, in order.
    pub slots: Vec<Mid>,
    /// Whether this is a camera or screen and not a voice.
    pub video: bool,
    /// How often the SFU asked this sender for a key frame.
    pub asked: Vec<Instant>,
    /// How many packets each frame of it has.
    pub parts: usize,
    /// Lose the next datagram with media.
    pub lose: bool,
    /// Which slot carries which seat, from the last `answer`.
    pub reply: Value,
    pending: Option<SdpPendingOffer>,
    answered: usize,
    sequence: u64,
    time: u32,
    next: Instant,
}

impl Client {
    /// The client and its offer.
    pub fn new(name: u8, publish: bool) -> (Self, String) {
        Self::at("127.0.0.1", name, publish)
    }

    pub fn at(address: &str, name: u8, publish: bool) -> (Self, String) {
        str0m::crypto::from_feature_flags().install_process_default();
        let socket = UdpSocket::bind((address, 0)).unwrap();
        socket.set_nonblocking(true).unwrap();
        let mut rtc = Rtc::builder()
            .set_rtp_mode(true)
            .clear_codecs()
            .enable_opus(true, false)
            .build(Instant::now());
        let mut api = rtc.sdp_api();
        let mut add = |direction| api.add_media(MediaKind::Audio, direction, None, None, None);
        // The one shape that every offer has.
        let first = add(if publish {
            Direction::SendOnly
        } else {
            Direction::Inactive
        });
        let slots = (0..16).map(|_| add(Direction::RecvOnly)).collect();
        let (offer, pending) = api.apply().unwrap();
        let publish = publish.then_some(first);
        let client = Self::build(name, socket, rtc, publish, slots, pending);
        (client, offer.to_sdp_string())
    }

    /// A client for one camera or screen, and its offer.
    pub fn picture(name: u8, sends: bool) -> (Self, String) {
        str0m::crypto::from_feature_flags().install_process_default();
        let socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        socket.set_nonblocking(true).unwrap();
        let mut rtc = Rtc::builder()
            .set_rtp_mode(true)
            .clear_codecs()
            .enable_vp8(true)
            .build(Instant::now());
        let mut api = rtc.sdp_api();
        let direction = if sends {
            Direction::SendOnly
        } else {
            Direction::RecvOnly
        };
        let mid = api.add_media(MediaKind::Video, direction, None, None, None);
        let (offer, pending) = api.apply().unwrap();
        let slots = if sends { vec![] } else { vec![mid] };
        let mut client = Self::build(name, socket, rtc, sends.then_some(mid), slots, pending);
        client.video = true;
        client.talking = sends;
        // With 100 packets a second, less than a camera may send.
        client.frame = 500;
        (client, offer.to_sdp_string())
    }

    fn build(
        name: u8,
        socket: UdpSocket,
        rtc: Rtc,
        publish: Option<Mid>,
        slots: Vec<Mid>,
        pending: SdpPendingOffer,
    ) -> Self {
        Self {
            name,
            note: 0,
            seat: String::new(),
            talking: false,
            level: -20,
            connected: false,
            heard: Vec::new(),
            frame: 80,
            largest: 0,
            datagrams: 0,
            rtc,
            socket,
            publish,
            slots,
            video: false,
            asked: Vec::new(),
            parts: 2,
            lose: false,
            reply: Value::Null,
            pending: Some(pending),
            answered: 0,
            sequence: 20_000 + u64::from(name) * 1_000,
            time: u32::from(name) * 1_000_000,
            next: Instant::now(),
        }
    }

    pub fn accept(&mut self, reply: &Value) {
        assert_eq!(reply["type"], "answer", "{reply}");
        self.seat = reply["seat_id"].as_str().unwrap().into();
        self.reply = reply.clone();
        self.accept_sdp(reply);
    }

    pub fn accept_sdp(&mut self, reply: &Value) {
        let answer = SdpAnswer::from_sdp_string(reply["sdp"].as_str().unwrap()).unwrap();
        let pending = self.pending.take().unwrap();
        self.rtc.sdp_api().accept_answer(pending, answer).unwrap();
        // An ICE restart has just forgotten the old address.
        let local = self.socket.local_addr().unwrap();
        let candidate = Candidate::host(local, "udp").unwrap();
        self.rtc.add_local_candidate(candidate);
    }

    /// Move to another network address and offer an ICE restart.
    pub fn restart(&mut self) -> String {
        let mut api = self.rtc.sdp_api();
        api.ice_restart(false);
        let (offer, pending) = api.apply().unwrap();
        self.pending = Some(pending);
        self.socket = UdpSocket::bind("127.0.0.1:0").unwrap();
        self.socket.set_nonblocking(true).unwrap();
        offer.to_sdp_string()
    }

    /// The slot in which `accept` said this client hears `other`.
    pub fn hears(&self, other: &Client) -> Option<usize> {
        place(&self.reply["hears"], &other.seat)
    }

    /// The slot that `accept` said this client has at `other`.
    pub fn heard_by(&self, other: &Client) -> Option<usize> {
        place(&self.reply["heard_by"], &other.seat)
    }

    /// How many frames it has sent, from an arbitrary start.
    pub fn said(&self) -> u64 {
        self.sequence
    }

    /// Send one frame of a picture in `packets` parts.
    pub fn show(&mut self, packets: usize, key: bool) {
        let Some(mid) = self.publish else { return };
        self.time = self.time.wrapping_add(3_000);
        for part in 0..packets {
            self.sequence += 1;
            let mut payload = vec![0x55; self.frame.max(4)];
            // The VP8 descriptor and the first byte of the frame, where a zero in
            // the last bit means a key frame.
            let start = if part == 0 { 0x10 } else { 0 };
            payload[..4].copy_from_slice(&[start, u8::from(!key), self.name, self.note]);
            self.send(mid, None, payload);
        }
    }

    /// Ask for a key frame, as a browser does that cannot decode.
    pub fn want_key(&mut self) {
        let mid = self.slots[0];
        if let Some(stream) = self.rtc.direct_api().stream_rx_by_mid(mid, None) {
            stream.request_keyframe(KeyframeRequestKind::Pli);
        }
        self.poll();
    }

    /// Send one 20 ms frame, if this client can.
    pub fn say(&mut self) {
        let Some(mid) = self.publish else { return };
        self.sequence += 1;
        self.time = self.time.wrapping_add(960);
        self.say_as(mid, None);
    }

    pub fn say_as(&mut self, mid: Mid, ssrc: Option<Ssrc>) {
        let mut payload = vec![0x55; self.frame];
        let text = [0x10, 0, self.name, self.note];
        let text = &text[if self.video { 0 } else { 2 }..];
        payload[..text.len()].copy_from_slice(text);
        self.send(mid, ssrc, payload);
    }

    /// Send a packet without audio, like Chromium's bandwidth probes.
    pub fn probe(&mut self) {
        let Some(mid) = self.publish else { return };
        self.sequence += 1;
        self.send(mid, None, Vec::new());
    }

    fn send(&mut self, mid: Mid, ssrc: Option<Ssrc>, payload: Vec<u8>) {
        let extensions = ExtensionValues {
            audio_level: Some(self.level),
            voice_activity: Some(true),
            mid: Some(mid),
            ..Default::default()
        };
        let opus = self.rtc.codec_config().params()[0].pt();
        let rtp = RtpWrite::new(
            opus,
            self.sequence.into(),
            self.time,
            Instant::now(),
            payload,
        )
        .nackable(self.video)
        .ext_vals(extensions);
        let mut direct = self.rtc.direct_api();
        let stream = match ssrc {
            Some(ssrc) => direct.declare_stream_tx(ssrc, None, mid, None),
            None => direct.stream_tx_by_mid(mid, None).unwrap(),
        };
        stream.write_rtp(rtp);
        self.poll();
    }

    pub fn pump(&mut self) {
        let mut buffer = [0; 2_048];
        loop {
            match self.socket.recv_from(&mut buffer) {
                Ok((length, source)) => {
                    self.datagrams += 1;
                    if buffer[0] >> 6 == 2 && !(192..=223).contains(&buffer[1]) {
                        if std::mem::take(&mut self.lose) {
                            continue;
                        }
                        self.largest = self.largest.max(length);
                    }
                    let receive = Receive {
                        proto: Protocol::Udp,
                        source,
                        destination: self.socket.local_addr().unwrap(),
                        contents: buffer[..length].try_into().unwrap(),
                    };
                    let input = Input::Receive(Instant::now(), receive);
                    self.rtc.handle_input(input).unwrap();
                    self.poll();
                }
                Err(error) if error.kind() == ErrorKind::ConnectionReset => {}
                Err(_) => break,
            }
        }
        if self.talking && self.connected && Instant::now() >= self.next {
            self.next = Instant::now() + FRAME;
            if self.video {
                // A browser answers a request with its next frame.
                let key = self.asked.len() != self.answered;
                self.answered = self.asked.len();
                self.show(if key { 3 * self.parts } else { self.parts }, key);
            } else {
                self.say();
            }
        }
        self.poll();
    }

    fn poll(&mut self) {
        self.rtc
            .handle_input(Input::Timeout(Instant::now()))
            .unwrap();
        loop {
            match self.rtc.poll_output().unwrap() {
                Output::Timeout(_) => return,
                Output::Transmit(datagram) => {
                    let _ = self
                        .socket
                        .send_to(&datagram.contents, datagram.destination);
                }
                Output::Event(Event::Connected) => self.connected = true,
                Output::Event(Event::KeyframeRequest(_)) => self.asked.push(Instant::now()),
                Output::Event(Event::RtpPacket(packet)) => {
                    let slot = self.slot_of(packet.header.ssrc);
                    let text = &packet.payload[if self.video { 2 } else { 0 }..];
                    self.heard.push(Heard {
                        slot,
                        from: text[0],
                        note: text[1],
                        key: self.video && packet.payload[..2] == [0x10, 0],
                        seq: *packet.seq_no,
                        time: packet.header.timestamp,
                    });
                }
                Output::Event(_) => {}
            }
        }
    }

    fn slot_of(&mut self, ssrc: Ssrc) -> usize {
        let mut direct = self.rtc.direct_api();
        let mid = direct.stream_rx(&ssrc).unwrap().mid();
        self.slots.iter().position(|slot| *slot == mid).unwrap()
    }

    pub fn count(&self, from: u8) -> usize {
        self.heard.iter().filter(|heard| heard.from == from).count()
    }

    pub fn count_note(&self, from: u8, note: u8) -> usize {
        let matching = |heard: &&Heard| heard.from == from && heard.note == note;
        self.heard.iter().filter(matching).count()
    }
}

fn place(places: &Value, seat: &str) -> Option<usize> {
    let mut places = places.as_array().unwrap().iter();
    let place = places.find(|place| place["seat_id"] == seat)?;
    Some(place["slot"].as_u64().unwrap() as usize)
}

/// Run the clients and collect events until `done`, or fail after 15 seconds.
pub fn until(
    gateway: &mut Gateway,
    clients: &mut [Client],
    what: &str,
    mut done: impl FnMut(&Gateway, &[Client]) -> bool,
) {
    let end = Instant::now() + Duration::from_secs(15);
    while !done(gateway, clients) {
        assert!(Instant::now() < end, "timed out: {what}");
        clients.iter_mut().for_each(Client::pump);
        gateway.collect();
        std::thread::sleep(Duration::from_millis(2));
    }
}

pub fn run(gateway: &mut Gateway, clients: &mut [Client], time: Duration) {
    let end = Instant::now() + time;
    until(gateway, clients, "running", |_, _| Instant::now() >= end);
}

/// Open a seat with a good grant in `community`/`channel`.
pub fn join(gateway: &mut Gateway, name: u8, community: &str, channel: &str) -> Client {
    let (mut client, offer) = Client::new(name, true);
    let reply = gateway.open(&claims(community, channel, "publish"), &offer);
    client.accept(&reply);
    client.talking = true;
    client
}

/// A voice client and its claims, which a picture of the same member needs.
pub fn join_with(gateway: &mut Gateway, name: u8, claims: &Value) -> Client {
    let (mut client, offer) = Client::new(name, true);
    client.accept(&gateway.open(claims, &offer));
    client.talking = true;
    client
}

/// Send or watch a picture with a good grant.
pub fn picture(gateway: &mut Gateway, name: u8, voice: &Value, source: &str, seat: &str) -> Client {
    let (mut client, offer) = Client::picture(name, seat == "send");
    client.accept(&gateway.open(&picture_claims(voice, source, seat), &offer));
    client
}

pub fn connect(gateway: &mut Gateway, clients: &mut [Client]) {
    until(gateway, clients, "connecting", |gateway, clients| {
        clients
            .iter()
            .all(|client| client.connected && gateway.saw("connected", &client.seat))
    });
}
