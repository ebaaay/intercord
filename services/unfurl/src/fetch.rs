//! Fetches one page and its preview image. Every hop passes the same checks.
use crate::{address::is_public, page};
use rustls::{
    client::Resumption, crypto::aws_lc_rs, pki_types::ServerName, ClientConfig, ClientConnection,
    RootCertStore, StreamOwned,
};
use serde::Serialize;
use std::{
    io::{self, BufRead, BufReader, ErrorKind, Read, Write},
    net::{IpAddr, SocketAddr, TcpStream, ToSocketAddrs},
    sync::{mpsc, Arc},
    thread,
    time::{Duration, Instant},
};
use url::{Host, Position, Url};

/// For everything: names, connections, redirects, the page and the image.
pub const TOTAL_TIME: Duration = Duration::from_secs(5);
pub const MAX_URL: usize = 2048;
pub const MAX_PAGE: usize = 1024 * 1024;
pub const MAX_IMAGE: usize = 2 * 1024 * 1024;
const MAX_REDIRECTS: usize = 3;
const MAX_HEAD: usize = 64 * 1024;
const MAX_HEADERS: usize = 128;
const MAX_INTERIM: usize = 3;
const MAX_CHUNK_LINE: usize = 256;
const MAX_TRIES_PER_FAMILY: usize = 2;
const CONNECT_TIME: Duration = Duration::from_secs(2);

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    InvalidRequest,
    UrlRefused,
    DnsFailed,
    AddressRefused,
    ConnectFailed,
    TlsFailed,
    TooManyRedirects,
    HttpStatus,
    ResponseRefused,
    Timeout,
    NothingFound,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Image {
    /// From the first bytes, not from the server's claim.
    pub kind: &'static str,
    pub bytes: Vec<u8>,
}

#[derive(Debug, PartialEq, Eq)]
pub struct Preview {
    pub title: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    pub image: Option<Image>,
}

/// Name lookup and TCP. `System` is the only implementation outside `#[cfg(test)]`.
pub trait Network: Send + Sync {
    fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>>;
    fn connect(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream>;
}

struct System;

impl Network for System {
    fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        // The final dot keeps search domains from /etc/resolv.conf out of the lookup.
        let answers = (format!("{host}."), 443).to_socket_addrs()?;
        Ok(answers.map(|address| address.ip()).collect())
    }

    fn connect(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        TcpStream::connect_timeout(&address, timeout)
    }
}

pub struct Fetcher {
    network: Arc<dyn Network>,
    tls: Arc<ClientConfig>,
}

impl Fetcher {
    /// The real network and the bundled Mozilla roots. No setting can replace either.
    pub fn system() -> Self {
        let roots = webpki_roots::TLS_SERVER_ROOTS.iter().cloned().collect();
        Self::with(Arc::new(System), roots)
    }

