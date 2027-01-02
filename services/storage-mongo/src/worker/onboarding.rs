//! Discord's onboarding: the channels that a new member starts with, and the
//! questions whose answers add more of them.
//!
//! An answer changes only what the member's channel list shows. It never gives a
//! role, and what a member may read is decided as always. So the questions can
//! name only channels that `@everyone` sees, and a list of roles must be empty.
//!
//! `onboarding` has one row for the community, which the first save makes. A
//! channel that is hidden or deleted later stays in the row, and every read
//! leaves it out. If too few remain, onboarding counts as off until there are
//! enough again. All of this is counted among the channels that the reader sees,
//! so a number never tells of a channel that is hidden from them.
use super::{
    access::{Access, AnyMember, Policy},
    audit_changes::field,
    audit_log::{Action, Change},
    catalog::listed,
    change_request::Request,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    onboarding_questions::{self as questions, Emojis, NewQuestion, Question},
    rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    wire_ids::scoped_id,
    ClientSession, Document, Failure, MongoResult, Reply, Store, MAX_GENERATION,
};
use crate::{changed, valid_discord_id};
use intercord_storage::{
    admission::Scope,
    channels::MAX_CHANNELS,
    roles::{self, Channel, Config},
};
use mongodb::bson::{doc, from_document, to_document};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::collections::{HashMap, HashSet};

pub(super) const ONBOARDING: &str = "onboarding";
pub(super) const EVENT: &str = "onboarding_changed";
/// Discord's numbers for switching onboarding on.
const MIN_CHANNELS: usize = 7;
const MIN_WRITABLE: usize = 5;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Onboarding>(), member::<OnboardingSet>()],
    // Starts empty, and MongoDB creates it with the first save.
    collections: &[optional(ONBOARDING, read::onboarding)],
};

/// What a save sets.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Setup {
    enabled: bool,
    pub(super) defaults: Vec<String>,
    pub(super) questions: Vec<Question>,
}

/// The row of `onboarding`.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Stored {
    #[serde(rename = "_id")]
    key: Document,
    pub(super) revision: i64,
    setup: Setup,
}

pub(super) fn unique<'a, T: std::hash::Hash + Eq + 'a>(
    mut all: impl Iterator<Item = &'a T>,
) -> bool {
    let mut seen = HashSet::new();
    all.all(|one| seen.insert(one))
}

pub(super) fn channel_ids(ids: &[String]) -> bool {
    ids.len() <= MAX_CHANNELS && ids.iter().all(|id| valid_id(id)) && unique(ids.iter())
}

impl Setup {
    fn valid(&self) -> bool {
        channel_ids(&self.defaults) && questions::valid(&self.questions)
    }

    /// The same with only the channels that this reader may hear of.
    fn seen(&self, view: &View<'_>) -> Self {
        let mut seen = self.clone();
        let options = seen.questions.iter_mut().flat_map(|one| &mut one.options);
        let lists = options.map(|option| &mut option.channels);
        for channels in lists.chain([&mut seen.defaults]) {
            channels.retain(|id| view.open.contains_key(id.as_str()));
        }
        seen
    }

    /// Whether enough channels are left. Ask only about a `seen` one.
    fn enough(&self, view: &View<'_>) -> bool {
        let writable = self.defaults.iter().filter(|id| view.open[id.as_str()]);
        self.defaults.len() >= MIN_CHANNELS && writable.count() >= MIN_WRITABLE
    }

    /// For the receipt, which `--verify` compares with the row.
    fn digest(&self) -> String {
        hex::encode(Sha256::digest(json!(self).to_string()))
    }
}

/// For the worker and for `--verify`.
pub(super) fn stored(scope: Scope, row: &Document) -> MongoResult<Stored> {
    let found: Stored = from_document(row.clone()).map_err(|_| corrupt())?;
    // Written again, it must be the same. That refuses other types and orders.
    let same = to_document(&found).map_err(|_| corrupt())?.iter().eq(row);
    let sound = same
        && found.key.iter().eq(&rows::key(scope))
        && (1..=MAX_GENERATION).contains(&found.revision)
        && found.setup.valid();
    sound.then_some(found).ok_or_else(corrupt)
}

impl Stored {
    pub(super) fn digest(&self) -> String {
        self.setup.digest()
    }
}

/// The revision that a save made, and the digest of what it stored.
pub(super) fn receipt(row: &Document) -> MongoResult<(i64, &str)> {
    let revision = row.get_i64("revision").map_err(|_| corrupt())?;
    let content = row.get_str("sha256").map_err(|_| corrupt())?;
    let sound = row.len() == 9
        && (1..=MAX_GENERATION).contains(&revision)
        && super::digest(content).is_some()
        && row.get_str("action") == Ok("saved");
    sound.then_some((revision, content)).ok_or_else(corrupt)
}

