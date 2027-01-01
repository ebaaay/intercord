//! Runs the built program itself.
#[allow(dead_code)]
mod samples;

use samples::*;
use std::{
    io::{Read, Write},
    process::{Command, Output, Stdio},
    time::{Duration, Instant},
};

const READY: &[u8] = br#"{"version":1,"status":"ready"}"#;
const VERSION_1: &[u8] = br#"{"version":1}"#;

fn program() -> Command {
    let mut command = Command::new(env!("CARGO_BIN_EXE_intercord-media"));
    command
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    command
}

fn frame(bytes: &[u8]) -> Vec<u8> {
    let mut out = (bytes.len() as u32).to_be_bytes().to_vec();
    out.extend(bytes);
    out
}

/// Sends the bytes and keeps the pipe open: the program must not wait for its end.
fn send(bytes: &[u8]) -> Output {
    let mut child = program().spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    // The program may stop reading early.
    let _ = input.write_all(bytes);
    let output = child.wait_with_output().unwrap();
    drop(input);
    output
}

fn frames(output: &Output) -> Vec<&[u8]> {
    assert!(output.status.success());
    assert!(output.stderr.is_empty());
    let (mut frames, mut rest) = (Vec::new(), &output.stdout[..]);
    while let Some((length, tail)) = rest.split_first_chunk::<4>() {
        let (frame, tail) = tail.split_at(u32::from_be_bytes(*length) as usize);
        frames.push(frame);
        rest = tail;
    }
    assert!(rest.is_empty());
    frames
}

#[track_caller]
fn refused(bytes: &[u8], reason: &str) {
    let expected = format!(r#"{{"version":1,"status":"refused","reason":"{reason}"}}"#);
    assert_eq!(frames(&send(bytes)), [READY, expected.as_bytes()]);
}

#[test]
fn answers_with_a_description_and_the_thumbnail() {
    let mut request = frame(VERSION_1);
    request.extend(frame(&with_metadata(Format::WebP, 6)));
    let output = send(&request);
    let frames = frames(&output);
    assert_eq!(frames.len(), 3);
    assert_eq!(frames[0], READY);
    let length = frames[2].len();
    assert_eq!(
        std::str::from_utf8(frames[1]).unwrap(),
        format!(
            "{}{}{length}}}",
            r#"{"version":1,"status":"ok","original":{"type":"image/webp","width":600,"height":800},"#,
            r#""thumbnail":{"type":"image/jpeg","width":384,"height":512},"length":"#
        )
    );
    let image = image::load_from_memory(frames[2]).unwrap();
    assert_eq!((image.width(), image.height()), (384, 512));
}

#[test]
fn answers_with_a_still_picture_of_the_asked_size() {
    let ask = |image: &[u8]| {
        [
            frame(br#"{"version":1,"side":128,"still":true}"#),
            frame(image),
        ]
        .concat()
    };
    let output = send(&ask(&photo(Format::Jpeg, 800, 600)));
    let image = image::load_from_memory(frames(&output)[2]).unwrap();
    assert_eq!((image.width(), image.height()), (128, 96));
    refused(
        &ask(&animated(Format::Png, 40, 40, [[0; 3], [255; 3]])),
        "animated",
    );
}

#[test]
fn refuses_what_breaks_the_protocol() {
    let image = frame(&photo(Format::Png, 8, 8));
    let long = [&b"{\"version\":1"[..], &[b' '; 256], b"}"].concat();
    for header in [
        &b""[..],
        b"1",
        b"{}",
        br#"{"version":2}"#,
        br#"{"version":"1"}"#,
        br#"{"version":1,"type":"image/png"}"#,
        br#"{"version":1,"version":1}"#,
        br#"{"version":1} {}"#,
        br#"{"version":1,"side":0}"#,
        br#"{"version":1,"side":513}"#,
        br#"{"version":1,"side":null}"#,
        br#"{"version":1,"still":1}"#,
        b"\x89PNG\r\n\x1a\n",
        &long,
    ] {
        refused(&[&frame(header)[..], &image].concat(), "invalid_request");
    }
    // Refused by the announced length, before any of the image arrives.
    for length in [0, 8 * 1024 * 1024 + 1, u32::MAX] {
        let request = [&frame(VERSION_1)[..], &length.to_be_bytes()].concat();
        refused(&request, "invalid_request");
    }
}

#[test]
fn refuses_images_with_a_reason() {
    let ask = |image: &[u8]| [frame(VERSION_1), frame(image)].concat();
    refused(&ask(b"GIF89a"), "unsupported_type");
    refused(&ask(b"\x89PNG\r\n\x1a\n"), "cannot_decode");
    let mut bomb = png_header(30_000, 30_000, 8, 6);
    bomb.extend(png_chunk(b"IDAT", b""));
    refused(&ask(&bomb), "too_many_pixels");
}

#[test]
fn a_cut_request_gets_no_result() {
    let whole = [frame(VERSION_1), frame(&photo(Format::Png, 8, 8))].concat();
    for length in [0, 3, 10, 19, whole.len() - 1] {
        let mut child = program().spawn().unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(&whole[..length])
            .unwrap();
        let output = child.wait_with_output().unwrap();
        assert_eq!(output.status.code(), Some(1));
        assert_eq!(output.stdout, frame(READY));
    }
}

#[test]
fn takes_no_arguments() {
    for argument in ["--help", "photo.jpg"] {
        let output = program().arg(argument).output().unwrap();
        assert_eq!(output.status.code(), Some(2));
        assert!(output.stdout.is_empty());
    }
}

#[test]
fn a_silent_caller_is_dropped() {
    let started = Instant::now();
    let mut child = program().spawn().unwrap();
    let mut input = child.stdin.take().unwrap();
    input.write_all(&frame(VERSION_1)).unwrap();
    let mut output = Vec::new();
    child
        .stdout
        .take()
        .unwrap()
        .read_to_end(&mut output)
        .unwrap();
    assert_eq!(child.wait().unwrap().code(), Some(3));
    assert_eq!(output, frame(READY));
    assert!(started.elapsed() < Duration::from_secs(15));
    drop(input);
}
