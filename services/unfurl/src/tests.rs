//! Real TLS servers on loopback, reached through an invented name lookup and trust root.
use super::*;
use rcgen::{BasicConstraints, CertificateParams, DnType, IsCa, Issuer, KeyPair};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig, ServerConnection};
use std::{
    collections::HashMap,
    net::TcpListener,
    sync::{
        atomic::{AtomicUsize, Ordering},
        LazyLock, Mutex,
    },
};

/// tests/release.sh looks for this name in the release program.
const TEST_ROOT: &str = "intercord-unfurl-test-root";
const PUBLIC: &str = "93.184.215.14";
const OTHER_PUBLIC: &str = "2606:4700::1111";
const PNG: &[u8] = b"\x89PNG\r\n\x1a\nrest";

type Tls = StreamOwned<ServerConnection, TcpStream>;

struct Authority {
    issuer: Issuer<'static, KeyPair>,
    certificate: rcgen::Certificate,
}

static AUTHORITY: LazyLock<Authority> = LazyLock::new(|| {
    let key = KeyPair::generate().unwrap();
    let mut params = CertificateParams::default();
    params.is_ca = IsCa::Ca(BasicConstraints::Unconstrained);
    params
        .distinguished_name
        .push(DnType::CommonName, TEST_ROOT);
    let certificate = params.self_signed(&key).unwrap();
    Authority {
        issuer: Issuer::new(params, key),
        certificate,
    }
});

fn certificate(change: impl FnOnce(&mut CertificateParams)) -> Arc<ServerConfig> {
    let key = KeyPair::generate().unwrap();
    let names = ["example.com", "other.example"].map(String::from);
    let mut params = CertificateParams::new(names).unwrap();
    change(&mut params);
    let leaf = params.signed_by(&key, &AUTHORITY.issuer).unwrap();
    let config = ServerConfig::builder_with_provider(Arc::new(aws_lc_rs::default_provider()))
        .with_safe_default_protocol_versions()
        .unwrap()
        .with_no_client_auth()
        .with_single_cert(
            vec![leaf.der().clone()],
            PrivatePkcs8KeyDer::from(key.serialize_der()).into(),
        )
        .unwrap();
    Arc::new(config)
}

struct Server {
    address: SocketAddr,
    /// TCP connections, counted before TLS.
    connections: Arc<AtomicUsize>,
    requests: Arc<Mutex<Vec<String>>>,
}

impl Server {
    fn start(answer: impl Fn(&str, &mut Tls) -> io::Result<()> + Send + Sync + 'static) -> Self {
        Self::with(certificate(|_| {}), answer)
    }

    fn with(
        config: Arc<ServerConfig>,
        answer: impl Fn(&str, &mut Tls) -> io::Result<()> + Send + Sync + 'static,
    ) -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let server = Self {
            address: listener.local_addr().unwrap(),
            connections: Arc::default(),
            requests: Arc::default(),
        };
        let (connections, requests) = (server.connections.clone(), server.requests.clone());
        let answer = Arc::new(answer);
        thread::spawn(move || {
            for socket in listener.incoming() {
                connections.fetch_add(1, Ordering::SeqCst);
                let (config, requests) = (config.clone(), requests.clone());
                let answer = answer.clone();
                thread::spawn(move || -> io::Result<()> {
                    let tls = ServerConnection::new(config).unwrap();
                    let mut stream = StreamOwned::new(tls, socket?);
                    let mut request = Vec::new();
                    while !request.ends_with(b"\r\n\r\n") {
                        let mut byte = [0];
                        stream.read_exact(&mut byte)?;
                        request.push(byte[0]);
                    }
                    let request = String::from_utf8(request).unwrap();
                    requests.lock().unwrap().push(request.clone());
                    let path = request.split(' ').nth(1).unwrap();
                    answer(path, &mut stream)?;
                    stream.conn.send_close_notify();
                    stream.flush()?;
                    // Lets the client read everything before the socket goes away.
                    stream.sock.shutdown(std::net::Shutdown::Write)?;
                    io::copy(&mut stream.sock, &mut io::sink()).map(drop)
                });
            }
        });
        server
    }

    fn connections(&self) -> usize {
        self.connections.load(Ordering::SeqCst)
    }

    fn requests(&self) -> Vec<String> {
        self.requests.lock().unwrap().clone()
    }
}