/// Whether `@everyone` sees a channel, and if so, whether they can write in it.
fn open_to_everyone(config: &Config, channel: &Channel) -> Option<bool> {
    let needed = match channel.kind.as_str() {
        "category" => return None,
        "voice" | "stage" => roles::VIEW_CHANNEL,
        _ => roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY,
    };
    let bits = roles::channel_bits(config, None, None, &channel.id).unwrap_or(0);
    // Without `MANAGE_MESSAGES`, nobody can write in an announcement channel here.
    let writes = match channel.kind.as_str() {
        "text" | "forum" => bits & roles::SEND_MESSAGES != 0,
        _ => false,
    };
    (bits & needed == needed).then_some(writes)
}

/// The channels as one member sees them.
pub(super) struct View<'a> {
    scope: Scope<'a>,
    /// What the member sees, in the order of the list and without categories.
    pub(super) listed: Vec<&'a Channel>,
    /// Those that `@everyone` sees too, and whether they can write in them.
    open: HashMap<&'a str, bool>,
}

impl<'a> View<'a> {
    /// `config` is for what everybody may do, and `own` for what the member may,
    /// which is less while they are timed out.
    pub(super) fn new<'c: 'a>(
        ctx: &mut Context<'c>,
        config: &'a Config,
        own: &Config,
    ) -> MongoResult<Self> {
        let (owner, _) = ctx.store.ownership_binding(ctx.session)?;
        let seen = |channel: &&Channel| {
            channel.kind != "category" && listed(own, ctx.actor, &owner, channel)
        };
        let mut listed: Vec<_> = config.channels.iter().filter(seen).collect();
        listed.sort_by_key(|channel| channel.position);
        let open = listed
            .iter()
            .filter_map(|channel| Some((channel.id.as_str(), open_to_everyone(config, channel)?)));
        Ok(Self {
            scope: ctx.store.scope,
            open: open.collect(),
            listed,
        })
    }

    pub(super) fn wire<'b>(&self, ids: impl IntoIterator<Item = &'b String>) -> Vec<String> {
        let wire = |id| scoped_id(self.scope, "channel", id);
        ids.into_iter().map(|id| wire(id)).collect()
    }

    /// The channels that these IDs in Discord's form name, each once, in the
    /// order of the list. One that the member does not see is as unknown as none.
    pub(super) fn named(&self, ids: &[String]) -> Result<Vec<String>, Failure> {
        let wanted: HashSet<_> = ids.iter().collect();
        let mut found: Vec<_> = self
            .listed
            .iter()
            .map(|channel| channel.id.clone())
            .collect();
        found.retain(|id| wanted.contains(&scoped_id(self.scope, "channel", id)));
        (found.len() == ids.len())
            .then_some(found)
            .ok_or(Failure::Invalid)
    }

    pub(super) fn open_ones(&self, ids: &[String]) -> Result<Vec<String>, Failure> {
        let named = self.named(ids)?;
        let open = named.iter().all(|id| self.open.contains_key(id.as_str()));
        open.then_some(named).ok_or(Failure::Invalid)
    }
}

impl Store<'_> {
    pub(super) fn onboarding(&self, session: &mut ClientSession) -> MongoResult<Option<Stored>> {
        let row = self.read(session, ONBOARDING, rows::key(self.scope))?;
        row.map(|row| stored(self.scope, &row)).transpose()
    }
}

/// The questions as a member meets them, or nothing while onboarding is off for
/// them. An option without a channel would do nothing.
pub(super) fn asked(found: Option<&Stored>, view: &View<'_>) -> Option<Setup> {
    let setup = &found?.setup;
    let mut seen = setup.seen(view);
    if !setup.enabled || !seen.enough(view) {
        return None;
    }
    for question in &mut seen.questions {
        question
            .options
            .retain(|option| !option.channels.is_empty());
    }
    seen.questions.retain(|one| !one.options.is_empty());
    Some(seen)
}

