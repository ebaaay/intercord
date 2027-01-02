//! Whom a message in a text or announcement channel mentions.
//!
//! A text names a member as `<@1>`, a role as `<@&1>` and all members as
//! `@everyone`, with the IDs that the Discord-shaped API uses. Whoever may post
//! may mention a member. Roles and `@everyone` need `MENTION_EVERYONE`. Without
//! it the text stays as it is and mentions nobody. A reply can mention the
//! author it answers. All of this is as in Discord.
//!
//! `message_mentions` has one row for each message that mentions somebody, and
//! `@everyone` is one target in it, however many members there are. Members who
//! cannot read the channel are stored too: to leave them out would tell the
//! writer about their rights. Whoever counts or announces mentions has to ask
//! for the rights of that moment.
use super::{
    chat::{exact_key, field, timestamp, Message},
    chat_commands::TextGrant,
    corrupt,
    dispatch::{Context, Feature},
    pairwise,
    schema::{Collection, Index, Kind},
    verify::survey::read,
    wire_ids::scoped_id,
    ClientSession, DateTime, Document, Layout, MongoResult, Store,
};
use crate::{rows, valid_discord_id};
use intercord_storage::{
    admission::Member,
    roles::{self, Config},
};
use mongodb::bson::{doc, Bson};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const MENTIONS: &str = "message_mentions";
pub(super) const STEP: &str = "message-mentions";
pub(super) const EVERYONE: &str = "everyone";
pub(super) const ROLE: &str = "role:";
/// IDs in each list of `allowed_mentions`, as in Discord.
const MAX_ALLOWED: usize = 100;

pub(super) const FEATURE: Feature = Feature {
    commands: &[],
    collections: &[Collection {
        name: MENTIONS,
        required: false,
        saved: true,
        // Finds the messages that mention one member, their roles or everyone.
        indexes: &[Index {
            keys: &[
                ("_id.origin", 1),
                ("_id.community", 1),
                ("targets", 1),
                ("_id.channel", 1),
                ("_id.seq", 1),
            ],
            kind: Kind::Plain,
            required: false,
        }],
        check: read::message_mentions,
    }],
};

/// Whom texts name, whether or not they exist or the writer may mention them.
#[derive(Default)]
pub(super) struct Named<'a> {
    members: BTreeSet<&'a str>,
    roles: BTreeSet<&'a str>,
    everyone: bool,
}

impl<'a> Named<'a> {
    pub(super) fn new(texts: &[&'a str]) -> Self {
        let mut named = Self::default();
        for part in texts.iter().flat_map(|text| outside_code(text)) {
            named.everyone |= part.contains("@everyone");
            for part in part.split("<@").skip(1) {
                let Some((id, _)) = part.split_once('>') else {
                    continue;
                };
                let (list, id) = match id.strip_prefix('&') {
                    Some(id) => (&mut named.roles, id),
                    // `<@!1>` is an older form of `<@1>`.
                    None => (&mut named.members, id.strip_prefix('!').unwrap_or(id)),
                };
                if !id.is_empty() && id.bytes().all(|b| b.is_ascii_digit()) {
                    list.insert(id);
                }
            }
        }
        named
    }

    /// How many different members and roles, as automatic moderation counts them.
    pub(super) fn count(&self) -> usize {
        self.members.len() + self.roles.len()
    }
}

/// The parts of a text that are not in `code` or a block of it. As many
/// backticks as began it end it, and three or more end a block. Without an end
/// they are only characters, and so is one after a backslash.
pub(super) fn outside_code(text: &str) -> Vec<&str> {
    let bytes = text.as_bytes();
    let ticks = |at: usize| bytes[at..].iter().take_while(|b| **b == b'`').count();
    let (mut parts, mut start, mut at) = (Vec::new(), 0, 0);
    while at < bytes.len() {
        match bytes[at] {
            b'\\' => at += 2,
            b'`' => {
                let opening = ticks(at);
                let mut next = at + opening;
                let end = loop {
                    let Some(found) = text[next..].find('`') else {
                        break None;
                    };
                    let closing = ticks(next + found);
                    next += found + closing;
                    if closing == opening || closing.min(opening) >= 3 {
                        break Some(next);
                    }
                };
                if let Some(end) = end {
                    parts.push(&text[start..at]);
                    start = end;
                }
                at = end.unwrap_or(at + opening);
            }
            _ => at += 1,
        }
    }
    parts.push(&text[start..]);
    parts
}

/// Whether a member may mention roles and everyone in a channel. The member
/// directory shows this, so it must say what the commands do.
pub(super) fn may_mention_all(
    config: &Config,
    member: (&str, i64),
    owner: &str,
    channel: &str,
) -> MongoResult<bool> {
    let (member, owner) = (Some(member), Some(owner));
    let bits = roles::channel_bits(config, member, owner, channel).map_err(|_| corrupt())?;
    // Whoever may not post there cannot edit such a mention in either.
    Ok(bits & roles::MENTION_EVERYONE != 0
        && roles::can_post(config, member, owner, channel).map_err(|_| corrupt())?)
}

/// Whom a text may mention at most, in the form of Discord's `allowed_mentions`.
/// It gives nobody a right. Without it a text mentions all whom it names.
#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Allowed {
    /// All of a kind. Missing is the same as none.
    parse: Option<BTreeSet<AllOf>>,
    /// These alone, by the IDs that a text has. Whoever is not in the text is
    /// not mentioned either.
    users: Option<BTreeSet<String>>,
    roles: Option<BTreeSet<String>>,
    /// Whether a reply mentions the author whom it answers.
    replied_user: Option<bool>,
}