    /// Private, so only this module and its tests can choose a network or trust root.
    fn with(network: Arc<dyn Network>, roots: RootCertStore) -> Self {
        let mut tls = ClientConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("aws-lc-rs supports the default TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
        tls.alpn_protocols = vec![b"http/1.1".to_vec()];
        tls.resumption = Resumption::disabled();
        Self {
            network,
            tls: Arc::new(tls),
        }
    }

    pub fn preview(&self, url: &str) -> Result<Preview, Reason> {
        let deadline = Deadline(Instant::now() + TOTAL_TIME);
        let (base, html) = self.get(check_url(None, url)?, Want::Page, deadline)?;
        let page = page::read(&html);
        // A bad image costs only the image.
        let image = page.image.and_then(|image| {
            let url = check_url(Some(&base), &image).ok()?;
            let (_, bytes) = self.get(url, Want::Image, deadline).ok()?;
            let kind = image_kind(&bytes)?;
            Some(Image { kind, bytes })
        });
        let preview = Preview {
            title: page.title,
            description: page.description,
            site_name: page.site_name,
            image,
        };
        let empty = preview.title.is_none()
            && preview.description.is_none()
            && preview.site_name.is_none()
            && preview.image.is_none();
        if empty {
            return Err(Reason::NothingFound);
        }
        Ok(preview)
    }

    fn get(&self, mut url: Url, want: Want, deadline: Deadline) -> Result<(Url, Vec<u8>), Reason> {
        for _ in 0..=MAX_REDIRECTS {
            match self.request(&url, want, deadline)? {
                Answer::Body(body) => return Ok((url, body)),
                Answer::Redirect(location) => url = check_url(Some(&url), &location)?,
            }
        }
        Err(Reason::TooManyRedirects)
    }

    fn request(&self, url: &Url, want: Want, deadline: Deadline) -> Result<Answer, Reason> {
        let host = url.host_str().ok_or(Reason::UrlRefused)?;
        let name = ServerName::try_from(host.to_owned()).map_err(|_| Reason::UrlRefused)?;
        let mut socket = Timed {
            socket: self.connect(host, deadline)?,
            deadline,
        };
        let mut tls = ClientConnection::new(self.tls.clone(), name).or(Err(Reason::TlsFailed))?;
        while tls.is_handshaking() {
            tls.complete_io(&mut socket).map_err(failure)?;
        }
        let mut stream = BufReader::new(StreamOwned::new(tls, socket));
        let request = format!(
            "GET {} HTTP/1.1\r\nHost: {host}\r\nUser-Agent: Intercord-Unfurl/{}\r\n\
             Accept: {}\r\nAccept-Encoding: identity\r\nConnection: close\r\n\r\n",
            &url[Position::BeforePath..Position::AfterQuery],
            env!("CARGO_PKG_VERSION"),
            want.accept(),
        );
        let connection = stream.get_mut();
        connection.write_all(request.as_bytes()).map_err(failure)?;
        connection.flush().map_err(failure)?;
        read_answer(&mut stream, want)
    }

    /// Connects to an address that was just checked. The name is not looked up again.
    fn connect(&self, host: &str, deadline: Deadline) -> Result<TcpStream, Reason> {
        let (send, answers) = mpsc::channel();
        let (network, name) = (self.network.clone(), host.to_owned());
        // The system lookup cannot be cancelled, so the deadline abandons it. The process ends
        // after one request and takes the thread with it.
        thread::spawn(move || send.send(network.resolve(&name)));
        let answers = answers
            .recv_timeout(deadline.left()?)
            .or(Err(Reason::Timeout))?
            .or(Err(Reason::DnsFailed))?;
        if answers.is_empty() {
            return Err(Reason::DnsFailed);
        }
        if !answers.iter().copied().all(is_public) {
            return Err(Reason::AddressRefused);
        }
        let mut tries = [0; 2];
        for address in answers {
            let tried = &mut tries[usize::from(address.is_ipv6())];
            *tried += 1;
            if *tried > MAX_TRIES_PER_FAMILY {
                continue;
            }
            let timeout = deadline.left()?.min(CONNECT_TIME);
            if let Ok(socket) = self.network.connect((address, 443).into(), timeout) {
                return Ok(socket);
            }
        }
        deadline.left()?;
        Err(Reason::ConnectFailed)
    }
}

/// HTTPS on port 443 to a dotted name, without credentials. Relative links need a base.
fn check_url(base: Option<&Url>, raw: &str) -> Result<Url, Reason> {
    // The parser would silently drop tabs and line breaks.
    if raw.len() > MAX_URL || raw.chars().any(|c| c.is_control() || c == ' ') {
        return Err(Reason::UrlRefused);
    }
    let url = Url::options()
        .base_url(base)
        .parse(raw)
        .or(Err(Reason::UrlRefused))?;
    // The parser turns every spelling of an IP address into `Ipv4` or `Ipv6`.
    let named = matches!(url.host(), Some(Host::Domain(name))
        if name.contains('.') && !name.ends_with('.') && !name.ends_with(".localhost"));
    let allowed = url.scheme() == "https"
        && url.port_or_known_default() == Some(443)
        && url.username().is_empty()
        && url.password().is_none()
        && named
        && url.as_str().len() <= MAX_URL;
    allowed.then_some(url).ok_or(Reason::UrlRefused)
}

fn image_kind(bytes: &[u8]) -> Option<&'static str> {
    if bytes.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if bytes.starts_with(b"\xff\xd8\xff") {
        Some("image/jpeg")
    } else if bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP") {
        Some("image/webp")
    } else {
        None
    }
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Want {
    /// Cut at the limit. The useful tags are near the top.
    Page,
    /// Refused above the limit. Part of an image is useless.
    Image,
}

