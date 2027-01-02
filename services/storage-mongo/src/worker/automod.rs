//! Automatic moderation: a community's own rules about words and mentions, as
//! in Discord. A text that breaks one is refused and stored nowhere.
//!
//! Every command that stores a member's text asks `Store::automod` in its
//! transaction, after its receipt and limits and before its first write. A save
//! of the rules moves the same counter as those writes, so a text that meets a
//! save is checked again under the new rules.
use super::{
    audit_changes::{field, Pair},
    audit_log::{Action, Change, Entry},
    change_request::Request,
    community_settings::ManageCommunity,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    mentions::Named,
    rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    word_filter::{fold, pattern, WordFilter},
    Failure, Reply, MAX_GENERATION,
};
use crate::{
    attempt::Attempt,
    changed,
    display::{displayable, MAX_NAME},
    Store, StoreError,
};
use intercord_storage::{admission::Scope, roles};
use mongodb::{
    bson::{doc, from_document, to_bson, to_document, DateTime, Document, RawDocumentBuf},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    collections::BTreeSet,
    sync::{Arc, Mutex},
};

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

/// The names are Discord's. Every rule blocks the text.
#[derive(Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Rule {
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
pub(crate) struct Rules {
    pub(super) revision: i64,
    rules: Vec<Rule>,
    /// What finds the words of each rule.
    filters: Vec<WordFilter>,
}

/// The last row that was read and its rules, so that a post need not prepare
/// them again. Compared by its bytes, because a restore can turn a revision back.
pub(crate) type Cache = Arc<Mutex<Option<(RawDocumentBuf, Arc<Rules>)>>>;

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

/// For the worker and for `--verify`. Any other row refuses every text.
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
        filters: row
            .rules
            .iter()
            .map(|rule| WordFilter::new(&rule.keyword_filter, &rule.allow_list))
            .collect(),
        rules: row.rules,
    })
}

impl Rules {
    /// The rules that the texts break in this channel.
    fn broken(&self, channel: &str, texts: &[&str]) -> Vec<&Rule> {
        let asked =
            |rule: &Rule| rule.enabled && !rule.exempt_channels.iter().any(|id| id == channel);
        if !self.rules.iter().any(asked) {
            return vec![];
        }
        let folded: Vec<_> = texts.iter().map(|text| fold(text)).collect();
        let mentioned = Named::new(texts).count();
        let broken = self
            .rules
            .iter()
            .zip(&self.filters)
            .filter(|(rule, filter)| {
                asked(rule)
                    && match rule.mention_total_limit {
                        Some(limit) => mentioned > limit as usize,
                        None => folded.iter().any(|text| filter.hits(text)),
                    }
            });
        broken.map(|(rule, _)| rule).collect()
    }
}

impl Store<'_> {
    fn automod_rules(&self, session: &mut ClientSession) -> MongoResult<Arc<Rules>> {
        let found = self
            .db
            .collection::<RawDocumentBuf>(RULES)
            .find_one(doc! { "_id": rows::key(self.scope) })
            .session(session)
            .run()?;
        let Some(row) = found else {
            return Ok(Arc::default());
        };
        if let Some((last, rules)) = &*self.automod.lock().unwrap() {
            if *last == row {
                return Ok(rules.clone());
            }
        }
        let document = Document::try_from(&*row).map_err(|_| corrupt())?;
        let rules = Arc::new(stored(self.scope, &document)?);
        *self.automod.lock().unwrap() = Some((row, rules.clone()));
        Ok(rules)
    }

    /// Whether to refuse the texts that a member wants to store in a channel.
    /// The caller must answer with the refusal at once and write nothing else:
    /// this has written the entry in the audit log and counted the attempt, and
    /// both are saved with the refusal.
    pub(super) fn automod(
        &self,
        session: &mut ClientSession,
        author: (&str, i64),
        channel: &str,
        texts: &[&str],
    ) -> MongoResult<Option<Failure>> {
        let rules = self.automod_rules(session)?;
        let broken = rules.broken(channel, texts);
        if broken.is_empty() {
            return Ok(None);
        }
        // As in Discord, whoever may change the rules is above them. A bot never
        // may, whatever its roles say.
        let config = self.roles(session)?;
        let (owner, generation) = self.ownership_binding(session)?;
        if roles::holds(&config, author, (&owner, generation), roles::MANAGE_GUILD)
            && !self.is_bot(session, author.0)?
        {
            return Ok(None);
        }
        let held = config
            .assignments
            .iter()
            .find(|row| (&*row.member, row.generation) == author)
            .map_or(&[][..], |row| &row.role_ids);
        let exempt = |rule: &Rule| rule.exempt_roles.iter().any(|role| held.contains(role));
        let Some(rule) = broken.into_iter().find(|rule| !exempt(rule)) else {
            return Ok(None);
        };
        // An earlier run of this command may have saved its entry already.
        if self
            .attempt
            .as_ref()
            .is_some_and(Attempt::may_have_committed)
        {
            return Err(Error::custom(StoreError::CommitUnknown));
        }
        // They share the ten changes in ten seconds, so nobody can fill the log.
        let now = DateTime::now();
        if let Some(limit) = self.changes_limited(session, channel, author.0, now)? {
            return Ok(Some(Failure::RateLimited(limit)));
        }
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! { "next": 1_i64 })?;
        self.count_change(session, channel, author.0, now)?;
        let entry = Entry {
            action: Action::AutomodBlock,
            actor: None,
            target: Some(author.0),
            channel: Some(channel),
            reason: Some(&rule.name),
            count: None,
            changes: vec![],
        };
        self.log(session, entry)?;
        Ok(Some(Failure::Blocked(rule.custom_message.clone())))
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