#[derive(Clone, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "lowercase")]
enum AllOf {
    Users,
    Roles,
    Everyone,
}

impl Allowed {
    /// As in Discord, a list cannot stand beside all of its kind, unless it is empty.
    pub(super) fn is_valid(&self) -> bool {
        [(AllOf::Users, &self.users), (AllOf::Roles, &self.roles)]
            .iter()
            .all(|(kind, ids)| {
                ids.as_ref().is_none_or(|ids| {
                    ids.len() <= MAX_ALLOWED
                        && ids.iter().all(|id| valid_discord_id(id))
                        && (ids.is_empty() || !self.all_of(kind))
                })
            })
    }

    pub(super) fn answered(&self) -> bool {
        self.replied_user == Some(true)
    }

    fn all_of(&self, kind: &AllOf) -> bool {
        self.parse.as_ref().is_some_and(|all| all.contains(kind))
    }

    /// Leave out of a text's names whom it may not mention.
    fn limit(&self, named: &mut Named<'_>) {
        named.everyone &= self.all_of(&AllOf::Everyone);
        for (kind, names, ids) in [
            (AllOf::Users, &mut named.members, &self.users),
            (AllOf::Roles, &mut named.roles, &self.roles),
        ] {
            if !self.all_of(&kind) {
                names.retain(|name| ids.as_ref().is_some_and(|ids| ids.contains(*name)));
            }
        }
    }
}

/// What decides whom a writer mentions.
#[derive(Clone, Copy)]
pub(super) struct Writer<'a> {
    config: &'a Config,
    /// Whether they may mention roles and everyone in this channel.
    all: bool,
    /// What they asked for with this text.
    allowed: Option<&'a Allowed>,
}

impl<'a> Writer<'a> {
    pub(super) fn new(
        ctx: &Context<'_>,
        granted: &'a TextGrant,
        channel: &str,
    ) -> MongoResult<Self> {
        let config = &granted.config;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let all = may_mention_all(config, actor, &granted.owner, channel)?;
        Ok(Self {
            config,
            all,
            allowed: None,
        })
    }

    pub(super) fn only(self, allowed: Option<&'a Allowed>) -> Self {
        Self { allowed, ..self }
    }
}

/// A row. A target is `everyone`, a member or `role:` and the role's own ID.
#[derive(Default)]
pub(super) struct Mentioned {
    pub(super) author: String,
    /// From the post, and still mentioned. Only these are counted and announced.
    pub(super) targets: BTreeSet<String>,
    /// An edit added them, which notifies nobody.
    pub(super) added: BTreeSet<String>,
    /// The target that the reply mentions, which no edit changes.
    pub(super) reply: Option<String>,
    /// The edit that this row belongs to. If the message has another one, a
    /// worker from before mentions changed the text.
    pub(super) edited: Option<DateTime>,
}