impl Want {
    fn accept(self) -> &'static str {
        match self {
            Self::Page => "text/html,application/xhtml+xml",
            Self::Image => "image/png,image/jpeg,image/webp",
        }
    }

    fn limit(self) -> usize {
        match self {
            Self::Page => MAX_PAGE,
            Self::Image => MAX_IMAGE,
        }
    }
}

#[derive(Debug)]
enum Answer {
    Body(Vec<u8>),
    Redirect(String),
}

enum Length {
    Exact(u64),
    Chunked,
    UntilClose,
}

fn read_answer(stream: &mut impl BufRead, want: Want) -> Result<Answer, Reason> {
    for _ in 0..=MAX_INTERIM {
        let head = read_head(stream)?;
        let mut headers = [httparse::EMPTY_HEADER; MAX_HEADERS];
        let mut response = httparse::Response::new(&mut headers);
        if !matches!(response.parse(&head), Ok(status) if status.is_complete()) {
            return Err(Reason::ResponseRefused);
        }
        match response.code {
            Some(100 | 102..=199) => continue,
            Some(200) => {}
            Some(301 | 302 | 303 | 307 | 308) => {
                let location = header(response.headers, "location")?;
                return location
                    .map(|location| Answer::Redirect(location.to_owned()))
                    .ok_or(Reason::ResponseRefused);
            }
            _ => return Err(Reason::HttpStatus),
        }
        // Nothing here can decompress, so a small body cannot become a large one.
        let encoding = header(response.headers, "content-encoding")?;
        if !encoding.is_none_or(|encoding| encoding.eq_ignore_ascii_case("identity")) {
            return Err(Reason::ResponseRefused);
        }
        let kind = header(response.headers, "content-type")?.unwrap_or_default();
        let kind = kind.split(';').next().unwrap_or_default().trim();
        let html = ["text/html", "application/xhtml+xml"];
        if want == Want::Page && !html.iter().any(|html| kind.eq_ignore_ascii_case(html)) {
            return Err(Reason::ResponseRefused);
        }
        let length = body_length(response.headers)?;
        return read_body(stream, length, want).map(Answer::Body);
    }
    Err(Reason::ResponseRefused)
}

fn read_head(stream: &mut impl BufRead) -> Result<Vec<u8>, Reason> {
    let mut head = Vec::new();
    let mut limited = stream.take(MAX_HEAD as u64);
    while !head.ends_with(b"\r\n\r\n") {
        let line = limited.read_until(b'\n', &mut head).map_err(failure)?;
        if line == 0 {
            return Err(Reason::ResponseRefused);
        }
    }
    Ok(head)
}

/// The only value of a header. Repeated or non-UTF-8 values are refused.
fn header<'a>(headers: &[httparse::Header<'a>], name: &str) -> Result<Option<&'a str>, Reason> {
    let mut values = headers
        .iter()
        .filter(|header| header.name.eq_ignore_ascii_case(name));
    let value = values.next();
    if values.next().is_some() {
        return Err(Reason::ResponseRefused);
    }
    value
        .map(|header| std::str::from_utf8(header.value).map(str::trim))
        .transpose()
        .or(Err(Reason::ResponseRefused))
}

fn body_length(headers: &[httparse::Header]) -> Result<Length, Reason> {
    let length = header(headers, "content-length")?;
    match (header(headers, "transfer-encoding")?, length) {
        (Some(coding), None) if coding.eq_ignore_ascii_case("chunked") => Ok(Length::Chunked),
        (None, Some(length)) if length.bytes().all(|byte| byte.is_ascii_digit()) => length
            .parse()
            .map(Length::Exact)
            .or(Err(Reason::ResponseRefused)),
        (None, None) => Ok(Length::UntilClose),
        _ => Err(Reason::ResponseRefused),
    }
}

