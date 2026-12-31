//! The rules of automatic moderation: words and mentions that a community does
//! not want, as in Discord. This file keeps them and says who may change them.
use super::{
    audit_changes::{field, Pair},
    audit_log::{Action, Change},
    change_request::Request,
    community_settings::ManageCommunity,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    word_filter::pattern,
    Failure, Reply, MAX_GENERATION,
};
use crate::{
    changed,
    display::{displayable, MAX_NAME},
    Store,
};
use intercord_storage::admission::Scope;
use mongodb::{
    bson::{doc, from_document, to_bson, to_document, Document},
    error::Result as MongoResult,
    sync::ClientSession,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::collections::BTreeSet;

const RULES: &str = "automod_rules";
pub(super) const EVENT: &str = "automod_changed";
/// Discord's numbers for what a rule looks at.
const WORDS: i32 = 1;
const MENTIONS: i32 = 5;
const MAX_WORD_RULES: usize = 6;
const MAX_MENTION_RULES: usize = 1;
const MAX_WORDS: usize = 100;
const MAX_WORD_CHARS: usize = 60;
const MAX_MENTIONS: i32 = 50;
const MAX_EXEMPT_ROLES: usize = 20;
const MAX_EXEMPT_CHANNELS: usize = 50;
const MAX_MESSAGE: usize = 150;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<AutomodRules>(), member::<AutomodSave>()],
    collections: &[optional(RULES, read::automod_rules)],
};

/// The names are Discord's. Every rule asks to block the text.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Rule {
    id: String,
    name: String,
    enabled: bool,
    trigger_type: i32,
    keyword_filter: Vec<String>,
    allow_list: Vec<String>,
    /// Only a rule about mentions has it, and such a rule has no words.
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    mention_total_limit: Option<i32>,
    exempt_roles: Vec<String>,
    exempt_channels: Vec<String>,
    /// What the author reads when their text is refused.
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    custom_message: Option<String>,
}

/// The community's row.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    #[serde(rename = "_id")]
    id: Document,
    revision: i64,
    rules: Vec<Rule>,
}

/// Without a row there are none.
#[derive(Default)]
pub(super) struct Rules {
    pub(super) revision: i64,
    rules: Vec<Rule>,
}

impl Rule {
    fn valid(&self) -> bool {
        let words = |list: &[String]| {
            list.len() <= MAX_WORDS
                && list.iter().all(|word| {
                    word.chars().count() <= MAX_WORD_CHARS
                        && !word.chars().any(char::is_control)
                        && pattern(word).is_some()
                })
        };
        let ids = |list: &[String], max| list.len() <= max && list.iter().all(|id| valid_id(id));
        let fits = match (self.trigger_type, self.mention_total_limit) {
            (WORDS, None) => !self.keyword_filter.is_empty(),
            (MENTIONS, Some(limit)) => {
                (1..=MAX_MENTIONS).contains(&limit)
                    && self.keyword_filter.is_empty()
                    && self.allow_list.is_empty()
            }
            _ => false,
        };
        fits
            && valid_id(&self.id)
            && displayable(&self.name, MAX_NAME)
            && words(&self.keyword_filter)
            && words(&self.allow_list)
            && ids(&self.exempt_roles, MAX_EXEMPT_ROLES)
            // Nobody is given this role, so naming it would exempt nobody.
            && !self.exempt_roles.iter().any(|id| id == "everyone")
            && ids(&self.exempt_channels, MAX_EXEMPT_CHANNELS)
            && self
                .custom_message
                .as_deref()
                .is_none_or(|text| displayable(text, MAX_MESSAGE))
    }

    fn changes(pair: Pair<'_, Self>) -> Vec<Change> {
        let mut changes: Vec<_> = [
            field("name", pair, |rule| Some(rule.name.clone())),
            field("enabled", pair, |rule| Some(rule.enabled)),
            field("trigger_type", pair, |rule| {
                Some(i64::from(rule.trigger_type))
            }),
            field("mention_total_limit", pair, |rule| {
                rule.mention_total_limit.map(i64::from)
            }),
            field("custom_message", pair, |rule| rule.custom_message.clone()),
        ]
        .into_iter()
        .flatten()
        .collect();
        // As in Discord, a list says what was added and removed.
        type List = fn(&Rule) -> &Vec<String>;
        let lists: [(&str, List); 4] = [
            ("keyword_filter", |rule| &rule.keyword_filter),
            ("allow_list", |rule| &rule.allow_list),
            ("exempt_roles", |rule| &rule.exempt_roles),
            ("exempt_channels", |rule| &rule.exempt_channels),
        ];
        for (name, list) in lists {
            let [old, new] = [pair.0, pair.1]
                .map(|rule| rule.into_iter().flat_map(list).collect::<BTreeSet<_>>());
            for (key, from, to) in [("add", &new, &old), ("remove", &old, &new)] {
                let found: Vec<_> = from.difference(to).map(|one| one.as_str()).collect();
                if !found.is_empty() {
                    let found = Some(found.join(", "));
                    changes.push(Change::new(&format!("${key}_{name}"), None, found));
                }
            }
        }
        changes
    }
}

fn valid(rules: &[Rule]) -> bool {
    let of = |kind| {
        rules
            .iter()
            .filter(|rule| rule.trigger_type == kind)
            .count()
    };
    let ids: BTreeSet<_> = rules.iter().map(|rule| &rule.id).collect();
    of(WORDS) <= MAX_WORD_RULES
        && of(MENTIONS) <= MAX_MENTION_RULES
        && ids.len() == rules.len()
        && rules.iter().all(Rule::valid)
}