/// The mentions of a message as the reader of a page gets them.
#[derive(Default, PartialEq, Serialize)]
pub(super) struct Mentions {
    pub(super) everyone: bool,
    pub(super) members: Vec<String>,
    pub(super) roles: Vec<String>,
}

fn targets(row: &Document, name: &str) -> MongoResult<BTreeSet<String>> {
    let listed = row.get_array(name).map_err(|_| corrupt())?;
    let found: BTreeSet<_> = listed
        .iter()
        .filter_map(Bson::as_str)
        .filter(|target| {
            let role = target.strip_prefix(ROLE);
            *target == EVERYONE || pairwise(target) || role.is_some_and(super::valid_id)
        })
        .map(str::to_owned)
        .collect();
    if found.len() != listed.len() {
        return Err(corrupt());
    }
    Ok(found)
}

impl Layout<'_> {
    pub(super) fn mentioned(&self, row: &Document, channel: &str) -> MongoResult<(i64, Mentioned)> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let seq = key.get_i64("seq").map_err(|_| corrupt())?;
        exact_key(row, self.message_key(channel, seq))?;
        let text = |name| field(row, name).map(str::to_owned);
        let has = |name| row.contains_key(name);
        let edited = has("edited").then(|| row.get_datetime("edited").copied());
        let mentioned = Mentioned {
            author: text("author")?,
            targets: targets(row, "targets")?,
            added: match has("added") {
                true => targets(row, "added")?,
                false => BTreeSet::new(),
            },
            reply: has("reply").then(|| text("reply")).transpose()?,
            edited: edited.transpose().map_err(|_| corrupt())?,
        };
        let optional = ["added", "reply", "edited"].map(has);
        if row.len() != 3 + optional.iter().filter(|has| **has).count()
            || seq <= 0
            || !pairwise(&mentioned.author)
            || (mentioned.targets.is_empty() && mentioned.added.is_empty())
            || has("added") == mentioned.added.is_empty()
            || (has("added") && !has("edited"))
            || !mentioned.targets.is_disjoint(&mentioned.added)
            || (mentioned.reply.as_ref())
                .is_some_and(|reply| !pairwise(reply) || !mentioned.targets.contains(reply))
        {
            return Err(corrupt());
        }
        Ok((seq, mentioned))
    }

    fn mention_row(&self, channel: &str, seq: i64, mentioned: Mentioned) -> Document {
        let list = |targets: BTreeSet<String>| targets.into_iter().collect::<Vec<_>>();
        let mut row = doc! {"_id":self.message_key(channel, seq), "author":mentioned.author,
        "targets":list(mentioned.targets)};
        if !mentioned.added.is_empty() {
            row.insert("added", list(mentioned.added));
        }
        if let Some(reply) = mentioned.reply {
            row.insert("reply", reply);
        }
        if let Some(edited) = mentioned.edited {
            row.insert("edited", edited);
        }
        row
    }
}

