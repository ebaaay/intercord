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
    community_icon::Icon,
    config::AttachmentLimits,
    denied, directory,
    grants::{Grant, Grants, Key, Presented, Renewal},
    now,
    ownership::TransferReceipt,
    schema::Collection,
    session::{establish, Admit, Auth, Renew},
    upgrade::Mismatch,
    wire::{Digest, Request},
    Failure, Reply, FEATURES,
};
use crate::{
    active_timeout,
    attempt::Attempt,
    rows::{self, CommunitySettings},
    Store, StoreError,
};
use intercord_storage::{
    admission::{Member, Membership, Scope},
    roles::Config,
};
use mongodb::{
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde_json::{json, Value};
use std::{
    cell::Cell,
    collections::HashMap,
    sync::{
        atomic::{AtomicUsize, Ordering::SeqCst},
        mpsc::{sync_channel, RecvTimeoutError},
        Arc, Mutex, Weak,
    },
    thread,
    time::{Duration, Instant},
};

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
    /// Whether a member may use it while timed out.
    pub during_timeout: bool,
    /// Refuse while an earlier change of rights has no known outcome.
    settled: bool,
    /// Its commit can take a right away from somebody.
    takes_rights: bool,
    run: fn(&Worker<'_>, &Store<'_>, &[u8]) -> Reply,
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

/// A private gateway decision.
pub(super) trait GatewayCommand: Request {
    /// As for a member's command: `true` if the answer outlives the transaction.
    const NEEDS_SETTLED: bool;

    fn run(self, worker: &Worker<'_>, store: &Store<'_>) -> Reply;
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
    /// Refuse the command while an earlier change of rights is still open. This
    /// must be `true` if the answer outlives the check, such as a seat in a
    /// call: the open commit may be a kick or timeout of this member.
    const NEEDS_SETTLED: bool;
    /// Whether the command can take a right away from somebody. While the result
    /// of such a one is unknown, nobody gets or renews a seat in a call. The
    /// gateway ends all calls then, so it must also list the route as one that
    /// ends voice. Only `false` needs a decision: a command that forgets this
    /// blocks too much, never too little, and a test names it.
    const MAY_TAKE_RIGHTS: bool = true;

    /// Whether a member may use the command while timed out. As in Discord, they
    /// keep what is left with only `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY`. A
    /// command that says nothing is refused. One that sets this to `true` must
    /// read the rights of its actor through `Context::roles`.
    const DURING_TIMEOUT: bool = false;

    /// Check the shape of the request. This runs before anything else and has
    /// no access to the database.
    fn prepare(self) -> Result<(Digest, Self::Input), Failure>;

    fn policy(input: &Self::Input) -> Self::Policy;

    /// Whether the command also has work outside the database that would make
    /// its transaction long, such as writing a file.
    const HAS_SLOW_PART: bool = false;

    /// Whether this request needs that work. Asked in a transaction of its own,
    /// after the session and the policy have passed.
    fn needs_slow_part(
        _: &Self::Input,
        _: &mut Context<'_>,
        _: <Self::Policy as Policy>::Granted,
    ) -> MongoResult<bool> {
        Ok(false)
    }

    /// Runs once, between that transaction and the command's own. Everything is
    /// checked again after it, so it must be harmless if `run` then refuses.
    fn slow_part(_: &Self::Input, _: Option<&AttachmentObjects>) -> Result<(), Failure> {
        Ok(())
    }

    /// How long this request may work on an addition to its answer.
    fn addition_time(_: &Self::Input) -> Option<Duration> {
        None
    }

    /// Fields that replace those of the answer, for work that may take long.
    /// Runs in a transaction of its own after the command's has committed, with
    /// every check again. If it fails or is late, the answer goes out as it is.
    fn addition(
        _: &Self::Input,
        _: &mut Context<'_>,
        _: <Self::Policy as Policy>::Granted,
    ) -> MongoResult<Reply> {
        Ok(Err(Failure::Unavailable))
    }

    /// Runs once the session and the policy have passed. A transaction that
    /// has to start over runs it again, so anything outside the database
    /// belongs in `ctx.after`.
    fn run(
        input: &Self::Input,
        ctx: &mut Context<'_>,
        granted: <Self::Policy as Policy>::Granted,
    ) -> MongoResult<Reply>;
}

pub(super) const fn public<C: PublicCommand>() -> Command {
    command::<C>(Access::Public, |worker, store, body| {
        parse::<C>(body)?.run(&Host { worker, store })
    })
}

pub(super) const fn gateway<C: GatewayCommand>() -> Command {
    let mut registered = command::<C>(Access::Gateway, |worker, store, body| {
        parse::<C>(body)?.run(worker, store)
    });
    registered.settled = C::NEEDS_SETTLED;
    registered
}

pub(super) const fn proof<C: ProofCommand>() -> Command {
    command::<C>(Access::Proof, |worker, store, body| {
        let request = parse::<C>(body)?.admit();
        let session = request.session();
        let reply = establish(store, &worker.grants, request)?;
        if let Ok(grant) = worker.presented(&session.0) {
            worker.directory_cache.lock().unwrap().bound(&grant);
        }
        Ok(reply)
    })
}

pub(super) const fn sign_out<C: SignOutCommand>() -> Command {
    command::<C>(Access::SignOut, |worker, _, body| {
        let session = parse::<C>(body)?.session();
        // An unknown bearer is signed out already. Only the one that ended a
        // sign-in may end its voice seats.
        Ok(if worker.grants.lock().unwrap().end(&session.0) {
            json!({"ok":true, "ended":true})
        } else {
            json!({"ok":true})
        })
    })
}

pub(super) const fn member<C: MemberCommand>() -> Command {
    let mut registered = command::<C>(<C::Policy as Policy>::ACCESS, |worker, store, body| {
        let (session, input) = parse::<C>(body)?.prepare()?;
        let grant = worker.presented(&session.0)?;
        if C::HAS_SLOW_PART {
            let (needed, _) =
                worker.authorized::<C>(store, &grant, &input, |input, ctx, granted| {
                    Ok(Ok(Value::Bool(C::needs_slow_part(input, ctx, granted)?)))
                })?;
            store.stored_nothing();
            if needed == Value::Bool(true) {
                C::slow_part(&input, worker.attachment_objects.as_ref())?;
            }
        }
        let (mut reply, after) = worker.authorized::<C>(store, &grant, &input, C::run)?;
        worker.finish(grant.id, after);
        if let Some(time) = C::addition_time(&input) {
            // Leave time for the answer: what was committed must not get lost.
            let own = Attempt::within(time.min(store.time_left() / 2));
            let store = store.during(&own);
            if let Ok((Value::Object(added), _)) =
                worker.authorized::<C>(&store, &grant, &input, C::addition)
            {
                for (field, value) in added {
                    reply[field] = value;
                }
            }
        }
        Ok(reply)
    });
    registered.settled = C::NEEDS_SETTLED;
    registered.takes_rights = C::MAY_TAKE_RIGHTS;
    registered.during_timeout = C::DURING_TIMEOUT;
    registered
}

/// Replaces the bearer of a live sign-in. The database confirms the member
/// first, exactly as for `auth`. Commands can overlap, so what the request means
/// is decided again after that, in one step with the change.
pub(super) const fn renewal() -> Command {
    let mut registered = command::<Renew>(Access::Member, |worker, store, body| {
        let Renew { session, next } = parse::<Renew>(body)?;
        let grant = match worker.grants.lock().unwrap().renewal(&session.0, &next.0) {
            Renewal::Replace(grant)
            | Renewal::Repeat(grant)
            | Renewal::InUse(grant)
            | Renewal::TooSoon(grant, _) => Some(grant.clone()),
            Renewal::Reused => None,
            Renewal::Unknown => return Err(Failure::Unauthorized),
        };
        let Some(grant) = grant else {
            return worker.reused(&session.0);
        };
        worker.authorized::<Auth>(store, &grant, &Auth { session }, Auth::run)?;
        // The gateway was told that nothing happened.
        store.still_wanted().map_err(|_| Failure::Unavailable)?;
        let mut grants = worker.grants.lock().unwrap();
        match grants.renewal(&session.0, &next.0) {
            Renewal::Replace(_) => {}
            Renewal::Repeat(grant) => return Ok(grant.identified()),
            Renewal::InUse(_) => return Err(Failure::Invalid),
            Renewal::TooSoon(_, wait_ms) => {
                return Err(Failure::RateLimited(RateLimit {
                    wait_ms,
                    slowmode: false,
                }));
            }
            Renewal::Reused => {
                grants.end(&session.0);
                return Err(Failure::Reused);
            }
            Renewal::Unknown => return Err(Failure::Unauthorized),
        }
        let renewed = grants.replace(&session.0, next.0);
        Ok(renewed.ok_or(Failure::Unauthorized)?.identified())
    });
    registered.during_timeout = Auth::DURING_TIMEOUT;
    registered
}

const fn command<C: Request>(
    access: Access,
    run: fn(&Worker<'_>, &Store<'_>, &[u8]) -> Reply,
) -> Command {
    Command {
        op: C::OP,
        access,
        example: C::example,
        optional: C::OPTIONAL,
        during_timeout: false,
        settled: false,
        takes_rights: false,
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
    store: &'a Store<'a>,
}

impl Host<'_> {
    pub(super) fn ready(&self) -> MongoResult<bool> {
        self.store.ready()
    }

    pub(super) fn offers_search(&self) -> bool {
        self.store.offers_search()
    }

    pub(super) fn offers_auto_archive(&self) -> bool {
        self.store.offers_auto_archive()
    }

    pub(super) fn settings(&self) -> Result<CommunitySettings, StoreError> {
        self.store.settings()
    }

    pub(super) fn icon(&self) -> Result<Option<Icon>, StoreError> {
        self.store.icon()
    }

    pub(super) fn icon_hash(&self) -> Result<Option<String>, StoreError> {
        self.store.icon_hash()
    }

    pub(super) fn scope(&self) -> Scope<'_> {
        self.store.scope
    }

    pub(super) fn attachment_limits(&self) -> &AttachmentLimits {
        &self.worker.attachment_limits
    }
}

