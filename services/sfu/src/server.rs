//! One thread that waits for the gateway, the media socket and timers.

use std::io::{self, Read, Write};
use std::net::UdpSocket;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use mio::event::Source;
use mio::{Events, Interest, Poll, Token};

// The service only runs on Unix. Elsewhere a loopback TCP connection stands in
// for the Unix socket so that the tests can run, and `main` refuses to start.
#[cfg(not(unix))]
use mio::net::{TcpListener as Listener, TcpStream as Stream};
#[cfg(unix)]
use mio::net::{UnixListener as Listener, UnixStream as Stream};

use crate::config::{Community, Limits};
use crate::control::{Closed, Connection};
use crate::dtls;
use crate::engine::{Clock, Engine};
use crate::peer::Net;
use crate::wire::{self, Event, Request};

const MEDIA: Token = Token(0);
const GATEWAYS: Token = Token(1);
const GATEWAY: Token = Token(2);

/// Work per turn. A flood on one side must not starve the other.
const DATAGRAMS: usize = 64;
const REQUESTS: usize = 16;
/// Connections in a row that are turned away because of their user.
const STRANGERS: usize = 4;

pub struct Server {
    poll: Poll,
    ready: Events,
    engine: Engine,
    listener: Listener,
    /// Only one gateway at a time. Others wait in the listener's queue.
    gateway: Option<Connection<Stream>>,
    gateway_uid: u32,
    media_ready: bool,
    gateway_ready: bool,
    buffer: Vec<u8>,
}

impl Server {
    /// `relay` is the only address that media is taken from or sent to, and
    /// `gateway_uid` the only user whose connection is served.
    pub fn new(
        mut listener: Listener,
        media: UdpSocket,
        relay: std::net::IpAddr,
        gateway_uid: u32,
        communities: Vec<Community>,
        limits: Limits,
    ) -> io::Result<Self> {
        dtls::prepare();
        media.set_nonblocking(true)?;
        let mut net = Net {
            local: media.local_addr()?,
            socket: mio::net::UdpSocket::from_std(media),
            relay,
        };
        let poll = Poll::new()?;
        net.socket
            .register(poll.registry(), MEDIA, Interest::READABLE)?;
        listener.register(poll.registry(), GATEWAYS, Interest::READABLE)?;
        Ok(Self {
            poll,
            ready: Events::with_capacity(16),
            engine: Engine::new(communities, limits, net, Instant::now()),
            listener,
            gateway: None,
            gateway_uid,
            media_ready: true,
            gateway_ready: false,
            buffer: vec![0; 2_048],
        })
    }

    /// Wait up to `patience` for something to do, then do a bounded part of it.
    pub fn turn(&mut self, patience: Duration) -> io::Result<()> {
        let timeout = if self.media_ready || self.gateway_ready {
            Duration::ZERO
        } else {
            let wake = self.engine.wake();
            wake.map_or(patience, |at| {
                at.saturating_duration_since(Instant::now()).min(patience)
            })
        };
        match self.poll.poll(&mut self.ready, Some(timeout)) {
            Err(error) if error.kind() != io::ErrorKind::Interrupted => return Err(error),
            _ => {}
        }
        for event in &self.ready {
            match event.token() {
                MEDIA => self.media_ready = true,
                // Every turn flushes, so a writable stream only has to end the
                // wait. Reading then would arm the event again, without end.
                GATEWAY => {
                    self.gateway_ready |=
                        event.is_readable() || event.is_read_closed() || event.is_error();
                }
                _ => {}
            }
        }

        if let Err(closed) = self.serve_gateway() {
            self.lose_gateway(&closed);
        }
        self.receive_media()?;
        self.engine.tick(clock());
        let events = self.engine.take_events();
        // A gateway that missed an event would show a wrong room from then on.
        // On its next connection it hears the current state again.
        if let Some(gateway) = &mut self.gateway
            && let Err(closed) = deliver(gateway, &events)
        {
            self.lose_gateway(&closed);
        }
        Ok(())
    }