impl Store<'_> {
    /// In the transaction that writes the message. `answered` is the author that
    /// a reply mentions.
    pub(super) fn mention(
        &self,
        session: &mut ClientSession,
        (channel, seq): (&str, i64),
        message: &Message,
        writer: Writer<'_>,
        answered: Option<String>,
    ) -> MongoResult<()> {
        let mut targets = self.resolve(session, &message.content, writer)?;
        let answered = answered.filter(|answered| *answered != message.author_id);
        let reply = match answered {
            Some(answered) => {
                let asked = BTreeSet::from([answered]);
                self.active_among(session, &asked)?.pop_first()
            }
            None => None,
        };
        targets.extend(reply.clone());
        if targets.is_empty() {
            return Ok(());
        }
        let mentioned = Mentioned {
            author: message.author_id.clone(),
            targets,
            reply,
            ..Mentioned::default()
        };
        self.db
            .collection::<Document>(MENTIONS)
            .insert_one(self.mention_row(channel, seq, mentioned))
            .session(session)
            .run()?;
        Ok(())
    }

    /// Work the mentions out again for an edited text, in its transaction.
    pub(super) fn mention_again(
        &self,
        session: &mut ClientSession,
        (channel, seq): (&str, i64),
        message: &Message,
        writer: Writer<'_>,
        edited: DateTime,
    ) -> MongoResult<()> {
        let mut named = self.resolve(session, &message.content, writer)?;
        let key = self.message_key(channel, seq);
        let before = match self.read(session, MENTIONS, key.clone())? {
            Some(row) => Some(self.mentioned(&row, channel)?.1),
            None if named.is_empty() => return Ok(()),
            None => None,
        };
        let before = before.unwrap_or_default();
        named.extend(before.reply.clone());
        if named.is_empty() {
            return self.drop_mentions(session, channel, seq);
        }
        let (targets, added) = named
            .into_iter()
            .partition(|target| before.targets.contains(target));
        let mentioned = Mentioned {
            author: message.author_id.clone(),
            targets,
            added,
            reply: before.reply,
            edited: Some(edited),
        };
        self.db
            .collection::<Document>(MENTIONS)
            .replace_one(doc! {"_id":key}, self.mention_row(channel, seq, mentioned))
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    /// In the transaction that deletes the message.
    pub(super) fn drop_mentions(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(MENTIONS)
            .delete_one(doc! {"_id":self.message_key(channel, seq)})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Say for each message whom it mentions. Members who left and deleted roles
    /// are left out, so that the reader's directory has all that are named.
    pub(super) fn add_mentions(
        &self,
        session: &mut ClientSession,
        channel: &str,
        config: &Config,
        messages: Vec<(i64, &mut Message)>,
    ) -> MongoResult<()> {
        if messages.is_empty() {
            return Ok(());
        }
        let keys = messages.iter();
        let keys: Vec<_> = keys
            .map(|(seq, _)| self.message_key(channel, *seq))
            .collect();
        let mut cursor = self
            .db
            .collection::<Document>(MENTIONS)
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let rows = cursor.iter(session);
        let rows: BTreeMap<_, _> = rows
            .map(|row| self.mentioned(&row?, channel))
            .collect::<MongoResult<_>>()?;
        let mut shown = Vec::new();
        for (seq, message) in messages {
            let Some(row) = rows.get(&seq) else {
                continue;
            };
            let current = row.edited.map(timestamp).transpose()? == message.edited_at;
            let named: Vec<_> = match current {
                true => row.targets.iter().chain(&row.added).collect(),
                // The names may no longer be in the text.
                false => row.reply.iter().collect(),
            };
            shown.push((message, named));
        }
        let members = shown.iter().flat_map(|(_, named)| named);
        let members = members.filter(|target| pairwise(target));
        let members = members.map(|member| (*member).clone()).collect();
        let active = self.active_among(session, &members)?;
        for (message, named) in shown {
            let mut mentions = Mentions::default();
            for target in named {
                if let Some(role) = target.strip_prefix(ROLE) {
                    if config.roles.iter().any(|entry| entry.id == role) {
                        mentions.roles.push(role.to_owned());
                    }
                } else if target == EVERYONE {
                    mentions.everyone = true;
                } else if active.contains(target) {
                    mentions.members.push(target.clone());
                }
            }
            mentions.members.sort_unstable();
            mentions.roles.sort_unstable();
            message.mentions = (mentions != Mentions::default()).then_some(mentions);
        }
        Ok(())
    }

    /// Whom a text mentions now. One that names nobody costs no query.
    fn resolve(
        &self,
        session: &mut ClientSession,
        content: &str,
        writer: Writer<'_>,
    ) -> MongoResult<BTreeSet<String>> {
        let mut named = Named::new(&[content]);
        if let Some(allowed) = writer.allowed {
            allowed.limit(&mut named);
        }
        let ids = named.members.iter().filter(|id| valid_discord_id(id));
        let ids: Vec<_> = ids.copied().collect();
        let mut found = BTreeSet::new();
        if !ids.is_empty() {
            let mut filter = self.scope_filter();
            // The index holds only strings, and the query must say so.
            filter.insert("discord_id", doc! {"$in":ids, "$type":"string"});
            found = self.active_where(session, filter)?;
        }
        if writer.all {
            found.extend(named.everyone.then(|| EVERYONE.to_owned()));
            if !named.roles.is_empty() {
                // `<@&1>` for the role of all members does nothing, as in Discord.
                let roles = writer.config.roles.iter().filter(|role| {
                    let id = scoped_id(self.scope, "role", &role.id);
                    role.id != EVERYONE && named.roles.contains(id.as_str())
                });
                found.extend(roles.map(|role| format!("{ROLE}{}", role.id)));
            }
        }
        Ok(found)
    }

    /// The members whom a text in a private thread names, and those of each role
    /// if the writer may mention roles.
    pub(super) fn mentioned_groups(
        &self,
        session: &mut ClientSession,
        config: &Config,
        content: &str,
        all: bool,
    ) -> MongoResult<Vec<BTreeSet<String>>> {
        let (mut alone, mut groups) = (Vec::new(), Vec::new());
        let writer = Writer {
            config,
            all,
            allowed: None,
        };
        for target in self.resolve(session, content, writer)? {
            if let Some(role) = target.strip_prefix(ROLE) {
                let holders = config.assignments.iter();
                let holders = holders.filter(|held| held.role_ids.iter().any(|id| id == role));
                groups.push(holders.map(|held| held.member.clone()).collect());
            } else if target != EVERYONE {
                alone.push(BTreeSet::from([target]));
            }
        }
        alone.append(&mut groups);
        Ok(alone)
    }

    pub(super) fn active_among(
        &self,
        session: &mut ClientSession,
        members: &BTreeSet<String>,
    ) -> MongoResult<BTreeSet<String>> {
        if members.is_empty() {
            return Ok(BTreeSet::new());
        }
        let scope = self.scope;
        let keys = members
            .iter()
            .map(|id| rows::member_key(Member { scope, id }));
        let keys: Vec<_> = keys.collect();
        self.active_where(session, doc! {"_id":{"$in":keys}})
    }

    fn active_where(
        &self,
        session: &mut ClientSession,
        mut filter: Document,
    ) -> MongoResult<BTreeSet<String>> {
        filter.insert("active", true);
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(filter)
            .session(&mut *session)
            .run()?;
        let mut found = BTreeSet::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let id = field(key, "member")?;
            let scope = self.scope;
            exact_key(&row, rows::member_key(Member { scope, id }))?;
            if !pairwise(id) {
                return Err(corrupt());
            }
            found.insert(id.to_owned());
        }
        Ok(found)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mentions_count_once_for_each_member_and_role() {
        let count = |texts: &[&str]| Named::new(texts).count();
        assert_eq!(count(&["<@1> <@!1> <@&1>", "<@1><@2>"]), 3);
        assert_eq!(count(&["<@> <@a> <@1 <#1> <@!> <@&> @1 <@-1> <@!&1>"]), 0);
        assert_eq!(count(&["@everyone @here"]), 0);
    }

    #[test]
    fn everyone_is_named_anywhere_in_a_text_and_here_is_not() {
        let everyone = |text| Named::new(&[text]).everyone;
        for (text, named) in [
            ("hi@everyone! é`", true),
            ("everyone @Everyone @here @every one `@everyone`", false),
        ] {
            assert_eq!(everyone(text), named, "{text}");
        }
    }

    #[test]
    fn code_names_nobody_and_ends_where_its_backticks_say() {
        for (text, count) in [
            ("`<@1>` <@2>", 1),
            ("é`é<@1>é`é<@2>", 1),
            ("``<@1>`<@2>``<@3>", 1),
            ("```\n<@1>`` `<@2>\n```<@3>", 1),
            ("```<@1>````<@2>", 1),
            // Without an end, or with one of another length, it is no code.
            ("`<@1>", 1),
            ("``<@1>`", 1),
            ("```<@1>``", 1),
            ("`` `<@1>` <@2>", 1),
            ("\\`<@1>`", 1),
            ("\\\\`<@1>`", 0),
            ("\\", 0),
            ("<`x`@1>", 0),
        ] {
            assert_eq!(Named::new(&[text]).count(), count, "{text}");
        }
    }
}