/// The checked member and their transaction.
pub(super) struct Context<'a> {
    pub(super) store: &'a Store<'a>,
    pub(super) session: &'a mut ClientSession,
    /// The session's member, still active at this generation.
    pub(super) actor: &'a Grant,
    /// Set while they are timed out.
    pub(super) timed_out_until: Option<i64>,
    pub(super) membership: Membership<'a>,
    pub(super) attachment_limits: &'a AttachmentLimits,
    pub(super) attachment_objects: Option<&'a AttachmentObjects>,
    pub(super) completed_transfer: Option<&'a TransferReceipt>,
    pub(super) directory_cache: &'a Mutex<directory::Cache>,
    /// What to do with the sessions once the transaction has committed.
    pub(super) after: After,
}

impl Context<'_> {
    pub(super) fn active_generation(&mut self, id: &str) -> MongoResult<Option<i64>> {
        let member = Member {
            scope: self.store.scope,
            id,
        };
        let row = self
            .store
            .read(self.session, "members", rows::member_key(member))?;
        Ok(
            match rows::membership(member, row.as_ref()).map_err(Error::custom)? {
                Membership::Active { generation, .. } => Some(generation),
                Membership::Inactive { .. } => None,
            },
        )
    }

    /// The roles, for deciding what the actor may do. While they are timed out,
    /// no role gives them more than reading. Never store this.
    pub(super) fn roles(&mut self) -> MongoResult<Config> {
        let config = self.store.roles(self.session)?;
        Ok(match self.timed_out_until {
            Some(_) => config.for_a_timed_out_member(),
            None => config,
        })
    }
}

