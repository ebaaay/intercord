//! Makes one thumbnail, then exits. See README.md for the protocol and the limits.
#![forbid(unsafe_code)]

use intercord_media::{make, Info, Options, Reason, Thumbnail, MAX_INPUT, MAX_THUMBNAIL};
use serde::{Deserialize, Serialize};
use std::{
    io::{self, Read, Write},
    panic, process, thread,
    time::Duration,
};

const VERSION: u8 = 1;
const MAX_HEADER: usize = 256;
/// Covers a slow caller and a slow decoder.
const PROCESS_TIME: Duration = Duration::from_secs(10);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Request {
    version: u8,
    #[serde(default = "largest")]
    side: u32,
    #[serde(default)]
    still: bool,
}

fn largest() -> u32 {
    MAX_THUMBNAIL
}

#[derive(Serialize)]
#[serde(tag = "status", rename_all = "snake_case")]
enum Outcome {
    /// Sent before anything is read. Without it, nobody has seen the request.
    Ready,
    Ok {
        original: Size,
        thumbnail: Size,
        length: usize,
    },
    Refused {
        reason: Reason,
    },
}

#[derive(Serialize)]
struct Size {
    r#type: &'static str,
    width: u32,
    height: u32,
}

#[derive(Serialize)]
struct Response {
    version: u8,
    #[serde(flatten)]
    outcome: Outcome,
}

fn main() -> process::ExitCode {
    // A panic message could quote the image. Keep only the place.
    panic::set_hook(Box::new(|info| {
        if let Some(place) = info.location() {
            eprintln!("intercord-media stopped at {place}");
        }
    }));
    if std::env::args_os().len() != 1 {
        eprintln!("intercord-media takes no arguments");
        return process::ExitCode::from(2);
    }
    thread::spawn(|| {
        thread::sleep(PROCESS_TIME);
        process::exit(3);
    });
    match serve(&mut io::stdin().lock(), &mut io::stdout().lock(), make) {
        Ok(()) => process::ExitCode::SUCCESS,
        Err(_) => process::ExitCode::FAILURE,
    }
}

/// One request in, one answer out. Each frame starts with its length in four bytes, big endian.
fn serve(
    input: &mut impl Read,
    output: &mut impl Write,
    make: fn(&[u8], Options) -> Result<Thumbnail, Reason>,
) -> io::Result<()> {
    answer(output, Outcome::Ready)?;
    output.flush()?;
    let result = match read_request(input)? {
        // A decoder that panics has met a broken image.
        Some((options, image)) => {
            panic::catch_unwind(|| make(&image, options)).unwrap_or(Err(Reason::CannotDecode))
        }
        None => Err(Reason::InvalidRequest),
    };
    let size = |info: &Info| Size {
        r#type: info.kind,
        width: info.width,
        height: info.height,
    };
    let outcome = match &result {
        Ok(result) => Outcome::Ok {
            original: size(&result.original),
            thumbnail: size(&result.info),
            length: result.bytes.len(),
        },
        Err(reason) => Outcome::Refused { reason: *reason },
    };
    answer(output, outcome)?;
    if let Ok(Thumbnail { bytes, .. }) = &result {
        write_frame(output, bytes)?;
    }
    output.flush()
}

/// `None` is a request that breaks the protocol. It is refused before its image is read.
fn read_request(input: &mut impl Read) -> io::Result<Option<(Options, Vec<u8>)>> {
    let Some(header) = read_frame(input, MAX_HEADER)? else {
        return Ok(None);
    };
    match serde_json::from_slice::<Request>(&header) {
        Ok(Request {
            version: VERSION,
            side: side @ 1..=MAX_THUMBNAIL,
            still,
        }) => {
            let image = read_frame(input, MAX_INPUT)?;
            Ok(image.map(|image| (Options { side, still }, image)))
        }
        _ => Ok(None),
    }
}

fn read_frame(input: &mut impl Read, limit: usize) -> io::Result<Option<Vec<u8>>> {
    let mut length = [0; 4];
    input.read_exact(&mut length)?;
    let length = u32::from_be_bytes(length) as usize;
    if length == 0 || length > limit {
        return Ok(None);
    }
    let mut frame = vec![0; length];
    input.read_exact(&mut frame)?;
    Ok(Some(frame))
}

fn answer(output: &mut impl Write, outcome: Outcome) -> io::Result<()> {
    let version = VERSION;
    write_frame(output, &serde_json::to_vec(&Response { version, outcome })?)
}

fn write_frame(output: &mut impl Write, frame: &[u8]) -> io::Result<()> {
    let length = u32::try_from(frame.len()).map_err(io::Error::other)?;
    output.write_all(&length.to_be_bytes())?;
    output.write_all(frame)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_panic_in_the_decoder_is_an_answer() {
        let mut request = Vec::new();
        write_frame(&mut request, br#"{"version":1}"#).unwrap();
        write_frame(&mut request, b"image").unwrap();
        let mut output = Vec::new();
        serve(&mut &request[..], &mut output, |_, _| panic!("decoder")).unwrap();
        let output = String::from_utf8_lossy(&output);
        assert!(output.contains(r#""status":"ready""#));
        assert!(output.ends_with(r#""reason":"cannot_decode"}"#));
    }
}