/// Holds at most `limit + 1` bytes, whatever the server announces or sends.
fn read_body(stream: &mut impl BufRead, length: Length, want: Want) -> Result<Vec<u8>, Reason> {
    let limit = want.limit();
    let mut body = Vec::new();
    match length {
        Length::Exact(length) => {
            if want == Want::Image && length > limit as u64 {
                return Err(Reason::ResponseRefused);
            }
            append(stream, &mut body, length.min(limit as u64))?;
        }
        Length::Chunked => {
            while body.len() <= limit {
                let size = chunk_size(stream)?;
                if size == 0 {
                    break;
                }
                let room = (limit + 1 - body.len()) as u64;
                append(stream, &mut body, size.min(room))?;
                if size < room {
                    let mut end = [0; 2];
                    stream.read_exact(&mut end).map_err(failure)?;
                    if end != *b"\r\n" {
                        return Err(Reason::ResponseRefused);
                    }
                }
            }
        }
        // rustls reports a connection cut without a TLS goodbye as an error.
        Length::UntilClose => {
            let mut rest = stream.take(limit as u64 + 1);
            rest.read_to_end(&mut body).map_err(failure)?;
        }
    }
    if body.len() > limit {
        if want == Want::Image {
            return Err(Reason::ResponseRefused);
        }
        body.truncate(limit);
    }
    Ok(body)
}

fn append(stream: &mut impl BufRead, body: &mut Vec<u8>, length: u64) -> Result<(), Reason> {
    let read = stream.take(length).read_to_end(body).map_err(failure)?;
    if read as u64 != length {
        return Err(Reason::ResponseRefused);
    }
    Ok(())
}

fn chunk_size(stream: &mut impl BufRead) -> Result<u64, Reason> {
    let mut line = Vec::new();
    let mut limited = stream.take(MAX_CHUNK_LINE as u64);
    limited.read_until(b'\n', &mut line).map_err(failure)?;
    let line = line.strip_suffix(b"\r\n").ok_or(Reason::ResponseRefused)?;
    let size = line.split(|byte| *byte == b';').next().unwrap_or_default();
    let size = size.trim_ascii_end();
    // Without this check the parser would accept a plus sign.
    if !size.iter().all(u8::is_ascii_hexdigit) {
        return Err(Reason::ResponseRefused);
    }
    std::str::from_utf8(size)
        .ok()
        .and_then(|size| u64::from_str_radix(size, 16).ok())
        .ok_or(Reason::ResponseRefused)
}

#[derive(Clone, Copy)]
struct Deadline(Instant);

impl Deadline {
    fn left(self) -> Result<Duration, Reason> {
        self.0
            .checked_duration_since(Instant::now())
            .filter(|left| !left.is_zero())
            .ok_or(Reason::Timeout)
    }
}

/// Gives each read and write only the time left overall, so a slow drip cannot extend it.
struct Timed {
    socket: TcpStream,
    deadline: Deadline,
}

impl Timed {
    fn left(&self) -> io::Result<Option<Duration>> {
        let left = self.deadline.left();
        left.map(Some).or(Err(ErrorKind::TimedOut.into()))
    }
}

/// Unix reports a socket timeout as `WouldBlock`.
fn timed_out(error: io::Error) -> io::Error {
    match error.kind() {
        ErrorKind::WouldBlock => ErrorKind::TimedOut.into(),
        _ => error,
    }
}

impl Read for Timed {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        self.socket.set_read_timeout(self.left()?)?;
        self.socket.read(buffer).map_err(timed_out)
    }
}

impl Write for Timed {
    fn write(&mut self, buffer: &[u8]) -> io::Result<usize> {
        self.socket.set_write_timeout(self.left()?)?;
        self.socket.write(buffer).map_err(timed_out)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.socket.flush()
    }
}

fn failure(error: io::Error) -> Reason {
    match error.kind() {
        ErrorKind::TimedOut => Reason::Timeout,
        // rustls wraps certificate and protocol errors this way.
        ErrorKind::InvalidData => Reason::TlsFailed,
        _ => Reason::ConnectFailed,
    }
}

#[cfg(test)]
#[path = "tests.rs"]
mod tests;
