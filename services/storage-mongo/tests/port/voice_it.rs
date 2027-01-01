//! The database of `tools/voice-it`, whose calls use the real gateway and worker.
use crate::fixture::Fixture;
use std::{
    env,
    io::{self, Read, Write},
};

/// Names its directory and keeps the server until its input ends.
#[test]
#[ignore = "started by tools/voice-it"]
fn database() {
    if env::var("INTERCORD_TEST_RUNNER").as_deref() != Ok("voice-it") {
        return;
    }
    let host = Fixture::create();
    writeln!(io::stderr(), "ready {}", host.dir.display()).unwrap();
    io::stdin().read_to_end(&mut Vec::new()).unwrap();
}
