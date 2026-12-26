//! One thread that waits for the gateway, the media socket and timers.

use std::io;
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
use crate::engine::{Clock, Engine};
use crate::peer::Net;
use crate::wire::{self, Event};

const MEDIA: Token = Token(0);
const GATEWAYS: Token = Token(1);
const GATEWAY: Token = Token(2);

/// Work per turn. A flood on one side must not starve the other.
const DATAGRAMS: usize = 64;
const REQUESTS: usize = 16;

pub struct Server {
    poll: Poll,
    ready: Events,
    engine: Engine,
    listener: Listener,
    /// Only one gateway at a time. Others wait in the listener's queue.
    gateway: Option<Connection<Stream>>,
    media_ready: bool,
    gateway_ready: bool,
    buffer: Vec<u8>,
}

impl Server {
    /// `relay` is the only address that media is taken from or sent to.
    pub fn new(
        mut listener: Listener,
        media: UdpSocket,
        relay: std::net::IpAddr,
        communities: Vec<Community>,
        limits: Limits,
    ) -> io::Result<Self> {
        str0m::crypto::from_feature_flags().install_process_default();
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

        if let Err(Closed(reason)) = self.serve_gateway() {
            // Live seats keep their grants' expiry. Nobody can open another.
            eprintln!(
                "sfu: {reason}; {} seats remain",
                self.engine.seat_ids().len()
            );
            if let Some(mut gateway) = self.gateway.take() {
                let _ = self.poll.registry().deregister(&mut gateway.stream);
            }
            self.gateway_ready = false;
        }
        self.receive_media()?;
        self.engine.tick(clock());

        let events = self.engine.take_events();
        if let Some(gateway) = &mut self.gateway {
            // An error shows again at the next read or push.
            for event in &events {
                if gateway.push(&wire::encode_event(event)).is_err() {
                    self.gateway_ready = true;
                }
            }
            if gateway.flush().is_err() {
                self.gateway_ready = true;
            }
        }
        Ok(())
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
                let reply = self.engine.handle(request, clock());
                gateway.push(&wire::encode_reply(id, &reply))?;
            } else if self.gateway_ready {
                self.gateway_ready = gateway.read()?;
            } else {
                break;
            }
        }
        gateway.flush()
    }

    fn accept(&mut self) -> bool {
        let Ok((mut stream, _)) = self.listener.accept() else {
            return false;
        };
        let interest = Interest::READABLE | Interest::WRITABLE;
        let registry = self.poll.registry();
        if stream.register(registry, GATEWAY, interest).is_err() {
            return false;
        }
        let mut gateway = Connection::new(stream);
        let seats = self.engine.seat_ids();
        eprintln!("sfu: the gateway connected; {} seats are live", seats.len());
        // Events from before the snapshot would only repeat it.
        self.engine.take_events();
        let greeted = gateway.push(&wire::encode_event(&Event::Hello { seats }));
        self.gateway = greeted.is_ok().then_some(gateway);
        self.gateway_ready = true;
        self.gateway.is_some()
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

fn clock() -> Clock {
    let since = SystemTime::now().duration_since(UNIX_EPOCH);
    Clock {
        mono: Instant::now(),
        // A clock before 1970 accepts no grant.
        wall: since.map_or(0, |since| since.as_millis() as u64),
    }
}

/// Bind the control socket in a directory that only this user can enter.
#[cfg(unix)]
pub fn listen(path: &std::path::Path) -> io::Result<Listener> {
    use std::fs::{self, Permissions};
    use std::os::unix::fs::{FileTypeExt, MetadataExt, PermissionsExt};

    let refuse = |why| Err(io::Error::new(io::ErrorKind::PermissionDenied, why));
    let Some(parent) = path.parent() else {
        return refuse("the control socket needs a directory");
    };
    let directory = fs::symlink_metadata(parent)?;
    if !directory.is_dir() || directory.mode() & 0o077 != 0 {
        return refuse("the control directory must have mode 0700");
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
    fs::set_permissions(path, Permissions::from_mode(0o600))?;
    if fs::symlink_metadata(path)?.uid() != directory.uid() {
        fs::remove_file(path)?;
        return refuse("the control directory must belong to this user");
    }
    Ok(listener)
}