#[derive(Default)]
struct TestNetwork {
    /// Answers for each name, one list per lookup. The last list repeats.
    names: HashMap<String, Vec<Vec<IpAddr>>>,
    routes: HashMap<SocketAddr, SocketAddr>,
    lookups: Mutex<Vec<String>>,
    dialed: Mutex<Vec<SocketAddr>>,
}

impl TestNetwork {
    fn name(mut self, name: &str, answers: &[&str]) -> Self {
        let answers = answers.iter().map(|ip| ip.parse().unwrap()).collect();
        self.names.entry(name.into()).or_default().push(answers);
        self
    }

    fn route(mut self, address: &str, server: &Server) -> Self {
        let address = (address.parse::<IpAddr>().unwrap(), 443).into();
        self.routes.insert(address, server.address);
        self
    }

    fn dialed(&self) -> Vec<String> {
        let dialed = self.dialed.lock().unwrap();
        dialed.iter().map(SocketAddr::to_string).collect()
    }
}

impl Network for TestNetwork {
    fn resolve(&self, host: &str) -> io::Result<Vec<IpAddr>> {
        let mut lookups = self.lookups.lock().unwrap();
        let earlier = lookups.iter().filter(|name| *name == host).count();
        lookups.push(host.into());
        drop(lookups);
        if host == "slow.example" {
            thread::sleep(TOTAL_TIME * 3);
        }
        let answers = self.names.get(host).ok_or(ErrorKind::NotFound)?;
        Ok(answers[earlier.min(answers.len() - 1)].clone())
    }

    fn connect(&self, address: SocketAddr, timeout: Duration) -> io::Result<TcpStream> {
        self.dialed.lock().unwrap().push(address);
        let server = self.routes.get(&address);
        TcpStream::connect_timeout(server.ok_or(ErrorKind::ConnectionRefused)?, timeout)
    }
}

fn fetch(network: &Arc<TestNetwork>, url: &str) -> Result<Preview, Reason> {
    let mut roots = RootCertStore::empty();
    roots.add(AUTHORITY.certificate.der().clone()).unwrap();
    Fetcher::with(network.clone(), roots).preview(url)
}

/// example.com is one public address that leads to `server`.
fn network(server: &Server) -> TestNetwork {
    TestNetwork::default()
        .name("example.com", &[PUBLIC])
        .route(PUBLIC, server)
}

fn ask(server: &Server) -> Result<Preview, Reason> {
    fetch(&Arc::new(network(server)), "https://example.com/")
}

fn respond(stream: &mut Tls, headers: &str, body: &[u8]) -> io::Result<()> {
    let length = body.len();
    write!(
        stream,
        "HTTP/1.1 200 OK\r\n{headers}Content-Length: {length}\r\n\r\n"
    )?;
    stream.write_all(body)
}

fn html(stream: &mut Tls, body: &str) -> io::Result<()> {
    respond(stream, "Content-Type: text/html\r\n", body.as_bytes())
}

fn redirect(stream: &mut Tls, location: &str) -> io::Result<()> {
    write!(
        stream,
        "HTTP/1.1 302 Found\r\nLocation: {location}\r\nContent-Length: 0\r\n\r\n"
    )
}

/// A server that sends these exact bytes and closes.
fn raw(answer: impl Into<Vec<u8>>) -> Server {
    let answer = answer.into();
    Server::start(move |_, stream| stream.write_all(&answer))
}

fn page(title: &str) -> Preview {
    Preview {
        title: Some(title.into()),
        description: None,
        site_name: None,
        image: None,
    }
}

