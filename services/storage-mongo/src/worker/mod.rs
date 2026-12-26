//! Private, single-owner JSON port. The trusted gateway verifies issuer,
//! signature, audience, purpose, consent, and subject before invoking this
//! process. Only digests, pairwise host-local IDs and, for canonical-identity
//! commands, the verified Discord user ID cross this boundary. Missing IDs
//! preserve the legacy unbound admission and authorization semantics.
mod attachment;
mod attachment_commands;
mod attachment_objects;
mod catalog;
mod chat;
mod chat_commands;
mod config;
mod departure;
mod forum;
mod forum_commands;
mod init;
mod moderation;
mod moderation_commands;
mod owner_invite;
mod ownership;
mod roles_ops;
pub mod schema;
mod session;
mod voice;
mod wire;

pub use init::run_init;
pub use owner_invite::run_owner_invite;

use super::{changed, rows, Store, StoreError};
use intercord_storage::admission::{valid_member, Member, Membership, Scope};
use intercord_storage::roles::{Channel, Config};
use mongodb::{
    bson::{DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use ownership::TransferReceipt;
use serde::Serialize;
use serde_json::{json, Value};
use session::Grant;
use std::{collections::HashMap, env, io};
use wire::{Command, Digest};

const MAX_GENERATION: i64 = (1_i64 << 53) - 1;
const MAX_MEMBERS: u64 = 256;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    NotFound,
    Unauthorized,
    Conflict,
    /// Has more to say than its name. See `Failure::reply`.
    #[serde(skip)]
    RateLimited(chat::RateLimit),
    Invalid,
    Unavailable,
    Unknown,
}

type Reply = Result<Value, Failure>;

impl Failure {
    fn reply(self) -> Value {
        match self {
            Self::RateLimited(limit) => json!({
                "ok": false, "error": "rate_limited",
                "retryAfterMs": limit.wait_ms, "slowmode": limit.slowmode
            }),
            error => json!({"ok": false, "error": error}),
        }
    }
}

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

struct Worker<'a> {
    store: Store<'a>,
    attachment_limits: config::AttachmentLimits,
    attachment_objects: Option<attachment_objects::AttachmentObjects>,
    // Never persist sessions. A worker restart requires a fresh assertion.
    grants: HashMap<[u8; 32], Grant>,
    completed_transfers: HashMap<[u8; 32], TransferReceipt>,
}

/// Entry point for the gateway's local subprocess, never a network listener.
/// Returning false is fatal. Startup and --check never create missing data.
pub fn run_port(check: bool, input: impl io::Read, output: impl io::Write) -> bool {
    configured(|mut worker| {
        worker.store.ready().is_ok()
            && (check || wire::serve(input, output, |cmd| worker.dispatch(cmd)).is_ok())
    })
    .unwrap_or(false)
}

/// Run with the operator's configuration, or say what is wrong with it. Nothing
/// is sent to the database before every setting is valid.
fn configured<T>(run: impl FnOnce(Worker<'_>) -> T) -> Result<T, config::Problem> {
    use config::Problem::Setting;
    let origin = env::var("INTERCORD_ORIGIN").map_err(|_| Setting("INTERCORD_ORIGIN"))?;
    let community =
        env::var("INTERCORD_COMMUNITY_ID").map_err(|_| Setting("INTERCORD_COMMUNITY_ID"))?;
    let scope = Scope {
        origin: &origin,
        community_id: &community,
    };
    if !valid_member(Member { scope, id: "check" }) {
        return Err(Setting("INTERCORD_ORIGIN or INTERCORD_COMMUNITY_ID"));
    }
    let attachment_limits = config::AttachmentLimits::load().ok_or(Setting(
        "INTERCORD_ATTACHMENT_MAX_BYTES or INTERCORD_ATTACHMENT_MAX_FILES",
    ))?;
    let attachment_objects = env::var_os("INTERCORD_ATTACHMENT_OBJECT_DIR")
        .map(|root| attachment_objects::AttachmentObjects::open(root.into(), scope))
        .transpose()
        .map_err(|_| Setting("INTERCORD_ATTACHMENT_OBJECT_DIR"))?;
    let client = config::connect()?;
    Ok(run(Worker {
        store: Store::new(&client, "intercord", scope),
        attachment_limits,
        attachment_objects,
        grants: HashMap::new(),
        completed_transfers: HashMap::new(),
    }))
}

impl Worker<'_> {
    fn dispatch(&mut self, cmd: Command) -> Reply {
        match cmd {
            Command::Ping {} => self.ping(),
            Command::Settings {} => self.settings(),
            Command::Roles(cmd) => self.roles(cmd),
            Command::Channels(cmd) => self.channels(cmd),
            Command::ReplaceChannels(cmd) => self.replace_channels(cmd),
            Command::ReplaceRoles(cmd) => self.replace_roles(cmd),
            Command::Resume(cmd) => self.resume(cmd),
            Command::Join(cmd) => self.join(cmd),
            Command::Auth(cmd) => self.auth(cmd),
            Command::VoiceAdmit(cmd) => self.voice_admit(cmd),
            Command::Ownership(cmd) => self.ownership(cmd),
            Command::ConsentOwnership(cmd) => self.consent_ownership(cmd),
            Command::Revoke(cmd) => self.revoke(cmd),
            Command::Leave(cmd) => self.leave(cmd),
            Command::TransferOwnership(cmd) => self.transfer_ownership(cmd),
            Command::ApplyTimeout(cmd) => self.apply_timeout(cmd),
            Command::Kick(cmd) => self.kick(cmd),
            Command::Timeouts(cmd) => self.timeouts(cmd),
            Command::Post(cmd) => self.post(cmd),
            Command::History(cmd) => self.history(cmd),
            Command::HistoryPage(cmd) => self.history_page(cmd),
            Command::AttachmentUpload(cmd) => self.attachment_upload(cmd),
            Command::AttachmentGet(cmd) => self.attachment_get(cmd),
            Command::ForumPost(cmd) => self.forum_post(cmd),
            Command::ForumList(cmd) => self.forum_list(cmd),
            Command::ForumThread(cmd) => self.forum_thread(cmd),
            Command::ForumThreadPage(cmd) => self.forum_thread_page(cmd),
            Command::ForumReply(cmd) => self.forum_reply(cmd),
            Command::ForumUpdate(cmd) => self.forum_update(cmd),
        }
    }

    fn ping(&self) -> Reply {
        let direct = self.store.ready().map_err(|_| Failure::Unavailable)?;
        Ok(json!({"ok":true, "origin":self.store.scope.origin,
                    "communityId":self.store.scope.community_id, "direct":direct,
                    "historyPagination":1, "messageAttachments":1,
                    "forumPagination":1,
                    "attachmentLimits":{"version":1,
                        "maxFileBytes": self.attachment_limits.max_file_bytes,
                        "maxFilesPerMessage": self.attachment_limits.max_files_per_message}}))
    }

    fn settings(&self) -> Reply {
        let settings = self.store.settings()?;
        let mut branding = serde_json::Map::from_iter([("version".to_owned(), json!(1))]);
        if let Some(description) = settings.description {
            branding.insert("description".to_owned(), json!(description));
        }
        if let Some(icon) = settings.icon {
            branding.insert("icon".to_owned(), json!(icon));
        }
        Ok(json!({
            "ok": true,
            "name": settings.name,
            "branding": branding
        }))
    }
}
