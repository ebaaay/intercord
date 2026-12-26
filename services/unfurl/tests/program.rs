//! Runs the built program itself. It has no switch that could loosen a check.
use std::{
    io::{Read, Write},
    net::TcpListener,
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

fn program() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_intercord-unfurl"));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn ask(command: &mut Command, url: &str) -> Output {
    let request = format!(r#"{{"version":1,"url":"{url}"}}"#);
    let mut child = command.spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    input
        .write_all(&(request.len() as u32).to_be_bytes())
        .unwrap();
    input.write_all(request.as_bytes()).unwrap();
    // The pipe stays open: the program must not wait for its end.
    let output = child.wait_with_output().unwrap();
    drop(input);
    output
}

fn refused(output: &Output, reason: &str) {
    let expected = format!(r#"{{"version":1,"status":"refused","reason":"{reason}"}}"#);
    assert!(output.status.success());
    assert_eq!(output.stdout[..4], (expected.len() as u32).to_be_bytes());
    assert_eq!(String::from_utf8_lossy(&output.stdout[4..]), expected);
    assert!(output.stderr.is_empty());
}

#[test]
fn refuses_local_urls_whatever_the_environment_says() {
    let proxy = TcpListener::bind("127.0.0.1:0").unwrap();
    proxy.set_nonblocking(true).unwrap();
    let address = format!("http://{}", proxy.local_addr().unwrap());
    let mut command = program();
    for name in ["HTTPS_PROXY", "https_proxy", "ALL_PROXY", "all_proxy"] {
        command.env(name, &address);
    }
    command
        .env("SSL_CERT_FILE", "test.pem")
        .env("SSL_CERT_DIR", ".")
        .env("NO_PROXY", "");
    refused(&ask(&mut command, "https://localhost/"), "url_refused");
    refused(&ask(&mut command, "https://127.0.0.1/"), "url_refused");
    refused(&ask(&mut command, "http://example.com/"), "url_refused");
    // Reserved by RFC 6761, so no server can answer for it.
    let reserved = ask(&mut command, "https://intercord.invalid/");
    refused(&reserved, "dns_failed");
    assert!(proxy.accept().is_err());
}

#[test]
fn takes_no_arguments() {
    for argument in ["--help", "--resolver=127.0.0.1", "--roots=test.pem"] {
        let output = program().arg(argument).output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn a_silent_caller_is_dropped() {
    let started = Instant::now();
    let mut child = program().spawn().unwrap();
    let input = child.stdin.take().unwrap();
    let mut output = Vec::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_end(&mut output)
        .unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(3));
    assert!(output.is_empty());
    assert!(started.elapsed() < Duration::from_secs(15));
    drop(input);
}