#[test]
fn returns_text_and_image_bytes() {
    let server = Server::start(|path, stream| match path {
        "/a?b=1" => html(
            stream,
            "<title>Tag</title><meta property=og:title content='Hello'>
             <meta name=description content='World'><meta property=og:site_name content='Site'>
             <meta property=og:image content='/i.png'>",
        ),
        "/i.png" => respond(stream, "Set-Cookie: a=b\r\n", PNG),
        _ => unreachable!(),
    });
    let network = Arc::new(network(&server));
    let preview = fetch(&network, "https://example.com:443/a?b=1#part").unwrap();
    assert_eq!(
        preview,
        Preview {
            title: Some("Hello".into()),
            description: Some("World".into()),
            site_name: Some("Site".into()),
            image: Some(Image {
                kind: "image/png",
                bytes: PNG.into()
            }),
        }
    );
    let requests = server.requests();
    assert_eq!(
        requests[0],
        format!(
            "GET /a?b=1 HTTP/1.1\r\nHost: example.com\r\nUser-Agent: Intercord-Unfurl/{}\r\n\
             Accept: text/html,application/xhtml+xml\r\nAccept-Encoding: identity\r\n\
             Connection: close\r\n\r\n",
            env!("CARGO_PKG_VERSION")
        )
    );
    assert!(requests[1].starts_with("GET /i.png HTTP/1.1\r\n"));
}

#[test]
fn refused_urls_are_never_looked_up() {
    let network = Arc::new(TestNetwork::default());
    for url in [
        "",
        "example.com",
        "http://example.com/",
        "http://example.com:443/",
        "wss://example.com/",
        "ftp://example.com/",
        "file:///etc/passwd",
        "data:text/html,<title>x</title>",
        "https://example.com:8443/",
        "https://example.com:80/",
        "https://user@example.com/",
        "https://user:password@example.com/",
        "https://:password@example.com/",
        "https://localhost/",
        "https://app.localhost/",
        "https://gateway/",
        "https://example.com./",
        "https://127.0.0.1/",
        "https://2130706433/",
        "https://0x7f.1/",
        "https://0177.0.0.1/",
        "https://１２７.0.0.1/",
        "https://169.254.169.254/latest/meta-data/",
        "https://93.184.215.14/",
        "https://[::1]/",
        "https://[::ffff:127.0.0.1]/",
        "https://exa\tmple.com/",
        "https://example.com/a b",
        "https://example.com/\r\nHost: other",
        &format!("https://example.com/{}", "a".repeat(MAX_URL)),
        // Short enough as typed, too long once escaped.
        &format!("https://example.com/{}", "é".repeat(MAX_URL / 3)),
    ] {
        assert_eq!(fetch(&network, url), Err(Reason::UrlRefused), "{url}");
    }
    assert!(network.lookups.lock().unwrap().is_empty());
}

#[test]
fn addresses_that_are_not_public_are_never_dialed() {
    let server = Server::start(|_, stream| html(stream, "<title>Secret</title>"));
    for address in [
        "127.0.0.1",
        "10.0.0.1",
        "172.16.0.1",
        "192.168.3.1",
        "169.254.1.1",
        "169.254.169.254",
        "168.63.129.16",
        "100.100.100.200",
        "0.0.0.0",
        "::1",
        "fe80::1",
        "fd00:ec2::254",
        "::ffff:127.0.0.1",
        "::ffff:93.184.215.14",
        "64:ff9b::7f00:1",
        "2002:7f00:1::1",
    ] {
        let lists: [&[&str]; 3] = [&[address], &[PUBLIC, address], &[address, OTHER_PUBLIC]];
        for answers in lists {
            // Every answer leads to a working server, so only the check can stop this.
            let network = Arc::new(
                network(&server)
                    .route(address, &server)
                    .route(OTHER_PUBLIC, &server)
                    .name("mixed.example", answers),
            );
            let result = fetch(&network, "https://mixed.example/");
            assert_eq!(result, Err(Reason::AddressRefused), "{answers:?}");
            assert!(network.dialed().is_empty(), "{answers:?}");
        }
    }
    assert_eq!(server.connections(), 0);
}

