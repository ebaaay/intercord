//! The only way from a request to a handler.
//!
//! A command is registered through `public`, `proof`, `sign_out` or `member`.
//! Each accepts only a type that declares what the command needs, so a command
//! without a policy does not compile. The worker's fields are private to this
//! module: a handler reaches the database through the context it is given, and
//! that context exists only after the checks.
use super::{
    access::{Access, Policy},
    attachment_objects::AttachmentObjects,
    chat::RateLimit,
    config::AttachmentLimits,
    denied,
    grants::{Grant, Grants, Key, Presented, Renewal},
    now,
    ownership::TransferReceipt,
    schema::Collection,
    session::{establish, Admit, Auth, Renew},
    wire::{Digest, Request},
    Failure, Reply, FEATURES,
};
use crate::{active_timeout, rows::CommunitySettings, Store, StoreError};
use intercord_storage::admission::{Member, Membership, Scope};
use mongodb::{error::Result as MongoResult, sync::ClientSession};
use serde_json::Value;
use std::{cell::Cell, collections::HashMap};

/// What one feature adds to the worker.
pub(super) struct Feature {
    pub(super) commands: &'static [Command],
    pub(super) collections: &'static [Collection],
}

pub struct Command {
    /// The operation's name on the wire.
    pub op: &'static str,
    pub access: Access,
    /// A valid request with a value for every field.
    pub example: fn() -> Value,
    /// The fields that may be left out, such as `channels.forum`.
    pub optional: &'static [&'static str],
    run: fn(&mut Worker<'_>, &[u8]) -> Reply,
    #[cfg(test)]
    pub(super) accepts: fn(&[u8]) -> bool,
}

/// Every command of every feature.
pub fn commands() -> impl Iterator<Item = &'static Command> {
    FEATURES.iter().flat_map(|feature| feature.commands)
}

/// Host metadata without a session.
pub(super) trait PublicCommand: Request {
    fn run(self, host: &Host<'_>) -> Reply;
}

/// Starts a session from a fresh identity proof. Dispatch spends the proof.
pub(super) trait ProofCommand: Request {
    fn admit(self) -> Admit;
}

/// Ends the named session. An unknown one is already over.
pub(super) trait SignOutCommand: Request {
    fn session(self) -> Digest;
}

/// Acts for a signed-in member.
pub(super) trait MemberCommand: Request {
    /// The request after `prepare`.
    type Input;
    type Policy: Policy;

    /// Check the shape of the request. This runs before anything else and has
    /// no access to the database.
    fn prepare(self) -> Result<(Digest, Self::Input), Failure>;

    fn policy(input: &Self::Input) -> Self::Policy;

    /// Runs once the session and the policy have passed. The driver may run it
    /// again, so anything outside the database belongs in `ctx.after`.
    fn run(
        input: &Self::Input,
        ctx: &mut Context<'_>,
        granted: <Self::Policy as Policy>::Granted,
    ) -> MongoResult<Reply>;
}

pub(super) const fn public<C: PublicCommand>() -> Command {
    command::<C>(Access::Public, |worker, body| {
        parse::<C>(body)?.run(&Host { worker })
    })
}

pub(super) const fn proof<C: ProofCommand>() -> Command {
    command::<C>(Access::Proof, |worker, body| {
        let request = parse::<C>(body)?.admit();
        establish(&worker.store, &mut worker.grants, request)
    })
}

pub(super) const fn sign_out<C: SignOutCommand>() -> Command {
    command::<C>(Access::SignOut, |worker, body| {
        worker.grants.end(&parse::<C>(body)?.session().0);
        Ok(serde_json::json!({"ok":true}))
    })
}

pub(super) const fn member<C: MemberCommand>() -> Command {
    command::<C>(<C::Policy as Policy>::ACCESS, |worker, body| {
        let (session, input) = parse::<C>(body)?.prepare()?;
        let grant = match worker.grants.present(&session.0) {
            Presented::Live(grant) => grant,
            Presented::Reused => return worker.reused(session),
            Presented::Unknown => return Err(Failure::Unauthorized),
        };
        let sign_in = grant.id;
        let (reply, after) = worker.authorized::<C>(grant, &input)?;
        worker.finish(sign_in, after);
        Ok(reply)
    })
}

/// Replaces the bearer of a live sign-in. The database confirms the member
/// first, exactly as for `auth`.
pub(super) const fn renewal() -> Command {
    command::<Renew>(Access::Member, |worker, body| {
        let Renew { session, next } = parse::<Renew>(body)?;
        let (grant, outcome) = match worker.grants.renewal(&session.0, &next.0) {
            Renewal::Replace(grant) => (grant, Ok(true)),
            Renewal::Repeat(grant) => (grant, Ok(false)),
            Renewal::InUse(grant) => (grant, Err(Failure::Invalid)),
            Renewal::TooSoon(grant, wait_ms) => {
                let limit = RateLimit {
                    wait_ms,
                    slowmode: false,
                };
                (grant, Err(Failure::RateLimited(limit)))
            }
            Renewal::Reused => return worker.reused(session),
            Renewal::Unknown => return Err(Failure::Unauthorized),
        };
        let (reply, _) = worker.authorized::<Auth>(grant, &Auth { session })?;
        if !outcome? {
            return Ok(reply);
        }
        let renewed = worker.grants.replace(&session.0, next.0);
        Ok(renewed.ok_or(Failure::Unauthorized)?.identified())
    })
}

const fn command<C: Request>(access: Access, run: fn(&mut Worker<'_>, &[u8]) -> Reply) -> Command {
    Command {
        op: C::OP,
        access,
        example: C::example,
        optional: C::OPTIONAL,
        run,
        #[cfg(test)]
        accepts: |body| C::parse(body).is_some(),
    }
}

fn parse<C: Request>(body: &[u8]) -> Result<C, Failure> {
    C::parse(body).ok_or(Failure::Invalid)
}

/// The host as a public command sees it: no database and no sessions.
pub(super) struct Host<'a> {
    worker: &'a Worker<'a>,
}

impl Host<'_> {
    pub(super) fn ready(&self) -> MongoResult<bool> {
        self.worker.store.ready()
    }