/// For the worker and for `--verify`.
pub(super) fn stored(scope: Scope, stored: &Document) -> MongoResult<Rules> {
    let row: Row = from_document(stored.clone()).map_err(|_| corrupt())?;
    // Written again, it must be the same. That refuses other types.
    let same = to_document(&row).map_err(|_| corrupt())?.iter().eq(stored)
        && row.id.iter().eq(&rows::key(scope));
    if !same || !(1..=MAX_GENERATION).contains(&row.revision) || !valid(&row.rules) {
        return Err(corrupt());
    }
    Ok(Rules {
        revision: row.revision,
        rules: row.rules,
    })
}

impl Store<'_> {
    fn automod_rules(&self, session: &mut ClientSession) -> MongoResult<Rules> {
        let row = self.read(session, RULES, rows::key(self.scope))?;
        row.map_or_else(|| Ok(Rules::default()), |row| stored(self.scope, &row))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AutomodRules {
    session: Digest,
}

request!(AutomodRules, "automod_rules", optional: [], example: { "session": "b".repeat(64) });

/// All rules of the community, in place of those that were read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct AutomodSave {
    session: Digest,
    /// The revision that the rules were read at.
    revision: i64,
    rules: Vec<Rule>,
    request_id: String,
}

request!(
    AutomodSave,
    "automod_save",
    optional: ["rules.custom_message", "rules.mention_total_limit"],
    example: { "session": "b".repeat(64), "revision": 0, "request_id": "req-1", "rules": [
        { "id": "words", "name": "Words", "enabled": true, "trigger_type": 1,
            "keyword_filter": ["bad*"], "allow_list": ["badminton"], "exempt_roles": [],
            "exempt_channels": [], "custom_message": "Be kind." },
        { "id": "mentions", "name": "Mentions", "enabled": true, "trigger_type": 5,
            "keyword_filter": [], "allow_list": [], "mention_total_limit": 5,
            "exempt_roles": [], "exempt_channels": [] }] }
);

impl MemberCommand for AutomodRules {
    type Input = ();
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, ()), Failure> {
        Ok((self.session, ()))
    }

    fn policy((): &()) -> ManageCommunity {
        ManageCommunity
    }

    fn run((): &(), ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let rules = ctx.store.automod_rules(ctx.session)?;
        Ok(Ok(
            json!({"ok": true, "revision": rules.revision, "rules": rules.rules}),
        ))
    }
}

impl MemberCommand for AutomodSave {
    type Input = Self;
    type Policy = ManageCommunity;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !(0..MAX_GENERATION).contains(&self.revision)
            || !valid_id(&self.request_id)
            || !valid(&self.rules)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageCommunity {
        ManageCommunity
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let saved =
            |revision: i64, retry| json!({"ok": true, "revision": revision, "retry": retry});
        let intent = json!([input.revision, input.rules]);
        let request = Request::new(&input.request_id, EVENT, "saved", &intent);
        if let Some(reply) = request.completed(ctx, |row| {
            Ok(saved(row.get_i64("revision").map_err(|_| corrupt())?, true))
        })? {
            return Ok(reply);
        }
        let before = ctx.store.automod_rules(ctx.session)?;
        if before.revision != input.revision {
            return Ok(Err(Failure::Conflict));
        }
        let entries = entries(&before.rules, &input.rules);
        if entries.is_empty() {
            return Ok(Ok(saved(input.revision, false)));
        }
        if let Err(failure) = request.check_limit(ctx)? {
            return Ok(Err(failure));
        }
        // A role change or a transfer writes the same row, so a right that is taken
        // away meanwhile stops the save.
        ctx.store.departure_fence(ctx.session)?;
        let revision = input.revision + 1;
        let rules = to_bson(&input.rules).map_err(|_| corrupt())?;
        let row = doc! { "_id": rows::key(ctx.store.scope), "revision": revision, "rules": rules };
        let collection = ctx.store.db.collection::<Document>(RULES);
        if input.revision == 0 {
            collection
                .insert_one(row)
                .session(&mut *ctx.session)
                .run()?;
        } else {
            let read = doc! { "_id": rows::key(ctx.store.scope), "revision": input.revision };
            let replaced = collection.replace_one(read, row);
            changed(replaced.session(&mut *ctx.session).run()?)?;
        }
        request.record(ctx, doc! { "revision": revision })?;
        for entry in entries {
            ctx.store
                .log_changes(ctx.session, &ctx.actor.member, entry)?;
        }
        Ok(Ok(saved(revision, false)))
    }
}

/// One entry for each rule that is new, different or gone. The order of rules
/// and words means nothing, so it is no change.
fn entries(old: &[Rule], new: &[Rule]) -> Vec<(Action, Option<String>, Vec<Change>)> {
    let gone = old
        .iter()
        .filter(|rule| !new.iter().any(|kept| kept.id == rule.id))
        .map(|rule| (Action::AutomodDelete, rule, (Some(rule), None)));
    let rest = new.iter().map(
        |rule| match old.iter().find(|before| before.id == rule.id) {
            Some(before) => (Action::AutomodUpdate, rule, (Some(before), Some(rule))),
            None => (Action::AutomodCreate, rule, (None, Some(rule))),
        },
    );
    gone.chain(rest)
        .map(|(action, rule, pair)| (action, Some(rule.id.clone()), Rule::changes(pair)))
        .filter(|(_, _, changes)| !changes.is_empty())
        .collect()
}