#[test]
fn connects_to_the_address_that_was_checked() {
    let public = Server::start(|_, stream| html(stream, "<title>Public</title>"));
    let private = Server::start(|_, stream| html(stream, "<title>Secret</title>"));
    let network = Arc::new(
        network(&public)
            .name("example.com", &["127.0.0.1"])
            .route("127.0.0.1", &private),
    );
    // The second lookup would answer loopback, but the first request makes only one.
    let url = "https://example.com/";
    assert_eq!(fetch(&network, url), Ok(page("Public")));
    assert_eq!(network.lookups.lock().unwrap().len(), 1);
    assert_eq!(network.dialed(), [format!("{PUBLIC}:443")]);
    // The next request looks again and is refused.
    assert_eq!(fetch(&network, url), Err(Reason::AddressRefused));
    assert_eq!(network.dialed().len(), 1);
    assert_eq!(private.connections(), 0);
}

#[test]
fn a_name_that_changes_between_hops_is_checked_again() {
    let public = Server::start(|path, stream| match path {
        "/" => redirect(stream, "/next"),
        _ => html(
            stream,
            "<title>Text</title><meta property=og:image content=/i.png>",
        ),
    });
    let private = Server::start(|_, stream| respond(stream, "", PNG));
    let changing = || {
        network(&public)
            .name("example.com", &["127.0.0.1"])
            .route("127.0.0.1", &private)
    };
    let network = Arc::new(changing());
    let result = fetch(&network, "https://example.com/");
    assert_eq!(result, Err(Reason::AddressRefused));
    // The same change before the image costs only the image.
    let network = Arc::new(changing());
    let result = fetch(&network, "https://example.com/next");
    assert_eq!(result, Ok(page("Text")));
    assert_eq!(network.lookups.lock().unwrap().len(), 2);
    assert_eq!(private.connections(), 0);
}

#[test]
fn tries_the_next_checked_address() {
    let server = Server::start(|_, stream| html(stream, "<title>Second</title>"));
    let network = TestNetwork::default()
        .name("example.com", &["1.1.1.1", PUBLIC, "8.8.8.8", OTHER_PUBLIC])
        .route(PUBLIC, &server);
    let network = Arc::new(network);
    let url = "https://example.com/";
    assert_eq!(fetch(&network, url), Ok(page("Second")));
    let network =
        TestNetwork::default().name("example.com", &["1.1.1.1", PUBLIC, "8.8.8.8", OTHER_PUBLIC]);
    let network = Arc::new(network);
    assert_eq!(fetch(&network, url), Err(Reason::ConnectFailed));
    // Two of each family at most.
    assert_eq!(network.dialed().len(), 3);
    let missing = fetch(&network, "https://missing.example/");
    assert_eq!(missing, Err(Reason::DnsFailed));
}

#[test]
fn every_redirect_is_checked() {
    let private = Server::start(|_, stream| html(stream, "<title>Secret</title>"));
    for (location, reason) in [
        ("https://inside.example/", Reason::AddressRefused),
        ("https://mapped.example/", Reason::AddressRefused),
        ("https://127.0.0.1/", Reason::UrlRefused),
        ("//[::1]/", Reason::UrlRefused),
        ("https://localhost/", Reason::UrlRefused),
        ("http://example.com/", Reason::UrlRefused),
        ("http://example.com:443/", Reason::UrlRefused),
        ("https://example.com:8443/", Reason::UrlRefused),
        ("//example.com:80/", Reason::UrlRefused),
        ("https://user:password@example.com/", Reason::UrlRefused),
        ("file:///etc/passwd", Reason::UrlRefused),
        ("/a\tb", Reason::UrlRefused),
        ("https://missing.example/", Reason::DnsFailed),
    ] {
        let server = Server::start(move |_, stream| redirect(stream, location));
        let network = Arc::new(
            network(&server)
                .name("inside.example", &["127.0.0.1"])
                .name("mapped.example", &["::ffff:127.0.0.1"])
                .route("127.0.0.1", &private)
                .route("::ffff:127.0.0.1", &private),
        );
        let result = fetch(&network, "https://example.com/");
        assert_eq!(result, Err(reason), "{location}");
        assert_eq!(server.connections(), 1, "{location}");
    }
    assert_eq!(private.connections(), 0);
}

