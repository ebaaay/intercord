//! Fetches the preview of one link, then exits. See README.md for the protocol and the limits.
// Only the allocator that measures memory in tests needs unsafe code.
#![cfg_attr(not(test), forbid(unsafe_code))]

mod address;
mod fetch;
#[cfg(test)]
mod memory;
mod page;

use fetch::{Fetcher, Preview, Reason};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    process, thread,
    time::Duration,
};

const VERSION: u8 = 1;
const MAX_REQUEST: usize = 4096;
/// Covers a caller that stops sending or reading. The fetch has its own shorter limit.
const PROCESS_TIME: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u8,
    url: String,
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome<'a> {
    Ok { untrusted: Fields<'a> },
    Refused { reason: Reason },
}

#[derive(Serialize)]
struct Response<'a> {
    version: u8,
    #[serde(flatten)]
    outcome: Outcome<'a>,
}

/// Has no URL on purpose. A client that loaded one would show its IP address to that site.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Fields<'a> {
    title: Option<&'a str>,
    description: Option<&'a str>,
    site_name: Option<&'a str>,
    image: Option<ImageInfo>,
}

#[derive(Serialize)]
struct ImageInfo {
    r#type: &'static str,
    length: usize,
}

fn main() -> process::ExitCode {
    // A panic message could quote a link or a page. Keep only the place.
    std::panic::set_hook(Box::new(|info| {
        if let Some(place) = info.location() {
            eprintln!("intercord-unfurl stopped at {place}");
        }
    }));
    if std::env::args_os().len() != 1 {
        eprintln!("intercord-unfurl takes no arguments");
        return process::ExitCode::from(2);
    }
    thread::spawn(|| {
        thread::sleep(PROCESS_TIME);
        process::exit(3);
    });
    let fetch = |url: &str| Fetcher::system().preview(url);
    match serve(&mut io::stdin().lock(), &mut io::stdout().lock(), fetch) {
        Ok(()) => process::ExitCode::SUCCESS,
        Err(_) => process::ExitCode::FAILURE,
    }
}

/// One request in, one response out. Each frame starts with its length in four bytes, big endian.
fn serve(
    input: &mut impl Read,
    output: &mut impl Write,
    fetch: impl FnOnce(&str) -> Result<Preview, Reason>,
) -> io::Result<()> {
    let mut length = [0; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    let result = if length > MAX_REQUEST {
        Err(Reason::InvalidRequest)
    } else {
        let mut request = vec![0; length];
        input.read_exact(&mut request)?;
        match serde_json::from_slice::<Request>(&request) {
            Ok(request) if request.version == VERSION => fetch(&request.url),
            _ => Err(Reason::InvalidRequest),
        }
    };
    let outcome = match &result {
        Ok(preview) => Outcome::Ok {
            untrusted: Fields {
                title: preview.title.as_deref(),
                description: preview.description.as_deref(),
                site_name: preview.site_name.as_deref(),
                image: preview.image.as_ref().map(|image| ImageInfo {
                    r#type: image.kind,
                    length: image.bytes.len(),
                }),
            },
        },
        Err(reason) => Outcome::Refused { reason: *reason },
    };
    let version = VERSION;
    write_frame(output, &serde_json::to_vec(&Response { version, outcome })?)?;
    if let Ok(Preview {
        image: Some(image), ..
    }) = &result
    {
        write_frame(output, &image.bytes)?;
    }
    output.flush()
}

fn write_frame(output: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    let length = u32::try_from(frame.len()).map_err(io::Error::other)?;
    output.write_all(&length.to_be_bytes())?;
    output.write_all(frame)
}

#[cfg(test)]
mod tests {
    use super::*;
    use fetch::Image;

    fn exchange(request: &[u8], result: Result<Preview, Reason>) -> (Vec<Vec<u8>>, Option<String>) {
        let mut input = (request.len() as u32).to_be_bytes().to_vec();
        input.extend(request);
        let (mut output, mut asked) = (Vec::new(), None);
        let fetch = |url: &str| {
            asked = Some(url.to_owned());
            result
        };
        serve(&mut &input[..], &mut output, fetch).unwrap();
        let (mut frames, mut rest) = (Vec::new(), &output[..]);
        while let Some((length, tail)) = rest.split_first_chunk::<4>() {
            let (frame, tail) = tail.split_at(u32::from_be_bytes(*length) as usize);
            frames.push(frame.to_vec());
            rest = tail;
        }
        assert!(rest.is_empty());
        (frames, asked)
    }

    #[test]
    fn answers_with_text_and_a_separate_image_frame() {
        let preview = Preview {
            title: Some("Title \"quoted\"".into()),
            description: None,
            site_name: Some("Site".into()),
            image: Some(Image {
                kind: "image/png",
                bytes: vec![0, 1, 2],
            }),
        };
        let request = br#"{"version":1,"url":"https://example.com/"}"#;
        let (frames, asked) = exchange(request, Ok(preview));
        assert_eq!(asked.as_deref(), Some("https://example.com/"));
        assert_eq!(frames.len(), 2);
        assert_eq!(
            std::str::from_utf8(&frames[0]).unwrap(),
            r#"{"version":1,"status":"ok","untrusted":{"title":"Title \"quoted\"","description":null,"siteName":"Site","image":{"type":"image/png","length":3}}}"#
        );
        assert_eq!(frames[1], [0, 1, 2]);
    }

    #[test]
    fn invalid_requests_never_fetch() {
        for request in [
            &b""[..],
            b"https://example.com/",
            br#"{"url":"https://example.com/"}"#,
            br#"{"version":2,"url":"https://example.com/"}"#,
            br#"{"version":1,"url":"https://example.com/","roots":"x"}"#,
            br#"{"version":1,"url":"https://a.example/","url":"https://b.example/"}"#,
            br#"{"version":1,"url":["https://example.com/"]}"#,
            br#"{"version":1,"url":"https://example.com/"} {}"#,
            b"{\"version\":1,\"url\":\"\xff\"}",
            &[b' '; MAX_REQUEST + 1],
        ] {
            let (frames, asked) = exchange(request, Err(Reason::Timeout));
            assert_eq!(asked, None);
            assert_eq!(
                frames,
                [br#"{"version":1,"status":"refused","reason":"invalid_request"}"#]
            );
        }
    }

    #[test]
    fn a_cut_request_gets_no_answer() {
        for input in [&b"\0\0"[..], b"\0\0\0\x09{\"versi"] {
            let mut output = Vec::new();
            let fetch = |_: &str| -> Result<Preview, Reason> { panic!("must not fetch") };
            assert!(serve(&mut &input[..], &mut output, fetch).is_err());
            assert!(output.is_empty());
        }
    }
}
