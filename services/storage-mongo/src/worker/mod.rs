//! Private, single-owner JSON port. The trusted gateway verifies issuer,
//! signature, audience, purpose, consent, and subject before invoking this
//! process. Only digests, pairwise host-local IDs and, for canonical-identity
//! commands, the verified Discord user ID cross this boundary. Missing IDs
//! preserve the legacy unbound admission and authorization semantics.
mod access;
mod attachment;
mod attachment_commands;
mod attachment_dimensions;
mod attachment_objects;
mod audit_changes;
mod audit_log;
pub(crate) mod automod;
mod backup;
mod bans;
mod bots;
mod catalog;
mod change_request;
mod channel_commands;
mod channel_permissions;
mod channel_readers;
mod chat;
mod chat_commands;
mod community_icon;
mod community_settings;
mod config;
mod custom_emoji;
mod departure;
mod directory;
mod discord_guild;
mod discord_history;
mod discord_post;
mod dispatch;
mod forum;
mod forum_commands;
mod forum_numbers;
mod grants;
mod host;
mod init;
mod invites;
mod links;
mod mention_counts;
mod mentions;
mod message_actions;
mod message_changes;
mod message_embeds;
mod message_reactions;
mod message_stickers;
mod moderation;
mod moderation_commands;
mod onboarding;
mod onboarding_answers;
mod onboarding_questions;
mod owner_invite;
mod ownership;
mod pins;
mod polls;
mod profiles;
mod read_state;
mod role_commands;
mod role_icon;
mod roles_ops;
mod scheduled_events;
pub mod schema;
mod search;
mod search_index;
mod session;
mod sign_ins;
mod stages;
mod stickers;
mod text_threads;
mod thread_archive;
mod thread_members;
mod upgrade;
mod verify;
mod voice;
mod webhooks;
mod wire;
mod wire_ids;
mod word_filter;

pub use access::Access;
pub use backup::{run_backup, run_check_backup, run_remove_unfinished_restore, run_restore};
pub use dispatch::{commands, Command};
use dispatch::{Feature, Runner, Worker};
pub use init::{explain_usage, run_init};
pub use owner_invite::run_owner_invite;
pub use upgrade::{run_upgrade, Mismatch};
pub use verify::{run_verify, Verdict};

use super::{attempt::Attempt, changed, rows, Layout, Store, StoreError};
use intercord_storage::admission::{valid_member, Member, Membership, Scope};
use intercord_storage::roles::{Channel, Config};
use mongodb::{
    bson::{DateTime, Document},
    error::{Error, ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::Serialize;
use serde_json::{json, Value};
use std::{env, io, thread, time::Duration};

const MAX_GENERATION: i64 = (1_i64 << 53) - 1;
const MAX_MEMBERS: u64 = 256;

#[derive(Serialize)]
#[serde(rename_all = "snake_case")]
enum Failure {
    Denied,
    Banned,
    NotFound,
    Unauthorized,
    /// `unauthorized`, and why. Only for the sign-in of the person themselves.
    #[serde(skip)]
    Removed(Removal),
    /// Only for a renewal: it ended a sign-in that two parties used.
    Reused,
    Conflict,
    /// Has more to say than its name. See `Failure::reply`.
    #[serde(skip)]
    RateLimited(chat::RateLimit),
    /// Automatic moderation refused the text. The author reads what the rule says
    /// to them, and not which word it was.
    #[serde(skip)]
    Blocked(Option<String>),
    /// A limit on how many may exist. Waiting alone does not help.
    TooMany,
    SearchTooManyWords,
    /// Onboarding needs more channels that everybody sees.
    BelowRequirements,
    Invalid,
    Unavailable,
    Unknown,
}

/// Who ended a membership is never part of an answer, and neither is the reason
/// that the moderator gave. Discord shows neither.
#[derive(Clone, Copy, Serialize)]
#[serde(rename_all = "snake_case")]
enum Removal {
    Kicked,
    Banned,
}

type Reply = Result<Value, Failure>;

impl Failure {
    fn reply(self) -> Value {
        match self {
            Self::RateLimited(limit) => json!({
                "ok": false, "error": "rate_limited",
                "retryAfterMs": limit.wait_ms, "slowmode": limit.slowmode
            }),
            Self::Blocked(None) => json!({"ok": false, "error": "blocked"}),
            Self::Blocked(Some(message)) => {
                json!({"ok": false, "error": "blocked", "message": message})
            }
            // A gateway from before this field sees an ordinary ended session.
            Self::Removed(why) => {
                json!({"ok": false, "error": "unauthorized", "because": why})
            }
            error => json!({"ok": false, "error": error}),
        }
    }
}

impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Denied => Self::Denied,
            StoreError::Banned => Self::Banned,
            StoreError::Conflict => Self::Conflict,
            StoreError::Invalid => Self::Invalid,
            StoreError::CommitUnknown => Self::Unknown,
            StoreError::Corrupt | StoreError::Unavailable => Self::Unavailable,
        }
    }
}