#[test]
fn follows_at_most_three_redirects() {
    let server = Server::start(|path, stream| match path {
        "/3" => redirect(stream, "2"),
        "/2" => redirect(stream, "https://other.example/1"),
        "/1" => redirect(stream, "/0?last"),
        "/0?last" => html(stream, "<title>End</title>"),
        _ => redirect(stream, "/3"),
    });
    let network = Arc::new(network(&server).name("other.example", &[PUBLIC]));
    let result = fetch(&network, "https://example.com/3");
    assert_eq!(result, Ok(page("End")));
    assert_eq!(server.connections(), 4);
    let result = fetch(&network, "https://example.com/4");
    assert_eq!(result, Err(Reason::TooManyRedirects));
    assert_eq!(server.connections(), 8);
    assert!(server.requests()[2].contains("Host: other.example\r\n"));
}

#[test]
fn an_invalid_certificate_is_refused() {
    let answer = |_: &str, stream: &mut Tls| html(stream, "<title>Never</title>");
    let year = rcgen::date_time_ymd;
    for config in [
        certificate(|params| {
            params.subject_alt_names = CertificateParams::new(["wrong.example".into()])
                .unwrap()
                .subject_alt_names;
        }),
        certificate(|params| params.not_after = year(2020, 1, 1)),
        certificate(|params| params.not_before = year(4000, 1, 1)),
    ] {
        let server = Server::with(config, answer);
        assert_eq!(ask(&server), Err(Reason::TlsFailed));
        assert_eq!(server.connections(), 1);
        assert!(server.requests().is_empty());
    }
}

#[test]
fn the_shipped_trust_roots_refuse_the_test_root() {
    let server = Server::start(|_, stream| html(stream, "<title>Never</title>"));
    let shipped = Fetcher {
        network: Arc::new(network(&server)),
        tls: Fetcher::system().tls,
    };
    let url = "https://example.com/";
    assert_eq!(shipped.preview(url), Err(Reason::TlsFailed));
    assert!(server.requests().is_empty());
}

#[test]
fn a_server_without_tls_is_refused() {
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let server = Server {
        address: listener.local_addr().unwrap(),
        connections: Arc::default(),
        requests: Arc::default(),
    };
    thread::spawn(move || {
        let (mut socket, _) = listener.accept().unwrap();
        let _ = socket.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>x");
        let _ = io::copy(&mut socket, &mut io::sink());
    });
    assert_eq!(ask(&server), Err(Reason::TlsFailed));
}

#[test]
fn slow_answers_end_after_five_seconds() {
    fn drip(stream: &mut Tls, bytes: &[u8]) -> io::Result<()> {
        for byte in bytes.iter().cycle() {
            stream.write_all(&[*byte])?;
            stream.flush()?;
            thread::sleep(Duration::from_millis(50));
        }
        Ok(())
    }
    // The system accepts the connection, and nobody ever answers it.
    let listener = TcpListener::bind("127.0.0.1:0").unwrap();
    let silent = Server {
        address: listener.local_addr().unwrap(),
        connections: Arc::default(),
        requests: Arc::default(),
    };
    let head = Server::start(|_, stream| drip(stream, b"X-Slow: 1\r\n"));
    let body = Server::start(|_, stream| {
        stream
            .write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>Slow</title>")?;
        drip(stream, b" ")
    });
    let chunks = Server::start(|_, stream| {
        stream.write_all(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n",
        )?;
        drip(stream, b"1\r\n \r\n")
    });
    let hops = Server::start(|_, stream| {
        thread::sleep(Duration::from_secs(2));
        redirect(stream, "/")
    });
    let image = Server::start(|path, stream| match path {
        "/" => html(
            stream,
            "<title>Text</title><meta property=og:image content=/i.png>",
        ),
        _ => {
            stream.write_all(b"HTTP/1.1 200 OK\r\n\r\n")?;
            drip(stream, PNG)
        }
    });
    thread::scope(|scope| {
        for (server, expected) in [
            (&silent, Err(Reason::Timeout)),
            (&head, Err(Reason::Timeout)),
            (&body, Err(Reason::Timeout)),
            (&chunks, Err(Reason::Timeout)),
            (&hops, Err(Reason::Timeout)),
            // The text arrived in time.
            (&image, Ok(page("Text"))),
        ] {
            scope.spawn(move || {
                let started = Instant::now();
                assert_eq!(ask(server), expected);
                let took = started.elapsed();
                assert!(took >= TOTAL_TIME - Duration::from_millis(100), "{took:?}");
                assert!(took < TOTAL_TIME + Duration::from_secs(1), "{took:?}");
            });
        }
        scope.spawn(|| {
            let started = Instant::now();
            let network = Arc::new(TestNetwork::default());
            let result = fetch(&network, "https://slow.example/");
            assert_eq!(result, Err(Reason::Timeout));
            assert!(started.elapsed() < TOTAL_TIME + Duration::from_secs(1));
        });
    });
}