    fn lose_gateway(&mut self, closed: &Closed) {
        self.engine.gateway_lost(Instant::now());
        let seats = self.engine.seat_ids().len();
        eprintln!("sfu: {}; {seats} seats remain", closed.0);
        if let Some(mut gateway) = self.gateway.take() {
            let _ = self.poll.registry().deregister(&mut gateway.stream);
        }
        self.gateway_ready = false;
    }

    fn serve_gateway(&mut self) -> Result<(), Closed> {
        if self.gateway.is_none() && !self.accept() {
            return Ok(());
        }
        let Some(gateway) = &mut self.gateway else {
            return Ok(());
        };
        for _ in 0..REQUESTS {
            if let Some((id, request)) = gateway.next()? {
                let slow = matches!(request, Request::Open(_) | Request::Restart { .. });
                let reply = self.engine.handle(request, clock());
                gateway.push(&wire::encode_reply(id, &reply))?;
                if slow {
                    // Audio goes first. The next turn continues here.
                    self.gateway_ready = true;
                    break;
                }
            } else if self.gateway_ready {
                self.gateway_ready = gateway.read()?;
            } else {
                break;
            }
        }
        gateway.flush()
    }

    fn accept(&mut self) -> bool {
        for _ in 0..STRANGERS {
            let Ok((mut stream, _)) = self.listener.accept() else {
                return false;
            };
            if !is_user(&stream, self.gateway_uid) {
                eprintln!("sfu: refused a connection from another user");
                continue;
            }
            let interest = Interest::READABLE | Interest::WRITABLE;
            let registry = self.poll.registry();
            if stream.register(registry, GATEWAY, interest).is_err() {
                return false;
            }
            let mut gateway = Connection::new(stream);
            let hello = self.engine.gateway_connected();
            let seats = self.engine.seat_ids().len();
            eprintln!("sfu: the gateway connected; {seats} seats are live");
            self.gateway = deliver(&mut gateway, &[hello]).is_ok().then_some(gateway);
            self.gateway_ready = true;
            return self.gateway.is_some();
        }
        false
    }

    fn receive_media(&mut self) -> io::Result<()> {
        if !self.media_ready {
            return Ok(());
        }
        for _ in 0..DATAGRAMS {
            match self.engine.net().receive(&mut self.buffer) {
                Ok((length, source)) => {
                    self.engine
                        .datagram(&self.buffer[..length], source, clock());
                }
                Err(error) => match error.kind() {
                    io::ErrorKind::WouldBlock => {
                        self.media_ready = false;
                        break;
                    }
                    // Windows reports an earlier send here.
                    io::ErrorKind::Interrupted
                    | io::ErrorKind::ConnectionReset
                    | io::ErrorKind::ConnectionRefused => {}
                    _ if cfg!(windows) => {}
                    _ => return Err(error),
                },
            }
        }
        Ok(())
    }
}

fn deliver<S: Read + Write>(gateway: &mut Connection<S>, events: &[Event]) -> Result<(), Closed> {
    for event in events {
        gateway.push(&wire::encode_event(event))?;
    }
    gateway.flush()
}

#[cfg(target_os = "linux")]
fn is_user(stream: &Stream, uid: u32) -> bool {
    let peer = rustix::net::sockopt::socket_peercred(stream);
    peer.is_ok_and(|peer| peer.uid.as_raw() == uid)
}

// `main` refuses to start here.
#[cfg(not(target_os = "linux"))]
fn is_user(_: &Stream, _: u32) -> bool {
    true
}

fn clock() -> Clock {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    Clock {
        mono: Instant::now(),
        // A clock before 1970 accepts no grant.
        wall: since.map_or(0, |since| since.as_millis() as u64),
    }
}