/// What one reader gets. Whoever may change it also sees a draft, and whether it
/// is switched on without enough channels.
fn reply(ctx: &mut Context<'_>, editor: bool) -> MongoResult<Value> {
    let config = ctx.store.roles(ctx.session)?;
    let own = ctx.roles()?;
    let view = View::new(ctx, &config, &own)?;
    let found = ctx.store.onboarding(ctx.session)?;
    let asked = asked(found.as_ref(), &view);
    let mut value = json!({
        "guild_id": guild_id(ctx.store.scope), "mode": 0, "enabled": asked.is_some(),
        "intercord_revision": found.as_ref().map_or(0, |found| found.revision),
    });
    let setup = if editor {
        let setup = found.map(|found| found.setup).unwrap_or_default();
        value["enabled"] = json!(setup.enabled);
        value["below_requirements"] = json!(!setup.seen(&view).enough(&view));
        setup.seen(&view)
    } else {
        asked.unwrap_or_default()
    };
    // Without questions there is nothing to name.
    let emojis = if setup.questions.is_empty() {
        Emojis::new()
    } else {
        ctx.store.emoji_names(ctx.session)?
    };
    value["prompts"] = questions::shown(&setup.questions, &view, &emojis);
    value["default_channel_ids"] = json!(view.wire(&setup.defaults));
    Ok(value)
}

/// Holds both rights that Discord asks for.
pub(super) struct Editors;

impl Policy for Editors {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let config = ctx.roles()?;
        let holds = |permission| {
            let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
            roles::holds(&config, actor, (&owner, owner_generation), permission)
        };
        Ok(
            if holds(roles::MANAGE_GUILD) && holds(roles::MANAGE_ROLES) {
                Ok(())
            } else {
                Err(Failure::Denied)
            },
        )
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Onboarding {
    session: Digest,
    guild: String,
}

request!(Onboarding, "onboarding", optional: [],
    example: { "session": "b".repeat(64), "guild": "1" });

impl MemberCommand for Onboarding {
    type Input = String;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, String), Failure> {
        let known = valid_discord_id(&self.guild);
        known
            .then_some((self.session, self.guild))
            .ok_or(Failure::Invalid)
    }

    fn policy(_: &String) -> AnyMember {
        AnyMember
    }

    fn run(guild: &String, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        if *guild != guild_id(ctx.store.scope) {
            return Ok(Err(Failure::NotFound));
        }
        let editor = Editors.check(ctx)?.is_ok();
        Ok(Ok(json!({"ok": true, "onboarding": reply(ctx, editor)?})))
    }
}

/// The fields of Discord's `PUT`, each of which may be left out.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OnboardingSet {
    #[serde(skip_serializing)]
    session: Digest,
    guild: String,
    request_id: String,
    /// The revision that was read, to refuse a save from an old page.
    #[serde(default, deserialize_with = "optional_non_null")]
    revision: Option<i64>,
    #[serde(default, deserialize_with = "optional_non_null")]
    enabled: Option<bool>,
    /// Discord can also count the channels of questions. Here only 0 is known.
    #[serde(default, deserialize_with = "optional_non_null")]
    mode: Option<i32>,
    #[serde(default, deserialize_with = "optional_non_null")]
    default_channel_ids: Option<Vec<String>>,
    #[serde(default, deserialize_with = "optional_non_null")]
    prompts: Option<Vec<NewQuestion>>,
}

request!(
    OnboardingSet,
    "onboarding_set",
    optional: ["revision", "enabled", "mode", "default_channel_ids", "prompts", "prompts.id",
        "prompts.options.id", "prompts.options.description", "prompts.options.role_ids",
        "prompts.options.emoji_id", "prompts.options.emoji_name", "prompts.options.emoji_animated"],
    example: { "session": "b".repeat(64), "guild": "1", "request_id": "req-1", "revision": 0,
        "enabled": false, "mode": 0, "default_channel_ids": ["2"], "prompts": [{
            "id": "1", "type": 0, "title": "What do you play?", "single_select": false,
            "required": false, "in_onboarding": true, "options": [{ "id": "2", "title": "Arcade",
                "description": null, "channel_ids": ["3"], "role_ids": [], "emoji_id": null,
                "emoji_name": "\u{1f579}\u{fe0f}", "emoji_animated": false }] }] }
);

/// For the audit log.
pub(super) fn channel_name(config: &Config, id: &str) -> String {
    let mut channels = config.channels.iter();
    let found = channels.find(|channel| channel.id == id);
    found.map_or(id, |channel| &channel.name).to_owned()
}

fn setup_changes(config: &Config, before: Option<&Setup>, after: &Setup) -> Vec<Change> {
    let old = before.map_or(&[][..], |before| &before.defaults);
    let questions = before.map_or(&[][..], |before| &before.questions);
    let mut changes: Vec<_> = [
        field("enabled", (before, Some(after)), |one| Some(one.enabled)),
        questions::order(questions, &after.questions),
    ]
    .into_iter()
    .flatten()
    .collect();
    let gone = old.iter().filter(|id| !after.defaults.contains(id));
    let fresh = after.defaults.iter().filter(|id| !old.contains(id));
    let change = |id: &String, was: bool| {
        let name = channel_name(config, id);
        let (old, new) = if was {
            (Some(name), None)
        } else {
            (None, Some(name))
        };
        Change::new("default_channel_ids", old, new).about(id)
    };
    changes.extend(gone.map(|id| change(id, true)));
    changes.extend(fresh.map(|id| change(id, false)));
    changes
}