/// Too early. Slowmode has a word of its own.
fn rate_limited(wait_ms: i64) -> Failure {
    Failure::RateLimited(chat::RateLimit {
        wait_ms,
        slowmode: false,
    })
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
    audit_log::FEATURE,
    automod::FEATURE,
    bans::FEATURE,
    bots::FEATURE,
    catalog::FEATURE,
    channel_commands::FEATURE,
    channel_permissions::FEATURE,
    channel_readers::FEATURE,
    chat_commands::FEATURE,
    community_icon::FEATURE,
    community_settings::FEATURE,
    custom_emoji::FEATURE,
    departure::FEATURE,
    directory::FEATURE,
    forum_commands::FEATURE,
    host::FEATURE,
    invites::FEATURE,
    message_actions::FEATURE,
    discord_history::FEATURE,
    discord_guild::FEATURE,
    discord_post::FEATURE,
    message_embeds::FEATURE,
    message_reactions::FEATURE,
    message_stickers::FEATURE,
    moderation_commands::FEATURE,
    onboarding::FEATURE,
    onboarding_answers::FEATURE,
    ownership::FEATURE,
    mentions::FEATURE,
    pins::FEATURE,
    polls::FEATURE,
    profiles::FEATURE,
    read_state::FEATURE,
    role_commands::FEATURE,
    role_icon::FEATURE,
    roles_ops::FEATURE,
    scheduled_events::FEATURE,
    search::FEATURE,
    search_index::FEATURE,
    session::FEATURE,
    sign_ins::FEATURE,
    stages::FEATURE,
    stickers::FEATURE,
    thread_members::FEATURE,
    upgrade::FEATURE,
    voice::FEATURE,
    webhooks::FEATURE,
];

/// How `run_port` ended.
pub enum Ended {
    Done,
    Failed,
    /// The community and this version do not match. The gateway recognizes the
    /// exit code, so that it can tell the operator.
    Mismatch(Mismatch),
}

/// Entry point for the gateway's local subprocess, never a network listener.
/// Startup and --check never create missing data. `errors` gets one line when
/// the community and this version do not match, what is wrong with the
/// community's settings, or what `--check` recommends when nothing is wrong.
pub fn run_port(
    check: bool,
    input: impl io::Read,
    output: impl io::Write,
    mut errors: impl io::Write,
) -> Ended {
    configured(|host| {
        let deadline = Attempt::within(Duration::from_secs(60));
        let cleanup = host.store.during(&deadline);
        let worker = Worker::new(host.store, host.attachment_limits, host.attachment_objects);
        if !worker.ready() {
            // Not for the gateway, which tries again every second.
            if check && worker.restoring() {
                let _ = writeln!(errors, "{}", init::Refusal::Restoring);
            }
            return match worker.upgrade_mismatch() {
                Some(mismatch) => {
                    let _ = writeln!(errors, "{mismatch}");
                    Ended::Mismatch(mismatch)
                }
                None => Ended::Failed,
            };
        }
        if check {
            if !worker.sound() {
                let _ = writeln!(
                    errors,
                    "The community's name, description, icon or settings revision cannot be used \
                     as it is stored. Members can still use the community, but the check fails \
                     until the value is corrected. A common case is an icon address with capital \
                     letters in the host name."
                );
                return Ended::Failed;
            }
            if !worker.bans_are_kept() {
                return Ended::Failed;
            }
            for advice in worker.slow_without() {
                let _ = writeln!(errors, "{advice}");
            }
            return Ended::Done;
        }
        // Without knowing where the sign-ins are, it must not let anybody in.
        if worker.open_sign_ins().is_err() {
            return Ended::Failed;
        }
        // Rows that an older worker left behind go now. Nothing waits for this,
        // and a failure leaves them for the next start.
        let threads = cleanup.during(&deadline);
        thread::spawn(move || cleanup.forget_ended_profiles(&deadline));
        thread::spawn(move || thread_members::keep_removing(&threads));
        let runner = Runner::new(worker);
        runner.keep_ending_sign_ins();
        let served = wire::serve(input, output, |within, op, body| {
            runner.run(within, op, body)
        });
        if served.is_ok() {
            Ended::Done
        } else {
            Ended::Failed
        }
    })
    .unwrap_or(Ended::Failed)
}

/// The operator's configuration. `--init`, `--owner-invite` and `--upgrade` use
/// the store directly. The gateway cannot reach them: its requests go through
/// `Worker`.
struct Configured<'a> {
    store: Store<'a>,
    attachment_limits: config::AttachmentLimits,
    attachment_objects: Option<attachment_objects::AttachmentObjects>,
}

/// Run with the operator's configuration, or say what is wrong with it. Nothing
/// is sent to the database before every setting is valid.
fn configured<T>(run: impl FnOnce(Configured<'static>) -> T) -> Result<T, config::Problem> {
    use config::Problem::Setting;
    let origin = env::var("INTERCORD_ORIGIN").map_err(|_| Setting("INTERCORD_ORIGIN"))?;
    let community =
        env::var("INTERCORD_COMMUNITY_ID").map_err(|_| Setting("INTERCORD_COMMUNITY_ID"))?;
    // Command threads need the scope for as long as the process lives.
    let scope = Scope {
        origin: origin.leak(),
        community_id: community.leak(),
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
    Ok(run(Configured {
        store: Store::new(&client, "intercord", scope),
        attachment_limits,
        attachment_objects,
    }))
}