#[test]
fn a_huge_page_is_cut_and_a_huge_image_refused() {
    let sent = Arc::new(AtomicUsize::new(0));
    for (head, chunked) in [
        ("Content-Length: 99999999999\r\n", false),
        ("", false),
        ("Transfer-Encoding: chunked\r\n", true),
    ] {
        let counter = sent.clone();
        let server = Server::start(move |path, stream| {
            let first = if path == "/" {
                "<title>Top</title><meta property=og:image content=/i.png>".as_bytes()
            } else {
                PNG
            };
            write!(
                stream,
                "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n{head}\r\n"
            )?;
            let mut block = first.to_vec();
            block.resize(16 * 1024, b' ');
            loop {
                if chunked {
                    write!(stream, "{:x};note=1\r\n", block.len())?;
                }
                stream.write_all(&block)?;
                if chunked {
                    stream.write_all(b"\r\n")?;
                }
                counter.fetch_add(block.len(), Ordering::SeqCst);
                block.fill(b' ');
            }
        });
        let started = Instant::now();
        assert_eq!(ask(&server), Ok(page("Top")), "{head}");
        assert!(started.elapsed() < TOTAL_TIME, "{head}");
        assert_eq!(server.connections(), 2);
    }
    // Three pages and three images, plus what the socket buffers took.
    let read = 3 * (MAX_PAGE + MAX_IMAGE);
    assert!(sent.load(Ordering::SeqCst) < read + 64 * 1024 * 1024);
}

#[test]
fn bodies_are_held_only_up_to_the_limit() {
    let endless = || BufReader::new(io::repeat(b'a'));
    for (want, length) in [
        (Want::Page, Length::Exact(u64::MAX)),
        (Want::Page, Length::UntilClose),
    ] {
        let body = read_body(&mut endless(), length, want).unwrap();
        assert_eq!(body.len(), MAX_PAGE);
        assert!(body.capacity() <= 4 * MAX_PAGE);
    }
    for length in [Length::Exact(u64::MAX), Length::UntilClose] {
        let result = read_body(&mut endless(), length, Want::Image);
        assert_eq!(result, Err(Reason::ResponseRefused));
    }
    // An image of exactly the limit is fine.
    let mut exact = BufReader::new(io::repeat(b'a').take(MAX_IMAGE as u64));
    let body = read_body(&mut exact, Length::UntilClose, Want::Image).unwrap();
    assert_eq!(body.len(), MAX_IMAGE);
    // A chunk that claims to be enormous is not reserved in advance.
    let mut chunk = BufReader::new(b"ffffffffffffffff\r\n".chain(io::repeat(b'a')));
    let body = read_body(&mut chunk, Length::Chunked, Want::Page).unwrap();
    assert_eq!(body.len(), MAX_PAGE);
    assert_eq!(read_head(&mut endless()), Err(Reason::ResponseRefused));
}