#[cfg(test)]
mod tests {
    use super::super::dispatch::commands;

    /// Fields that hold an ID, a number, a choice or a file.
    const NO_TEXT: &str = "added_channel_ids default_channel_ids enabled mode onboarding_responses onboarding_revision removed_channel_ids show_all_channels \
        accept action actor after allowed_mentions archived assignments attachment attachments auto_archive \
        author banner before bot bots bucket channel color contentType current cursor data digest direct discord_id \
        duration_seconds emoji event expires generation generations give guild hoist hours interested invitable invite known limit locked marks \
        max_age max_uses member mentionAuthor mentions message messages multiple next nonce parent permissions pinned post present private profiles \
        proof reacted replyTo request_id revision role roleIcons roleIds scoped seat seats session sessions since sort status sticker stickers streamRights \
        tag tags target target_generation thread threadRights type user visibility webhook with";
    /// The port test `every_way_to_write_refuses_a_text_and_keeps_nothing_of_it`
    /// sends each of these.
    const CHECKED: &[&str] = &[
        "discord_post.content",
        "forum_post.content",
        "forum_post.title",
        "forum_reply.content",
        "message_edit.content",
        "poll_create.answers",
        "poll_create.question",
        "post.content",
    ];
    /// Discord's rules speak of the content of messages. These are something else:
    /// names of files, numbers of answers, what moderators and organizers of events name and write, what a linked site says about itself, what a search looks for,
    /// and the names that a person has at Discord.
    const NOT_CHECKED: &str =
        "apply_timeout.reason attachment_upload.filename automod_save.rules ban.reason banner_set.from banner_set.image banner_set.source bot_create.channels bot_create.name \
        create_channel.forum create_channel.name delete_channel.name embed_picture.hash embed_set.description embed_set.image embed_set.site embed_set.title embed_set.url emoji_add.name emoji_rename.from emoji_rename.name event_create.details event_update.details forum_post.source icon_set.from icon_set.image icon_set.source join.profile kick.reason \
        message_window.from move_channel.from move_channel.to onboarding_set.prompts poll_vote.answers remove_timeout.reason replace_channels.channels \
        replace_roles.channels replace_roles.roles resume.profile role_create.name role_icon_set.from role_icon_set.image role_icon_set.source role_move.from \
        role_move.to role_update.from role_update.to search.content sticker_add.words sticker_update.from sticker_update.words \
        sync_channel_permissions.from unban.reason update_channel.changes \
        update_channel_permissions.changes update_settings.description update_settings.from \
        update_settings.name webhook_create.name webhook_update.changes";

    /// A new field fails here until it is in one of the lists.
    #[test]
    fn every_field_with_text_is_checked_or_named_here() {
        let mut found = vec![];
        for command in commands() {
            let example = (command.example)();
            let fields = example.as_object().unwrap().keys();
            for field in fields.filter(|field| *field != "op") {
                if !NO_TEXT.split_whitespace().any(|name| name == field) {
                    found.push(format!("{}.{field}", command.op));
                }
            }
        }
        found.sort_unstable();
        let mut named: Vec<_> = NOT_CHECKED
            .split_whitespace()
            .chain(CHECKED.iter().copied())
            .collect();
        named.sort_unstable();
        assert_eq!(found, named);
    }
}