    pub(super) fn settings(&self) -> Result<CommunitySettings, StoreError> {
        self.worker.store.settings()
    }

    pub(super) fn scope(&self) -> Scope<'_> {
        self.worker.store.scope
    }

    pub(super) fn attachment_limits(&self) -> &AttachmentLimits {
        &self.worker.attachment_limits
    }
}

/// The checked member and their transaction.
pub(super) struct Context<'a> {
    pub(super) store: &'a Store<'a>,
    pub(super) session: &'a mut ClientSession,
    /// The session's member, still active at this generation and not timed out.
    pub(super) actor: &'a Grant,
    pub(super) membership: Membership<'a>,
    pub(super) attachment_limits: &'a AttachmentLimits,
    pub(super) attachment_objects: Option<&'a AttachmentObjects>,
    pub(super) completed_transfer: Option<&'a TransferReceipt>,
    /// What to do with the sessions once the transaction has committed.
    pub(super) after: After,
}

#[derive(Default)]
pub(super) enum After {
    #[default]
    Nothing,
    /// End every session of this member.
    EndMember(String),
    /// End the sessions of one exact generation. A newer one keeps its own.
    EndGeneration(String, i64),
    Transferred(TransferReceipt),
}

pub(super) struct Worker<'a> {
    store: Store<'a>,
    attachment_limits: AttachmentLimits,
    attachment_objects: Option<AttachmentObjects>,
    // Never persist sessions. A worker restart requires a fresh assertion.
    grants: Grants,
    /// By sign-in, so that a retry still finds its receipt after a renewal.
    completed_transfers: HashMap<Key, TransferReceipt>,
}

impl<'a> Worker<'a> {
    pub(super) fn new(
        store: Store<'a>,
        attachment_limits: AttachmentLimits,
        attachment_objects: Option<AttachmentObjects>,
    ) -> Self {
        Self {
            store,
            attachment_limits,
            attachment_objects,
            grants: Grants::default(),
            completed_transfers: HashMap::new(),
        }
    }
}

impl Worker<'_> {
    pub(super) fn ready(&self) -> bool {
        self.store.ready().is_ok()
    }

    pub(super) fn dispatch(&mut self, op: &str, body: &[u8]) -> Reply {
        let command = commands().find(|command| command.op == op);
        (command.ok_or(Failure::Invalid)?.run)(self, body)
    }

    fn authorized<C: MemberCommand>(
        &self,
        grant: &Grant,
        input: &C::Input,
    ) -> Result<(Value, After), Failure> {
        let member = Member {
            scope: self.store.scope,
            id: &grant.member,
        };
        // Set when the operation itself refused a live session. The error must
        // still abort the transaction, but it does not end the session.
        let refused = Cell::new(false);
        // A token alone is not authority. Reads and writes both check the
        // still-active revision in the same snapshot as the operation.
        let (reply, after) = self.store.transaction(member, |s, state| {
            refused.set(false);
            if !grant.deadline.live()
                || !matches!(state.membership,Membership::Active {generation,..} if generation == grant.revision)
                || grant.discord_id.as_deref().is_some_and(|discord_id| {
                    state.discord_id.as_deref() != Some(discord_id)
                })
                || active_timeout(&state.timeout, now())
            {
                return Err(denied());
            }
            if let Some(discord_id) = grant.discord_id.as_deref() {
                if state.discord_id.as_deref() != Some(discord_id) {
                    return Err(denied());
                }
                self.store.verify_discord_binding(s, member, discord_id)?;
            }
            let mut ctx = Context {
                store: &self.store,
                session: s,
                actor: grant,
                membership: state.membership,
                attachment_limits: &self.attachment_limits,
                attachment_objects: self.attachment_objects.as_ref(),
                completed_transfer: self.completed_transfers.get(&grant.id),
                after: After::Nothing,
            };
            let result = C::policy(input).check(&mut ctx).and_then(|granted| match granted {
                Ok(granted) => C::run(input, &mut ctx, granted),
                Err(refusal) => Ok(Err(refusal)),
            });
            let after = ctx.after;
            let reply = result.inspect_err(|error| {
                refused.set(
                    matches!(
                        error.get_custom::<StoreError>(),
                        Some(StoreError::Denied)
                    ) && grant.deadline.live(),
                );
            })?;
            if !grant.deadline.live() {
                return Err(denied());
            }
            Ok((reply, after))
        }).map_err(|error| match error {
            StoreError::Denied if C::Policy::REPORTS_ENDED_SESSION && !refused.get() => {
                Failure::Unauthorized
            }
            _ => error.into(),
        })?;
        Ok((reply?, after))
    }

    /// Two parties hold this bearer. End the sign-in for both.
    fn reused(&mut self, session: Digest) -> Reply {
        self.grants.end(&session.0);
        Err(Failure::Unauthorized)
    }

    fn finish(&mut self, sign_in: Key, after: After) {
        match after {
            After::Nothing => {}
            After::EndMember(member) => self.grants.retain(|grant| grant.member != member),
            After::EndGeneration(member, generation) => self
                .grants
                .retain(|grant| grant.member != member || grant.revision != generation),
            After::Transferred(receipt) => {
                self.completed_transfers.insert(sign_in, receipt);
            }
        }
    }
}