#[test]
fn compressed_answers_are_refused_unread() {
    // The start of a gzip stream. Nothing in this program could expand it.
    let bomb = b"\x1f\x8b\x08\x00\x00\x00\x00\x00\x02\xff\xed\xc1\x01\x0d\x00\x00\x00\xc2\xa0";
    for headers in [
        "Content-Encoding: gzip\r\n",
        "Content-Encoding: br\r\n",
        "Content-Encoding: identity, gzip\r\n",
        "Content-Encoding: identity\r\nContent-Encoding: gzip\r\n",
    ] {
        let server = Server::start(move |_, stream| {
            respond(
                stream,
                &format!("Content-Type: text/html\r\n{headers}"),
                bomb,
            )
        });
        assert_eq!(ask(&server), Err(Reason::ResponseRefused), "{headers}");
        assert!(server.requests()[0].contains("\r\nAccept-Encoding: identity\r\n"));
    }
    let server = raw(
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: gzip, chunked\r\n\r\n",
    );
    assert_eq!(ask(&server), Err(Reason::ResponseRefused));
    // Unannounced, it is just a page without a title.
    let server = Server::start(|_, stream| respond(stream, "Content-Type: text/html\r\n", bomb));
    assert_eq!(ask(&server), Err(Reason::NothingFound));
}

#[test]
fn malformed_answers_are_refused() {
    let ok = "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n";
    let many = "X-Header: 1\r\n".repeat(MAX_HEADERS + 1);
    let long = format!("X-Header: {}\r\n", "a".repeat(MAX_HEAD));
    for answer in [
        "nonsense\r\n\r\n".into(),
        ok.into(),
        format!("{ok}{many}\r\n<title>x</title>"),
        format!("{ok}{long}\r\n<title>x</title>"),
        format!("{ok}Content-Length: -1\r\n\r\n<title>x</title>"),
        format!("{ok}Content-Length: +16\r\n\r\n<title>x</title>"),
        format!("{ok}Content-Length: \r\n\r\n<title>x</title>"),
        format!("{ok}Content-Length: 16\r\nContent-Length: 16\r\n\r\n<title>x</title>"),
        format!("{ok}Content-Length: 99999999999999999999999\r\n\r\n<title>x</title>"),
        format!("{ok}Content-Length: 4\r\nTransfer-Encoding: chunked\r\n\r\n0\r\n\r\n"),
        format!("{ok}Transfer-Encoding: chunked\r\n\r\nxyz\r\n"),
        format!("{ok}Transfer-Encoding: chunked\r\n\r\n+1\r\na\r\n0\r\n\r\n"),
        format!("{ok}Transfer-Encoding: chunked\r\n\r\n\r\n"),
        format!("{ok}Transfer-Encoding: chunked\r\n\r\n1\r\nab\r\n0\r\n\r\n"),
        format!(
            "{ok}Transfer-Encoding: chunked\r\n\r\n1;{}\r\na",
            "x".repeat(MAX_CHUNK_LINE)
        ),
        format!("{ok}Content-Type: text/html\r\n\r\n<title>x</title>"),
        "HTTP/1.1 200 OK\r\n\r\n<title>x</title>".into(),
        "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n\r\n<title>x</title>".into(),
        "HTTP/1.1 302 Found\r\n\r\n".into(),
        "HTTP/1.1 302 Found\r\nLocation: /a\r\nLocation: /b\r\n\r\n".into(),
        "HTTP/1.1 100 Continue\r\n\r\n".repeat(MAX_INTERIM + 1),
    ] {
        let server = raw(answer.clone());
        let start = &answer[..answer.len().min(200)];
        assert_eq!(ask(&server), Err(Reason::ResponseRefused), "{start}");
    }
    for status in [
        "101 Switching",
        "204 No Content",
        "206 Partial",
        "304 Not",
        "404 Not",
        "500 No",
    ] {
        let server = raw(format!(
            "HTTP/1.1 {status}\r\nContent-Type: text/html\r\n\r\n<title>x</title>"
        ));
        assert_eq!(ask(&server), Err(Reason::HttpStatus), "{status}");
    }
}

