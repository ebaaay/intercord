//! Discord's onboarding: the channels that a new member starts with.
//!
//! They change only what the member's channel list shows. What a member may read is
//! decided as always. So they can be only channels that `@everyone` sees.
//!
//! `onboarding` has one row for the community, which the first save makes. A
//! channel that is hidden or deleted later stays in the row, and every read
//! leaves it out. If too few remain, onboarding counts as off until there are
//! enough again. All of this is counted among the channels that the reader sees,
//! so a number never tells of a channel that is hidden from them.
use super::{
    access::{Access, AnyMember, Policy},
    catalog::listed,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    rows, valid_id,
    wire::{request, Digest},
    wire_ids::scoped_id,
    ClientSession, Document, Failure, MongoResult, Reply, Store, MAX_GENERATION,
};
use crate::valid_discord_id;
use intercord_storage::{
    admission::Scope,
    channels::MAX_CHANNELS,
    roles::{self, Channel, Config},
};
use mongodb::bson::{from_document, to_document};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

const ONBOARDING: &str = "onboarding";
/// Discord's numbers for switching onboarding on.
const MIN_CHANNELS: usize = 7;
const MIN_WRITABLE: usize = 5;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Onboarding>()],
    // Nothing writes one yet. The save brings its checks and its place here.
    collections: &[],
};

/// What a save sets.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Setup {
    enabled: bool,
    pub(super) defaults: Vec<String>,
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
        channel_ids(&self.defaults)
    }

    /// The same with only the channels that this reader may hear of.
    fn seen(&self, view: &View<'_>) -> Self {
        let mut seen = self.clone();
        seen.defaults
            .retain(|id| view.open.contains_key(id.as_str()));
        seen
    }

    /// Whether enough channels are left. Ask only about a `seen` one.
    fn enough(&self, view: &View<'_>) -> bool {
        let writable = self.defaults.iter().filter(|id| view.open[id.as_str()]);
        self.defaults.len() >= MIN_CHANNELS && writable.count() >= MIN_WRITABLE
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

/// Whether `@everyone` sees a channel, and if so, whether they can write in it.
fn open_to_everyone(config: &Config, channel: &Channel) -> Option<bool> {
    let needed = match channel.kind.as_str() {
        "category" => return None,
        "voice" => roles::VIEW_CHANNEL,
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
        let listed = config.channels.iter().filter(seen);
        let open = listed
            .filter_map(|channel| Some((channel.id.as_str(), open_to_everyone(config, channel)?)));
        Ok(Self {
            scope: ctx.store.scope,
            open: open.collect(),
        })
    }

    pub(super) fn wire<'b>(&self, ids: impl IntoIterator<Item = &'b String>) -> Vec<String> {
        let wire = |id| scoped_id(self.scope, "channel", id);
        ids.into_iter().map(|id| wire(id)).collect()
    }
}

impl Store<'_> {
    pub(super) fn onboarding(&self, session: &mut ClientSession) -> MongoResult<Option<Stored>> {
        let row = self.read(session, ONBOARDING, rows::key(self.scope))?;
        row.map(|row| stored(self.scope, &row)).transpose()
    }
}

/// What a member meets, or nothing while onboarding is off for them.
pub(super) fn asked(found: Option<&Stored>, view: &View<'_>) -> Option<Setup> {
    let setup = &found?.setup;
    let seen = setup.seen(view);
    if !setup.enabled || !seen.enough(view) {
        return None;
    }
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