/// A worker without any session. Its client points at a closed port, so a
/// command that reaches for the database fails.
#[cfg(test)]
pub(super) fn offline(test: impl FnOnce(&mut Worker<'_>)) {
    let client = mongodb::sync::Client::with_uri_str(
        "mongodb://127.0.0.1:1/?serverSelectionTimeoutMS=1&connectTimeoutMS=1",
    )
    .unwrap();
    let scope = Scope {
        origin: "https://intercord.test",
        community_id: "community",
    };
    let limits = AttachmentLimits {
        max_file_bytes: 1,
        max_files_per_message: 1,
    };
    test(&mut Worker::new(
        Store::new(&client, "intercord", scope),
        limits,
        None,
    ));
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::collections::HashSet;

    fn answer(worker: &mut Worker<'_>, request: &Value) -> Value {
        worker
            .dispatch(
                request["op"].as_str().unwrap(),
                request.to_string().as_bytes(),
            )
            .unwrap_or_else(Failure::reply)
    }

    #[test]
    fn every_command_refuses_a_missing_and_an_unknown_session() {
        offline(|worker| {
            let refused = |error: &str| json!({"ok":false,"error":error});
            for command in commands() {
                let example = (command.example)();
                let mut without = example.clone();
                without.as_object_mut().unwrap().remove("session");
                let (missing, unknown) = match command.access {
                    Access::Public => {
                        assert!(example.get("session").is_none(), "{}", command.op);
                        continue;
                    }
                    // The example's proof has expired. Nothing was spent.
                    Access::Proof => (refused("invalid"), refused("denied")),
                    Access::SignOut => (refused("invalid"), json!({"ok":true})),
                    Access::Member | Access::Permission | Access::Owner => {
                        (refused("invalid"), refused("unauthorized"))
                    }
                };
                assert_eq!(answer(worker, &without), missing, "{}", command.op);
                assert_eq!(answer(worker, &example), unknown, "{}", command.op);
            }
            assert_eq!(answer(worker, &json!({"op":"unknown"})), refused("invalid"));
        });
    }

    /// These need no permission. Adding one here is a decision: any member can
    /// then use it, so it must act on themselves or filter its own answer.
    #[test]
    fn only_these_commands_need_no_permission() {
        let open = |access: Access| {
            let mut names = commands()
                .filter(|command| command.access == access)
                .map(|command| command.op)
                .collect::<Vec<_>>();
            names.sort_unstable();
            names
        };
        assert_eq!(open(Access::Public), ["ping", "settings"]);
        assert_eq!(open(Access::Proof), ["join", "resume"]);
        assert_eq!(open(Access::SignOut), ["revoke"]);
        assert_eq!(
            open(Access::Member),
            [
                "auth",
                "channels",
                "consent_ownership",
                "leave",
                "ownership",
                "renew"
            ]
        );
        // Every other command needs a permission or the owner. Moving one of
        // these to another kind is a decision too.
        assert_eq!(
            open(Access::Owner),
            [
                "replace_channels",
                "replace_roles",
                "roles",
                "transfer_ownership"
            ]
        );
        assert_eq!(
            open(Access::Permission),
            [
                "apply_timeout",
                "attachment_get",
                "attachment_upload",
                "forum_list",
                "forum_post",
                "forum_reply",
                "forum_thread",
                "forum_thread_page",
                "forum_update",
                "history",
                "history_page",
                "kick",
                "post",
                "timeouts",
                "voice_admit"
            ]
        );
    }

    #[test]
    fn every_operation_has_one_command() {
        let mut names = HashSet::new();
        for command in commands() {
            assert!(
                names.insert(command.op),
                "{} is registered twice",
                command.op
            );
        }
    }
}
