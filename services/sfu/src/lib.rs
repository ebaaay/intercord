//! A small SFU for the calls of one Intercord host.
//!
//! It verifies room grants with public keys only, takes orders from one local
//! gateway and exchanges media with one TURN relay. `docs/sfu-protocol.md`
//! describes the control protocol and the guarantees.

#![forbid(unsafe_code)]

pub mod config;
pub mod contract;
pub mod grant;
pub mod wire;

mod control;
mod dtls;
mod ended;
mod engine;
mod meter;
pub mod offer;
mod peer;
pub mod server;
mod slots;
mod video;

// The unit tests use the clients of the integration tests, which know this
// crate by its name.
#[cfg(test)]
extern crate self as intercord_sfu;
#[cfg(test)]
#[path = "../tests/support/mod.rs"]
mod support;
