//! A small audio SFU for one Intercord host.
//!
//! `docs/sfu-protocol.md` describes the control protocol and the guarantees.
//! This part decodes and checks everything that comes in: the operator's
//! configuration, the gateway's messages, room grants and SDP offers.

#![forbid(unsafe_code)]

pub mod config;
pub mod contract;
pub mod grant;
pub mod offer;
pub mod wire;
