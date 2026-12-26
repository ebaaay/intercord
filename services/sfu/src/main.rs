use std::process::ExitCode;

fn main() -> ExitCode {
    // The default message could quote a value from a packet.
    std::panic::set_hook(Box::new(|panic| {
        if let Some(at) = panic.location() {
            eprintln!("sfu: internal error at {}:{}", at.file(), at.line());
        }
    }));
    match run() {
        Ok(()) => ExitCode::SUCCESS,
        Err(message) => {
            eprintln!("sfu: {message}");
            ExitCode::FAILURE
        }
    }
}

#[cfg(not(target_os = "linux"))]
fn run() -> Result<(), String> {
    Err("this service runs on Linux only".into())
}

#[cfg(target_os = "linux")]
fn run() -> Result<(), String> {
    use std::io::Read;
    use std::net::UdpSocket;
    use std::time::Duration;

    use intercord_sfu::config::{Config, MAX_FILE};
    use intercord_sfu::server::{Server, listen};

    // Tests run everything as one user. Nobody else has a reason to.
    let mut arguments = std::env::args_os().skip(1).peekable();
    let testing = arguments
        .next_if(|argument| argument == "--same-user-for-tests")
        .is_some();
    let (Some(path), None) = (arguments.next(), arguments.next()) else {
        return Err("usage: intercord-sfu CONFIG".into());
    };
    let mut json = Vec::new();
    std::fs::File::open(path)
        .and_then(|file| file.take(MAX_FILE).read_to_end(&mut json))
        .map_err(|error| format!("cannot read the configuration: {}", error.kind()))?;
    let config = Config::parse(&json).map_err(|why| format!("invalid configuration: {why}"))?;

    if !testing && config.gateway_uid == rustix::process::geteuid().as_raw() {
        return Err(
            "refusing to run as the gateway's user, because this service could then read \
             the gateway's secrets. Give it a user of its own"
                .into(),
        );
    }

    let media = UdpSocket::bind(config.media)
        .map_err(|error| format!("cannot bind the media address: {}", error.kind()))?;
    let listener = listen(&config.socket)
        .map_err(|error| format!("cannot open the control socket: {error}"))?;
    let mut server = Server::new(
        listener,
        media,
        config.relay,
        config.gateway_uid,
        config.communities,
        config.limits,
    )
    .map_err(|error| format!("cannot start: {}", error.kind()))?;
    eprintln!("sfu: ready");
    loop {
        server
            .turn(Duration::from_secs(1))
            .map_err(|error| format!("stopped: {}", error.kind()))?;
    }
}