#[derive(Default)]
pub(super) enum After {
    #[default]
    Nothing,
    /// End the sessions of one exact generation. A newer one keeps its own.
    EndGeneration(String, i64),
    Transferred(TransferReceipt),
    /// Remember what a directory read found.
    KeepDirectory(directory::Cache),
}

pub(super) struct Worker<'a> {
    store: Store<'a>,
    attachment_limits: AttachmentLimits,
    attachment_objects: Option<AttachmentObjects>,
    // Never persist sessions. A worker restart requires a fresh assertion.
    grants: Mutex<Grants>,
    /// By sign-in, so that a retry still finds its receipt after a renewal.
    completed_transfers: Mutex<HashMap<Key, TransferReceipt>>,
    directory_cache: Mutex<directory::Cache>,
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
            grants: Mutex::default(),
            completed_transfers: Mutex::default(),
            directory_cache: Mutex::default(),
        }
    }
}

impl Worker<'_> {
    pub(super) fn ready(&self) -> bool {
        self.store.ready().is_ok()
    }

    pub(super) fn restoring(&self) -> bool {
        self.store.unfinished()
    }

    pub(super) fn upgrade_mismatch(&self) -> Option<Mismatch> {
        self.store.upgrade_mismatch()
    }

    pub(super) fn sound(&self) -> bool {
        self.store.settings_are_sound()
    }

    /// For `--check` only: it reads every ban and its receipts.
    pub(super) fn bans_are_kept(&self) -> bool {
        self.store.bans_are_kept().unwrap_or(false)
    }

    /// For `--check`: what to do about optional indexes that are missing or wrong.
    pub(super) fn slow_without(&self) -> Vec<String> {
        self.store.slow_without().unwrap_or_default()
    }

    pub(super) fn dispatch(&self, attempt: &Attempt, op: &str, body: &[u8]) -> Reply {
        let command = commands().find(|command| command.op == op);
        let reply = (command.ok_or(Failure::Invalid)?.run)(self, &self.store.during(attempt), body);
        // Once the answer to a commit was lost, the transaction runs again and
        // may refuse what it has already saved. No refusal is certain then. The
        // only exception is about the bearer and not about the database.
        reply.map_err(|failure| match failure {
            Failure::Reused => failure,
            _ if attempt.is_unclear() => Failure::Unknown,
            _ => failure,
        })
    }

    fn authorized<C: MemberCommand>(
        &self,
        store: &Store<'_>,
        grant: &Grant,
        input: &C::Input,
        run: impl Fn(&C::Input, &mut Context<'_>, <C::Policy as Policy>::Granted) -> MongoResult<Reply>,
    ) -> Result<(Value, After), Failure> {
        // A copy, so that no lock is held while the database works.
        let transfers = self.completed_transfers.lock().unwrap();
        let completed = transfers.get(&grant.id).cloned();
        drop(transfers);
        let member = Member {
            scope: store.scope,
            id: &grant.member,
        };
        // Set when the operation itself refused a live session. The error must
        // still abort the transaction, but it does not end the session.
        let refused = Cell::new(false);
        // A token alone is not authority. Reads and writes both check the
        // still-active revision in the same snapshot as the operation.
        let (reply, after) = store.transaction(member, |s, state| {
            refused.set(false);
            if !grant.deadline.live()
                || grant.discord_id.as_deref().is_some_and(|discord_id| {
                    state.discord_id.as_deref() != Some(discord_id)
                })
            {
                return Err(denied());
            }
            if let Some(discord_id) = grant.discord_id.as_deref() {
                if state.discord_id.as_deref() != Some(discord_id) {
                    return Err(denied());
                }
                store.verify_discord_binding(s, member, discord_id)?;
            }
            if !matches!(state.membership, Membership::Active { generation, .. } if generation == grant.revision)
            {
                // Whoever holds this sign-in has proven who they are.
                let why = if C::Policy::REPORTS_ENDED_SESSION {
                    store.removal(s, member, grant.revision)?
                } else {
                    None
                };
                return why.map_or_else(
                    || Err(denied()),
                    |why| Ok((Err(Failure::Removed(why)), After::Nothing)),
                );
            }
            // A refusal, and not the end of the session.
            let timed_out = active_timeout(&state.timeout, now());
            if timed_out && !C::DURING_TIMEOUT {
                return Ok((Err(Failure::Denied), After::Nothing));
            }
            let mut ctx = Context {
                store,
                session: s,
                actor: grant,
                timed_out_until: state.timeout.filter(|_| timed_out).map(|entry| entry.until),
                membership: state.membership,
                attachment_limits: &self.attachment_limits,
                attachment_objects: self.attachment_objects.as_ref(),
                completed_transfer: completed.as_ref(),
                directory_cache: &self.directory_cache,
                after: After::Nothing,
            };
            let result = C::policy(input).check(&mut ctx).and_then(|granted| match granted {
                Ok(granted) => run(input, &mut ctx, granted),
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

    /// The live sign-in that this key stands for. Its copy can be out of date by
    /// the time it is used, but every command asks the database again.
    fn presented(&self, key: &Key) -> Result<Grant, Failure> {
        let grants = self.grants.lock().unwrap();
        match grants.present(key) {
            Presented::Live(grant) => return Ok(grant.clone()),
            Presented::Reused => {}
            Presented::Unknown => return Err(Failure::Unauthorized),
        }
        drop(grants);
        // Only a renewal tells the gateway more than this.
        let _ = self.reused(key);
        Err(Failure::Unauthorized)
    }

    /// The live sign-ins that these keys stand for, each in its place. Only the
    /// database knows whether their members are still active.
    pub(super) fn live(&self, keys: &[Digest]) -> Vec<Option<Grant>> {
        let grants = self.grants.lock().unwrap();
        keys.iter()
            .map(|key| match grants.present(&key.0) {
                Presented::Live(grant) if grant.deadline.live() => Some(grant.clone()),
                _ => None,
            })
            .collect()
    }

    /// Two parties hold this bearer. End the sign-in for both.
    fn reused(&self, key: &Key) -> Reply {
        self.grants.lock().unwrap().end(key);
        Err(Failure::Reused)
    }

    fn finish(&self, sign_in: Key, after: After) {
        match after {
            After::Nothing => {}
            After::EndGeneration(member, generation) => {
                let mut grants = self.grants.lock().unwrap();
                grants.retain(|grant| grant.member != member || grant.revision != generation);
            }
            After::Transferred(receipt) => {
                let mut transfers = self.completed_transfers.lock().unwrap();
                transfers.insert(sign_in, receipt);
            }
            After::KeepDirectory(cache) => self.directory_cache.lock().unwrap().keep(cache),
        }
    }
}

/// How many commands may run at once. The gateway sends one at a time, so all
/// but the newest have passed their deadline and still wait for the database.
pub(super) const MAX_RUNNING: usize = 4;

/// Runs each command on its own thread and answers by its deadline.
pub(super) struct Runner {
    worker: Arc<Worker<'static>>,
    running: Arc<AtomicUsize>,
    undecided: Arc<Mutex<Undecided>>,
}

/// MongoDB's default transaction lifetime is 60 seconds. Its cleanup runs
/// every 30 seconds. Allow one cleanup interval after the lifetime expires.
const OPEN_COMMIT: Duration = Duration::from_secs(90);

/// Changes of rights that may still take effect although nobody waits for them.
#[derive(Default)]
struct Undecided {
    /// Commands that were answered with `Unknown` and have not ended yet.
    running: Vec<Weak<Running>>,
    /// Set when a command ended without learning the result. The server may
    /// still finish what the driver has given up.
    until: Option<Instant>,
}

impl Undecided {
    fn any(&mut self, now: Instant) -> bool {
        self.running.retain(|earlier| earlier.strong_count() > 0);
        !self.running.is_empty() || self.until.is_some_and(|until| now < until)
    }

    fn never_learned(&mut self, now: Instant) {
        self.until = Some(now + OPEN_COMMIT);
    }
}

/// Held by a command's thread until it ends.
struct Running(Arc<AtomicUsize>);

impl Drop for Running {
    fn drop(&mut self) {
        self.0.fetch_sub(1, SeqCst);
    }
}

impl Runner {
    pub(super) fn new(worker: Worker<'static>) -> Self {
        Self {
            worker: Arc::new(worker),
            running: Arc::default(),
            undecided: Arc::default(),
        }
    }

    /// `Unavailable` means that nothing was committed. `Unknown` means that the
    /// commit was under way.
    pub(super) fn run(&self, within: Duration, op: &str, body: &[u8]) -> Reply {
        let command = commands().find(|command| command.op == op);
        let command = command.ok_or(Failure::Invalid)?;
        // Signing out needs no database. It must work while others are stuck.
        if command.access == Access::SignOut {
            return self.worker.dispatch(&Attempt::within(within), op, body);
        }
        if command.settled && self.undecided.lock().unwrap().any(Instant::now()) {
            return Err(Failure::Unavailable);
        }
        if self.running.load(SeqCst) >= MAX_RUNNING {
            return Err(Failure::Unavailable);
        }
        self.running.fetch_add(1, SeqCst);
        let running = Arc::new(Running(self.running.clone()));
        let ours = Arc::downgrade(&running);
        let attempt = Attempt::within(within);
        let (sender, answer) = sync_channel(1);
        let (worker, shared) = (self.worker.clone(), attempt.clone());
        let undecided = self.undecided.clone();
        // Any other command, such as a post, changes nobody's seat.
        let takes_rights = command.takes_rights;
        let (op, body) = (op.to_owned(), body.to_owned());
        thread::spawn(move || {
            let _running = running;
            let reply = worker.dispatch(&shared, &op, &body);
            // Before the answer, so that the next command finds it.
            if takes_rights && matches!(reply, Err(Failure::Unknown)) {
                undecided.lock().unwrap().never_learned(Instant::now());
            }
            // Nobody listens after the deadline.
            let _ = sender.send(reply);
        });
        match answer.recv_timeout(attempt.remaining()) {
            Ok(reply) => reply,
            Err(RecvTimeoutError::Timeout) if attempt.abandon() => Err(Failure::Unavailable),
            Err(RecvTimeoutError::Timeout) => {
                if takes_rights {
                    self.undecided.lock().unwrap().running.push(ours);
                }
                Err(Failure::Unknown)
            }
            // The command panicked. End the process, as a panic always has.
            Err(RecvTimeoutError::Disconnected) => panic!("a command panicked"),
        }
    }
}

/// A worker without any session. Its client points at a closed port, so a
/// command that reaches for the database fails.
#[cfg(test)]
pub(super) fn offline(test: impl FnOnce(&Worker<'_>)) {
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
    test(&Worker::new(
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

    fn answer(worker: &Worker<'_>, request: &Value) -> Value {
        worker
            .dispatch(
                &Attempt::within(Duration::from_secs(5)),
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
                    Access::Public | Access::Gateway => {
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

    #[test]
    fn a_commit_without_a_known_result_counts_through_the_cleanup_interval() {
        let now = Instant::now();
        let mut undecided = Undecided::default();
        assert!(!undecided.any(now));

        let running = Arc::new(Running(Arc::new(AtomicUsize::new(1))));
        undecided.running.push(Arc::downgrade(&running));
        assert!(undecided.any(now + 2 * OPEN_COMMIT), "still running");
        drop(running);
        assert!(!undecided.any(now), "it ended and knows its result");

        undecided.never_learned(now);
        undecided.never_learned(now + Duration::from_secs(5));
        assert!(undecided.any(now + Duration::from_secs(94)));
        assert!(!undecided.any(now + Duration::from_secs(95)));
    }

    /// Their answer outlives the check, so they wait for open commits.
    #[test]
    fn only_a_seat_in_a_call_needs_every_commit_settled() {
        let settled = commands()
            .filter(|command| command.settled)
            .map(|command| command.op)
            .collect::<Vec<_>>();
        assert_eq!(settled, ["voice_admit", "voice_review"]);
    }

    /// Everything that can take a right away. The gateway ends all calls for
    /// exactly these. A new command that cannot do that sets `MAY_TAKE_RIGHTS`
    /// to `false`, so that its lost result does not end calls.
    #[test]
    fn only_these_commands_can_take_rights_away() {
        let mut found = commands()
            .filter(|command| command.takes_rights)
            .map(|command| command.op)
            .collect::<Vec<_>>();
        found.sort_unstable();
        assert_eq!(
            found,
            [
                "apply_timeout",
                "ban",
                "delete_channel",
                "kick",
                "leave",
                "member_role",
                "move_channel",
                "replace_channels",
                "replace_roles",
                "role_delete",
                "role_move",
                "role_update",
                "sync_channel_permissions",
                "transfer_ownership",
                "update_channel",
                "update_channel_permissions"
            ]
        );
    }

    /// A timed-out member may only read, take back their own messages, and leave.
    /// Adding one here is a decision, see `MemberCommand::DURING_TIMEOUT`.
    #[test]
    fn only_these_commands_work_during_a_timeout() {
        let mut found = commands()
            .filter(|command| command.during_timeout)
            .map(|command| command.op)
            .collect::<Vec<_>>();
        found.sort_unstable();
        assert_eq!(
            found,
            [
                "attachment_get",
                "auth",
                "channel_read",
                "channels",
                "directory",
                "discord_guild",
                "discord_messages",
                "emoji_get",
                "emojis",
                "event_members",
                "events",
                "forum_list",
                "forum_thread",
                "forum_thread_page",
                "history",
                "history_page",
                "leave",
                "mark_read",
                "message_delete",
                "message_page",
                "message_window",
                "ownership",
                "pins",
                "react",
                "reactors",
                "read_state",
                "renew",
                "role_icon_get",
                "search",
                "thread_leave",
                "thread_members"
            ]
        );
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
        assert_eq!(open(Access::Public), ["icon_get", "ping", "settings"]);
        assert_eq!(open(Access::Gateway), ["channel_readers", "voice_review"]);
        assert_eq!(open(Access::Proof), ["join", "resume"]);
        assert_eq!(open(Access::SignOut), ["revoke"]);
        assert_eq!(
            open(Access::Member),
            [
                "auth",
                "channels",
                "consent_ownership",
                "directory",
                "discord_guild",
                "emoji_get",
                "emojis",
                "event_interest",
                "event_members",
                "events",
                "leave",
                "mark_read",
                "ownership",
                "read_state",
                "renew",
                "role_icon_get"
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
                "audit_log",
                "automod_rules",
                "automod_save",
                "ban",
                "bans",
                "channel_permissions",
                "channel_read",
                "channel_settings",
                "create_channel",
                "delete_channel",
                "discord_messages",
                "editable_settings",
                "emoji_add",
                "emoji_remove",
                "emoji_rename",
                "event_create",
                "event_update",
                "forum_list",
                "forum_post",
                "forum_reply",
                "forum_thread",
                "forum_thread_page",
                "forum_update",
                "history",
                "history_page",
                "icon_set",
                "invite_create",
                "invite_revoke",
                "invites",
                "kick",
                "member_role",
                "message_delete",
                "message_edit",
                "message_page",
                "message_window",
                "move_channel",
                "pin",
                "pins",
                "poll_create",
                "poll_end",
                "poll_vote",
                "post",
                "react",
                "reactions_remove",
                "reactors",
                "remove_timeout",
                "role_create",
                "role_delete",
                "role_icon_set",
                "role_move",
                "role_settings",
                "role_update",
                "search",
                "sync_channel_permissions",
                "thread_leave",
                "thread_member",
                "thread_members",
                "timeouts",
                "unban",
                "update_channel",
                "update_channel_permissions",
                "update_settings",
                "voice_admit",
                "webhook_create",
                "webhook_delete",
                "webhook_renew",
                "webhook_update",
                "webhooks"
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

    /// A leave or kick can finish late, when the member has already joined
    /// again with a new generation.
    #[test]
    fn a_departure_ends_only_the_sessions_of_its_generation() {
        offline(|worker| {
            let sessions = [("a", 1), ("a", 1), ("a", 3), ("b", 1)];
            for (key, (member, revision)) in sessions.into_iter().enumerate() {
                let mut grants = worker.grants.lock().unwrap();
                assert!(grants
                    .insert([key as u8; 32], member.into(), None, revision)
                    .is_some());
            }
            worker.finish([0; 32], After::EndGeneration("a".into(), 1));
            let grants = worker.grants.lock().unwrap();
            let live = |key: &u8| matches!(grants.present(&[*key; 32]), Presented::Live(_));
            assert_eq!((0..4).filter(live).collect::<Vec<_>>(), [2, 3]);
        });
    }
}
