//! Private, single-owner JSON port. The trusted gateway verifies issuer,
//! signature, audience, purpose, consent, and subject before invoking this
//! process. Only digests, pairwise host-local IDs and, for canonical-identity
//! commands, the verified Discord user ID cross this boundary. Missing IDs
//! preserve the legacy unbound admission and authorization semantics.
mod access;
mod attachment;
mod attachment_commands;
mod attachment_objects;
mod catalog;
mod chat;
mod chat_commands;
mod config;
mod departure;
mod dispatch;
mod forum;
mod forum_commands;
mod host;
mod moderation;
mod moderation_commands;
mod ownership;
mod roles_ops;
pub mod schema;
mod session;
mod voice;
mod wire;

pub use access::Access;
pub use dispatch::{commands, Command};
use dispatch::{Feature, Runner, Worker};

use super::{changed, rows, Store, StoreError};
use intercord_storage::admission::{valid_member, Member, Membership, Scope};
use intercord_storage::roles::{Channel, Config};
use mongodb::{
    bson::{DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::Serialize;
use serde_json::Value;
use std::{env, io};

const MAX_GENERATION: i64 = (1_i64 << 53) - 1;
const MAX_MEMBERS: u64 = 256;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    NotFound,
    Unauthorized,
    Conflict,
    RateLimited,
    Invalid,
    Unavailable,
    Unknown,
}

type Reply = Result<Value, Failure>;

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Denied => Self::Denied,
            StoreError::Conflict => Self::Conflict,
            StoreError::Invalid => Self::Invalid,
            StoreError::CommitUnknown => Self::Unknown,
            StoreError::Corrupt | StoreError::Unavailable => Self::Unavailable,
        }
    }
}

fn digest(raw: &str) -> Option<[u8; 32]> {
    if raw.len() != 64 || raw.bytes().any(|b| b.is_ascii_uppercase()) {
        return None;
    }
    let mut bytes = [0; 32];
    hex::decode_to_slice(raw, &mut bytes).ok()?;
    Some(bytes)
}

fn valid_id(s: &str) -> bool {
    (1..=128).contains(&s.len())
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-'))
}

fn pairwise(id: &str) -> bool {
    id.len() == 45 && id.starts_with("m_") && valid_id(id)
}

fn now() -> i64 {
    DateTime::now().timestamp_millis()
}

fn denied() -> Error {
    Error::custom(StoreError::Denied)
}

fn corrupt() -> Error {
    Error::custom(StoreError::Corrupt)
}

/// One entry for each feature. A new feature adds its module above and its line
/// here; the compiler reports the module as unused without this line.
const FEATURES: &[Feature] = &[
    attachment_commands::FEATURE,
    catalog::FEATURE,
    chat_commands::FEATURE,
    departure::FEATURE,
    forum_commands::FEATURE,
    host::FEATURE,
    moderation_commands::FEATURE,
    ownership::FEATURE,
    roles_ops::FEATURE,
    session::FEATURE,
    voice::FEATURE,
];

/// Entry point for the gateway's local subprocess, never a network listener.
/// Returning false is fatal. Startup and --check never create missing data.
pub fn run_port(check: bool, input: impl io::Read, output: impl io::Write) -> bool {
    let (Ok(origin), Ok(community)) = (
        env::var("INTERCORD_ORIGIN"),
        env::var("INTERCORD_COMMUNITY_ID"),
    ) else {
        return false;
    };
    // Command threads need the scope for as long as the process lives.
    let scope = Scope {
        origin: origin.leak(),
        community_id: community.leak(),
    };
    if !valid_member(Member { scope, id: "check" }) {
        return false;
    }
    let Some(attachment_limits) = config::AttachmentLimits::load() else {
        return false;
    };
    let attachment_objects = match env::var_os("INTERCORD_ATTACHMENT_OBJECT_DIR") {
        Some(root) => match attachment_objects::AttachmentObjects::open(root.into(), scope) {
            Ok(store) => Some(store),
            Err(_) => return false,
        },
        None => None,
    };
    let Some(client) = config::connect() else {
        return false;
    };
    let worker = Worker::new(
        Store::new(&client, "intercord", scope),
        attachment_limits,
        attachment_objects,
    );
    if !worker.ready() {
        return false;
    }
    let runner = Runner::new(worker);
    check
        || wire::serve(input, output, |within, op, body| {
            runner.run(within, op, body)
        })
        .is_ok()
}