/// Bind the control socket in a directory that only this user can change and
/// only its group can enter. The gateway's user must be in that group.
#[cfg(target_os = "linux")]
pub fn listen(path: &std::path::Path) -> io::Result<Listener> {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};

    let refuse = |why| Err(io::Error::new(io::ErrorKind::PermissionDenied, why));
    let Some(parent) = path.parent() else {
        return refuse("the control socket needs a directory");
    };
    let directory = fs::symlink_metadata(parent)?;
    if !directory.is_dir() || directory.mode() & 0o027 != 0 {
        return refuse("the control directory must have mode 0750 or 0700");
    }
    if directory.uid() != rustix::process::geteuid().as_raw() {
        return refuse("the control directory must belong to this user");
    }
    match fs::symlink_metadata(path) {
        // Left behind by an earlier run. The media port, bound first, already
        // shows that no other instance is live.
        Ok(old) if old.file_type().is_socket() => fs::remove_file(path)?,
        Ok(_) => return refuse("the control path exists and is not a socket"),
        Err(error) if error.kind() == io::ErrorKind::NotFound => {}
        Err(error) => return Err(error),
    }
    let listener = Listener::bind(path)?;
    if fs::symlink_metadata(path)?.gid() != directory.gid() {
        fs::remove_file(path)?;
        return refuse("the control directory must belong to this user's main group");
    }
    fs::set_permissions(path, Permissions::from_mode(0o660))?;
    Ok(listener)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[cfg(not(unix))]
    use std::net::TcpStream;

    #[test]
    #[cfg(not(unix))]
    fn joins_take_turns_and_unread_events_end_the_connection() {
        let listener = Listener::bind("127.0.0.1:0".parse().unwrap()).unwrap();
        let address = listener.local_addr().unwrap();
        overflow(listener, || TcpStream::connect(address).unwrap());
    }

    #[test]
    #[cfg(unix)]
    fn joins_take_turns_and_unread_events_end_the_connection() {
        let name = format!("sfu-overflow-{}.sock", std::process::id());
        let path = std::env::temp_dir().join(name);
        let _ = std::fs::remove_file(&path);
        let listener = Listener::bind(&path).unwrap();
        overflow(listener, || {
            std::os::unix::net::UnixStream::connect(&path).unwrap()
        });
        std::fs::remove_file(&path).unwrap();
    }

    fn overflow<S: Read + Write>(listener: Listener, connect: impl Fn() -> S) {
        let relay = "127.0.0.1".parse().unwrap();
        let media = UdpSocket::bind("127.0.0.1:0").unwrap();
        #[cfg(target_os = "linux")]
        let uid = rustix::process::geteuid().as_raw();
        #[cfg(not(target_os = "linux"))]
        let uid = 0;
        let mut server =
            Server::new(listener, media, relay, uid, Vec::new(), Limits::default()).unwrap();
        let step = Duration::from_millis(5);

        // Joins take turns with audio, however many arrive together.
        let mut busy = connect();
        (0..10).for_each(|_| server.turn(step).unwrap());
        let restart =
            br#"{"version":1,"id":1,"type":"restart","seat_id":"CQkJCQkJCQkJCQkJCQkJCQ","sdp":""}"#;
        let frame = [&(restart.len() as u32).to_be_bytes()[..], restart].concat();
        busy.write_all(&frame.repeat(5)).unwrap();
        std::thread::sleep(Duration::from_millis(50));
        let mut replies = vec![0; 4_096];
        assert!(busy.read(&mut replies).unwrap() > 0, "the greeting");
        let answered = |server: &mut Server, busy: &mut S, replies: &mut [u8]| {
            server.turn(step).unwrap();
            std::thread::sleep(Duration::from_millis(5));
            let length = busy.read(replies).unwrap();
            String::from_utf8_lossy(&replies[..length])
                .matches("refused")
                .count()
        };
        for _ in 0..5 {
            assert_eq!(answered(&mut server, &mut busy, &mut replies), 1);
        }
        drop(busy);
        (0..10).for_each(|_| server.turn(step).unwrap());
        assert!(server.gateway.is_none());

        let _silent = connect();
        (0..10).for_each(|_| server.turn(step).unwrap());
        assert!(server.gateway.is_some());
        // Far more than the limit and what the system buffers.
        for _ in 0..200 {
            for _ in 0..1_000 {
                server.engine.note(Event::Connected {
                    seat_id: "x".repeat(22),
                });
            }
            server.turn(Duration::ZERO).unwrap();
        }
        assert!(server.gateway.is_none(), "events were lost in silence");

        let mut next = connect();
        (0..10).for_each(|_| server.turn(step).unwrap());
        assert!(server.gateway.is_some());
        let mut hello = [0; 64];
        let length = next.read(&mut hello).unwrap();
        assert!(String::from_utf8_lossy(&hello[4..length]).contains("hello"));
    }
}