#[test]
fn a_connection_cut_in_the_middle_is_refused() {
    // Announces more than it sends, then says goodbye.
    let server =
        raw("HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nContent-Length: 99\r\n\r\n<title>x");
    assert_eq!(ask(&server), Err(Reason::ResponseRefused));
    // Without a goodbye nobody can tell whether the page was complete.
    let server = Server::start(|_, stream| {
        stream.write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>x</title>")?;
        stream.sock.shutdown(std::net::Shutdown::Write)?;
        io::copy(&mut stream.sock, &mut io::sink())?;
        Err(ErrorKind::Other.into())
    });
    assert_eq!(ask(&server), Err(Reason::ConnectFailed));
}

#[test]
fn ordinary_variations_work() {
    for answer in [
        "HTTP/1.1 200 OK\r\ncontent-type: Text/HTML; charset=utf-8\r\n\r\n<title>x</title>",
        "HTTP/1.1 200 OK\r\nContent-Type: application/xhtml+xml\r\nContent-Encoding: identity\r\n\r\n<title>x</title>",
        "HTTP/1.1 103 Early Hints\r\nLink: </a>\r\n\r\nHTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>x</title>",
        "HTTP/1.1 200 OK\r\nContent-Type: text/html\r\nTransfer-Encoding: chunked\r\n\r\n7;a=b\r\n<title>\r\n9 \r\nx</title>\r\n0\r\nTrailer: 1\r\n\r\n",
    ] {
        assert_eq!(ask(&raw(answer)), Ok(page("x")), "{answer}");
    }
    let server =
        raw(*b"HTTP/1.1 200 OK\r\nContent-Type: text/html\r\n\r\n<title>\xff\xfeCaf\xe9</title><p");
    assert_eq!(ask(&server), Ok(page("Caf")));
}

#[test]
fn a_refused_image_leaves_the_text() {
    let private = Server::start(|_, stream| respond(stream, "", PNG));
    for image in [
        "http://example.com/i.png",
        "https://example.com:8443/i.png",
        "https://127.0.0.1/i.png",
        "https://inside.example/i.png",
        "data:image/png;base64,iVBORw0KGgo=",
        "/redirect",
        "/page",
        "/svg",
        "/gif",
        "/missing",
        "/gzip",
    ] {
        let server = Server::start(move |path, stream| match path {
            "/" => html(
                stream,
                &format!("<title>Text</title><meta property=og:image content='{image}'>"),
            ),
            "/redirect" => redirect(stream, "https://inside.example/i.png"),
            "/page" => html(stream, "<title>Not an image</title>"),
            "/svg" => respond(
                stream,
                "Content-Type: image/svg+xml\r\n",
                b"<svg onload='x'/>",
            ),
            "/gif" => respond(stream, "Content-Type: image/png\r\n", b"GIF89a"),
            "/gzip" => respond(stream, "Content-Encoding: gzip\r\n", PNG),
            _ => stream.write_all(b"HTTP/1.1 404 Not Found\r\n\r\n"),
        });
        let network = network(&server)
            .name("inside.example", &["127.0.0.1"])
            .route("127.0.0.1", &private);
        let result = fetch(&Arc::new(network), "https://example.com/");
        assert_eq!(result, Ok(page("Text")), "{image}");
    }
    assert_eq!(private.connections(), 0);
}

#[test]
fn image_type_comes_from_the_bytes() {
    assert_eq!(image_kind(PNG), Some("image/png"));
    assert_eq!(image_kind(b"\xff\xd8\xff\xe0"), Some("image/jpeg"));
    assert_eq!(image_kind(b"RIFF\0\0\0\0WEBPVP8 "), Some("image/webp"));
    for other in [
        &b""[..],
        b"\x89PNG",
        b"RIFF\0\0\0\0WAVE",
        b"RIFF",
        b"<svg/>",
    ] {
        assert_eq!(image_kind(other), None);
    }
}