impl OnboardingSet {
    fn valid(&self) -> bool {
        valid_id(&self.request_id)
            && valid_discord_id(&self.guild)
            && self.mode.is_none_or(|mode| mode == 0)
            && self
                .revision
                .is_none_or(|revision| (0..MAX_GENERATION).contains(&revision))
            && self.prompts.as_deref().is_none_or(questions::well_formed)
    }

    /// Everything after the save, or why it is refused.
    fn after(&self, before: &Setup, view: &View<'_>, emojis: &Emojis) -> Result<Setup, Failure> {
        let mut after = before.clone();
        after.enabled = self.enabled.unwrap_or(before.enabled);
        if let Some(ids) = &self.default_channel_ids {
            after.defaults = view.open_ones(ids)?;
        }
        if let Some(sent) = &self.prompts {
            after.questions = questions::changed(sent, &before.questions, view, emojis)?;
        }
        // Only what the editor sees counts, so that a refusal tells nothing else.
        if after.enabled && !after.seen(view).enough(view) {
            return Err(Failure::BelowRequirements);
        }
        Ok(after)
    }
}

impl MemberCommand for OnboardingSet {
    type Input = Self;
    type Policy = Editors;
    const NEEDS_SETTLED: bool = false;
    /// No answer gives a right, so no change of the questions takes one.
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !self.valid() {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> Editors {
        Editors
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let store = ctx.store;
        if input.guild != guild_id(store.scope) {
            return Ok(Err(Failure::NotFound));
        }
        let request = Request::new(&input.request_id, EVENT, "saved", &json!(input));
        // The answer has what is stored now, which others may have changed since.
        let earlier = request.completed(ctx, |row| receipt(row).map(|_| Value::Null))?;
        if let Some(refused) = earlier {
            return match refused {
                Ok(_) => answer(ctx, false, true),
                Err(failure) => Ok(Err(failure)),
            };
        }
        let found = store.onboarding(ctx.session)?;
        let seen = found.as_ref().map_or(0, |found| found.revision);
        if input.revision.is_some_and(|revision| revision != seen) {
            return Ok(Err(Failure::Conflict));
        }
        let config = store.roles(ctx.session)?;
        let view = View::new(ctx, &config, &config)?;
        let before = found.as_ref().map(|found| &found.setup);
        let emojis = store.emoji_names(ctx.session)?;
        let empty = Setup::default();
        let after = match input.after(before.unwrap_or(&empty), &view, &emojis) {
            Ok(after) => after,
            Err(failure) => return Ok(Err(failure)),
        };
        let after = Setup {
            questions: questions::numbered(after.questions)?,
            ..after
        };
        if !after.valid() || seen >= MAX_GENERATION {
            return Ok(Err(Failure::Invalid));
        }
        if after == *before.unwrap_or(&empty) {
            return answer(ctx, false, false);
        }
        if let Err(limited) = request.check_limit(ctx)? {
            return Ok(Err(limited));
        }
        // Everything that can take a right away or hide a channel moves this row
        // too, and so does every answer. One of them runs again and sees the other.
        store.departure_fence(ctx.session)?;
        let old = before.map_or(&[][..], |before| &before.questions);
        let mut entries = questions::entries((&config, &emojis), old, &after.questions);
        let action = before.map_or(Action::OnboardingCreate, |_| Action::OnboardingUpdate);
        entries.push((action, None, setup_changes(&config, before, &after)));
        let row = Stored {
            key: rows::key(store.scope),
            revision: seen + 1,
            setup: after,
        };
        request.record(ctx, doc! {"revision": row.revision, "sha256": row.digest()})?;
        let rows = store.db.collection::<Document>(ONBOARDING);
        let row = to_document(&row).map_err(|_| corrupt())?;
        if seen == 0 {
            rows.insert_one(row).session(&mut *ctx.session).run()?;
        } else {
            let old = doc! {"_id": rows::key(store.scope), "revision": seen};
            changed(
                rows.replace_one(old, row)
                    .session(&mut *ctx.session)
                    .run()?,
            )?;
        }
        for entry in entries {
            store.log_changes(ctx.session, &ctx.actor.member, entry)?;
        }
        answer(ctx, true, false)
    }
}

fn answer(ctx: &mut Context<'_>, changed: bool, retry: bool) -> MongoResult<Reply> {
    let onboarding = reply(ctx, true)?;
    Ok(Ok(
        json!({"ok": true, "changed": changed, "retry": retry, "onboarding": onboarding}),
    ))
}
