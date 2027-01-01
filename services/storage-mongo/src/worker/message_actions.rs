//! Editing and deleting messages, and the history that shows it.
//!
//! The author edits and deletes their own messages, also where they may no
//! longer post. `MANAGE_MESSAGES` deletes the messages of others and never
//! edits them. Rank does not matter. All of this is as in Discord.
//!
//! A deleted message keeps its sequence number and creation and deletion times.
use super::{
    audit_log, changed,
    chat::{
        field, tagged_hash, valid_content, valid_post_content, Message, MessageId, Start, PAGE,
    },
    chat_commands::{TextChannel, TextGrant},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    mentions::Writer,
    message_changes::{Change, Changes, Marker},
    message_stickers::{stored_text, Sent},
    pins, polls, rows,
    schema::optional,
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    ClientSession, DateTime, Document, Failure, MongoResult, Reply, Store,
};
use intercord_storage::roles::{self, Action, Config};
use mongodb::bson::{doc, Bson};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::json;
use std::collections::BTreeSet;

pub(super) const DELETE_EVENT: &str = "message_deleted";
// Keep 1 KiB below MemberStore's 1 MiB limit for transport and cursor overhead.
pub(super) const PAGE_REPLY_BYTES: usize = 1023 * 1024;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<MessagePage>(),
        member::<MessageWindow>(),
        member::<MessageEdit>(),
        member::<MessageDelete>(),
        member::<ChannelRead>(),
    ],
    // Both start empty, and MongoDB creates them with the first edit or deletion.
    collections: &[
        optional("message_changes", read::message_changes),
        optional("message_limits", read::message_limits),
    ],
};

/// `history_page` with replies, edits and what changed since the last read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MessagePage {
    pub session: Digest,
    pub channel: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub before: Option<i64>,
    /// The last change the client knows. It learns all later ones.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub since: Option<Marker>,
    /// What else to say about each message. Older gateways refuse a page with
    /// fields they do not know, so they get only what they ask for.
    #[serde(default, deserialize_with = "extras")]
    pub with: BTreeSet<Extra>,
}

#[derive(Clone, Copy, Debug, Deserialize, PartialEq, Eq, PartialOrd, Ord)]
#[serde(rename_all = "snake_case")]
pub(super) enum Extra {
    Reactions,
    Pins,
    Mentions,
    Dimensions,
    Polls,
    Stickers,
    Threads,
    Embeds,
}

fn extras<'de, D: Deserializer<'de>>(input: D) -> Result<BTreeSet<Extra>, D::Error> {
    let named = Vec::<Extra>::deserialize(input)?;
    let extras: BTreeSet<_> = named.iter().copied().collect();
    if named.is_empty() || extras.len() != named.len() {
        return Err(D::Error::custom("invalid list of extras"));
    }
    Ok(extras)
}

request!(
    MessagePage,
    "message_page",
    optional: ["before", "since", "with"],
    example: { "session": "b".repeat(64), "channel": "general", "before": 50, "since": "0",
        "with": ["reactions", "pins", "mentions", "dimensions", "polls", "stickers", "threads", "embeds"] }
);

/// `message_page` from a place in the channel that is not its end, also towards
/// newer messages.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MessageWindow {
    pub session: Digest,
    pub channel: String,
    pub from: WindowFrom,
    pub limit: i64,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub since: Option<Marker>,
    #[serde(default, deserialize_with = "extras")]
    pub with: BTreeSet<Extra>,
}

#[derive(Clone, Copy, Deserialize)]
#[serde(rename_all = "snake_case")]
pub(super) enum WindowFrom {
    /// The message itself and as many on each side of it.
    Around(MessageId),
    /// The ones that follow this number, which may belong to a deleted message.
    After(i64),
}

request!(
    MessageWindow,
    "message_window",
    optional: ["since", "with"],
    example: { "session": "b".repeat(64), "channel": "general", "from": { "after": 1 }, "limit": 50,
        "since": "0", "with": ["reactions", "pins", "mentions", "polls", "stickers", "threads", "embeds"] }
);

/// What both commands ask for.
pub(super) struct PageRequest {
    channel: String,
    place: Place,
    limit: i64,
    since: Option<Marker>,
    with: BTreeSet<Extra>,
}

#[derive(Clone, Copy)]
enum Place {
    From(Start),
    Around(i64),
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MessageEdit {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub nonce: String,
    pub content: String,
    /// The caller knows stickers, and gets them with the edited message. Only
    /// then can a message with stickers lose its text.
    #[serde(default)]
    pub stickers: bool,
}

request!(
    MessageEdit,
    "message_edit",
    optional: ["stickers"],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1", "nonce": "n1",
        "content": "Hello", "stickers": true }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MessageDelete {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
    pub nonce: String,
}

request!(
    MessageDelete,
    "message_delete",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1", "nonce": "n1" }
);

/// Whether the member may read the channel now. The gateway asks before each
/// live notice about its messages. With `post` it asks whether they may also post
/// there, before it tells others that the member is typing.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelRead {
    pub session: Digest,
    pub channel: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub post: Option<bool>,
}

request!(
    ChannelRead,
    "channel_read",
    optional: ["post"],
    example: { "session": "b".repeat(64), "channel": "general", "post": true }
);

impl MemberCommand for ChannelRead {
    type Input = (String, bool);
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, (String, bool)), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, (self.channel, self.post == Some(true))))
    }

    fn policy((channel, post): &(String, bool)) -> TextChannel {
        if *post {
            TextChannel::post(channel)
        } else {
            TextChannel::read(channel)
        }
    }

    fn run(_: &(String, bool), _: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        Ok(Ok(json!({"ok":true})))
    }
}

impl MemberCommand for MessagePage {
    type Input = PageRequest;
    type Policy = TextChannel;
    /// Like `history`: the page is shown once, and the next one asks again.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, PageRequest), Failure> {
        if !valid_id(&self.channel) || self.before.is_some_and(|before| before <= 0) {
            return Err(Failure::Invalid);
        }
        let request = PageRequest {
            channel: self.channel,
            place: Place::From(self.before.map_or(Start::Newest, Start::Before)),
            limit: PAGE,
            since: self.since,
            with: self.with,
        };
        Ok((self.session, request))
    }

    fn policy(input: &PageRequest) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &PageRequest, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        let manages = manages(ctx, &granted, &input.channel)?;
        let reactions = input.with.contains(&Extra::Reactions);
        let can_pin = match input.with.contains(&Extra::Pins) {
            true => Some(pins::may_pin(ctx, &granted, &input.channel)?),
            false => None,
        };
        let can_poll = match input.with.contains(&Extra::Polls) {
            true => Some(polls::may_poll(ctx, &granted, &input.channel)?),
            false => None,
        };
        let viewer = Viewer {
            manages,
            member: &ctx.actor.member,
            can_poll,
            reactions,
            can_pin,
            mentions: input
                .with
                .contains(&Extra::Mentions)
                .then_some(&granted.config),
        };
        ctx.store.message_page(ctx.session, input, viewer)
    }
}

impl MemberCommand for MessageWindow {
    type Input = PageRequest;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, PageRequest), Failure> {
        let place = match self.from {
            WindowFrom::Around(MessageId(seq)) => Place::Around(seq),
            WindowFrom::After(seq) if seq > 0 => Place::From(Start::After(seq)),
            WindowFrom::After(_) => return Err(Failure::Invalid),
        };
        if !valid_id(&self.channel) || !(1..=PAGE).contains(&self.limit) {
            return Err(Failure::Invalid);
        }
        let request = PageRequest {
            channel: self.channel,
            place,
            limit: self.limit,
            since: self.since,
            with: self.with,
        };
        Ok((self.session, request))
    }

    fn policy(input: &PageRequest) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &PageRequest, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        MessagePage::run(input, ctx, granted)
    }
}

impl MemberCommand for MessageEdit {
    type Input = Self;
    type Policy = TextChannel;
    /// A kick, timeout or role change whose commit is still open holds the
    /// counter that this write moves too. So one of them runs again and sees the
    /// other, whichever comes first.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel)
            || !valid_id(&self.nonce)
            || !(self.content.is_empty() || valid_content(&self.content))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let writer = Writer::new(ctx, &granted, &input.channel)?;
        ctx.store.edit(ctx.session, input, actor, writer)
    }
}

impl MemberCommand for MessageDelete {
    type Input = Self;
    type Policy = TextChannel;
    /// As for an edit.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    /// Their own messages only, as in Discord. `manages` is false then.
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || !valid_id(&self.nonce) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        let manages = manages(ctx, &granted, &input.channel)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        ctx.store.delete(ctx.session, input, actor, manages)
    }
}

pub(super) fn edit_hash(seq: i64, content: &str) -> MongoResult<String> {
    tagged_hash(2, &(seq, content))
}

/// Who reads a page.
struct Viewer<'a> {
    manages: bool,
    /// The member whose own reactions and votes to mark.
    member: &'a str,
    reactions: bool,
    /// Whether they may start a poll, if the page shows polls.
    can_poll: Option<bool>,
    /// Whether they may pin, if the page shows what is pinned.
    can_pin: Option<bool>,
    /// The roles that exist, if the page shows who is mentioned.
    mentions: Option<&'a Config>,
}

/// Whether the member may delete the messages of others in this channel.
pub(super) fn manages(ctx: &Context<'_>, granted: &TextGrant, channel: &str) -> MongoResult<bool> {
    let permissions = roles::permissions(
        &granted.config,
        Some((&ctx.actor.member, ctx.actor.revision)),
        Some(&granted.owner),
        channel,
        Action::ManageMessages,
    )
    .map_err(|_| corrupt())?;
    Ok(permissions & roles::MANAGE_MESSAGES != 0)
}

/// What an earlier request with this nonce was. Posts have receipts without a
/// kind in the same collection, so one nonce never means two things.
pub(super) enum Receipt {
    New,
    /// This exact request.
    Repeated,
    /// This request, but its message was deleted and the receipt kept no hash.
    Gone,
    Other,
}

impl Store<'_> {
    pub(super) fn message_nonce(
        &self,
        channel: &str,
        member: &str,
        nonce: impl Into<Bson>,
    ) -> Document {
        let mut key = self.channel_key(channel);
        key.insert("author", member);
        key.insert("nonce", nonce);
        key
    }

    pub(super) fn receipt(
        &self,
        session: &mut ClientSession,
        key: &Document,
        kind: &str,
        seq: i64,
        hash: Option<&str>,
    ) -> MongoResult<Receipt> {
        let Some(row) = self.read(session, "nonces", key.clone())? else {
            return Ok(Receipt::New);
        };
        let stored = row.get_i64("seq").map_err(|_| corrupt())?;
        if row.get("kind").is_none() || field(&row, "kind")? != kind || stored != seq {
            return Ok(Receipt::Other);
        }
        let expected = 3 + usize::from(row.contains_key("hash"));
        if row.len() != expected {
            return Err(corrupt());
        }
        Ok(match (hash, row.get("hash")) {
            (None, None) => Receipt::Repeated,
            (Some(_), None) => Receipt::Gone,
            (Some(hash), Some(Bson::String(stored))) if stored == hash => Receipt::Repeated,
            (Some(_), Some(Bson::String(_))) => Receipt::Other,
            _ => return Err(corrupt()),
        })
    }

    /// The messages of a page, or `None` without the one to show around.
    fn selected(
        &self,
        session: &mut ClientSession,
        request: &PageRequest,
    ) -> MongoResult<Option<Selected>> {
        let PageRequest {
            ref channel,
            place,
            limit,
            ..
        } = *request;
        let size = usize::try_from(limit).map_err(|_| corrupt())?;
        let center = match place {
            Place::Around(seq) => seq,
            Place::From(start) => {
                let mut rows = self.messages_from(session, channel, start, limit + 1)?;
                let more = Some(rows.len() > size);
                rows.truncate(size);
                let (older, newer) = match start {
                    Start::Newest | Start::Before(_) => (more, None),
                    Start::After(_) => (None, more),
                };
                return Ok(Some(Selected {
                    messages: rows.into_iter().map(|(_, message)| message).collect(),
                    older,
                    newer,
                }));
            }
        };
        let Some(row) = self.live_row(session, channel, center)? else {
            return Ok(None);
        };
        let mut messages = vec![self.message(&row, channel, center)?];
        // Either side alone can fill the page, and has one more if it goes on.
        let older = self.messages_from(session, channel, Start::Before(center), limit)?;
        let newer = self.messages_from(session, channel, Start::After(center), limit)?;
        let room = size - 1;
        let after = newer
            .len()
            .min((room / 2).max(room.saturating_sub(older.len())));
        let before = older.len().min(room - after);
        let more = (older.len() > before, newer.len() > after);
        let mut older = older.into_iter().take(before);
        let mut newer = newer.into_iter().take(after);
        while messages.len() <= before + after {
            messages.extend(older.next().map(|(_, message)| message));
            messages.extend(newer.next().map(|(_, message)| message));
        }
        Ok(Some(Selected {
            messages,
            older: Some(more.0),
            newer: Some(more.1),
        }))
    }

    fn message_page(
        &self,
        session: &mut ClientSession,
        request: &PageRequest,
        viewer: Viewer<'_>,
    ) -> MongoResult<Reply> {
        let PageRequest {
            ref channel, since, ..
        } = *request;
        let Some(mut selected) = self.selected(session, request)? else {
            return Ok(Err(Failure::NotFound));
        };
        let messages = &mut selected.messages;
        self.mark_deleted_parents(session, channel, messages.iter_mut())?;
        let latest = self.latest_change(session, channel)?;
        let mut changes = match since {
            Some(since) => {
                self.changes_since(session, channel, since, latest, !request.with.is_empty())?
            }
            None => Changes::default(),
        };
        if viewer.reactions {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let numbered = shown.map(|message| Ok((message.number()?, message)));
            let numbered = numbered.collect::<MongoResult<_>>()?;
            self.add_reactions(session, channel, viewer.member, numbered)?;
        }
        if viewer.can_poll.is_some() {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let numbered = shown.map(|message| Ok((message.number()?, message)));
            let numbered = numbered.collect::<MongoResult<_>>()?;
            self.add_polls(session, channel, viewer.member, numbered)?;
        }
        if viewer.can_pin.is_some() {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let mut numbered = shown
                .map(|message| Ok((message.number()?, message)))
                .collect::<MongoResult<Vec<_>>>()?;
            let sequences = numbered.iter().map(|(seq, _)| *seq).collect();
            let pinned = self.pinned_among(session, channel, &sequences)?;
            for (seq, message) in &mut numbered {
                message.pinned = pinned.contains(seq);
            }
        }
        if let Some(config) = viewer.mentions {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let numbered = shown.map(|message| Ok((message.number()?, message)));
            let numbered = numbered.collect::<MongoResult<_>>()?;
            self.add_mentions(session, channel, config, numbered)?;
        }
        if request.with.contains(&Extra::Dimensions) {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            self.add_dimensions(session, shown)?;
        }
        if request.with.contains(&Extra::Stickers) {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            self.add_stickers(session, channel, shown)?;
        }
        if request.with.contains(&Extra::Threads) {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let numbered = shown.map(|message| Ok((message.number()?, message)));
            let numbered = numbered.collect::<MongoResult<_>>()?;
            self.add_threads(session, channel, numbered)?;
        }
        if request.with.contains(&Extra::Embeds) {
            let shown = messages.iter_mut().chain(&mut changes.updated);
            let numbered = shown.map(|message| Ok((message.number()?, message)));
            let numbered = numbered.collect::<MongoResult<_>>()?;
            self.add_embeds(session, channel, numbered)?;
        }
        if !request.with.is_empty() {
            changes = changes.bounded()?;
        }
        Ok(Ok(page_reply(
            &selected,
            (viewer.manages, viewer.can_pin, viewer.can_poll),
            latest,
            &changes,
        )?))
    }

    /// The message as it is now, which may be newer than a repeated request.
    fn current(
        &self,
        session: &mut ClientSession,
        channel: &str,
        (mut message, stickers): (Message, Vec<Sent>),
        replay: bool,
    ) -> MongoResult<Reply> {
        message.show_stickers(stickers);
        self.mark_deleted_parents(session, channel, [&mut message])?;
        Ok(Ok(json!({"ok":true, "message":message, "replay":replay})))
    }

    fn edit(
        &self,
        session: &mut ClientSession,
        request: &MessageEdit,
        (actor, generation): (&str, i64),
        writer: Writer<'_>,
    ) -> MongoResult<Reply> {
        let MessageEdit {
            channel,
            message: MessageId(seq),
            nonce,
            content,
            stickers,
            ..
        } = request;
        let key = self.message_nonce(channel, actor, nonce.as_str());
        // The receipt is for the text that is stored.
        let sent = match stickers {
            true => self.stickers_of(session, channel, *seq)?,
            false => Vec::new(),
        };
        let (asked, content) = (content, &stored_text(content, &sent));
        let hash = edit_hash(*seq, content)?;
        let repeated = match self.receipt(session, &key, "edit", *seq, Some(&hash))? {
            Receipt::New => false,
            Receipt::Repeated => true,
            Receipt::Gone => return Ok(Err(Failure::NotFound)),
            Receipt::Other => return Ok(Err(Failure::Conflict)),
        };
        let Some(mut row) = self.live_row(session, channel, *seq)? else {
            return Ok(Err(Failure::NotFound));
        };
        let message = self.message(&row, channel, *seq)?;
        if message.author_id != actor {
            return Ok(Err(Failure::Denied));
        }
        if repeated {
            return self.current(session, channel, (message, sent), true);
        }
        if !valid_post_content(content, !message.attachments.is_empty()) {
            return Ok(Err(Failure::Invalid));
        }
        // As in Discord, nobody edits a poll.
        if self.poll_of(session, channel, *seq)?.is_some() {
            return Ok(Err(Failure::Invalid));
        }
        let now = DateTime::now();
        if let Some(limit) = self.changes_limited(session, channel, actor, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        if let Some(refusal) = self.automod(session, (actor, generation), channel, &[asked])? {
            return Ok(Err(refusal));
        }
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        // A clock that was set back must not date the edit before the message.
        let posted = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        let edited = now.max(posted);
        let edit = doc! {"content":content, "editedAt":edited};
        row.extend(edit.clone());
        let mut message = self.message(&row, channel, *seq)?;
        changed(
            self.db
                .collection::<Document>("messages")
                .update_one(
                    doc! {"_id":self.message_key(channel, *seq)},
                    doc! {"$set":edit},
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.index_words(session, channel, *seq, &message)?;
        // Before the stickers hide the names that stand in for a text.
        self.drop_embed(session, channel, *seq, asked)?;
        // Before the mentions, as in a post.
        message.show_stickers(sent.clone());
        self.mention_again(session, (channel, *seq), &message, writer, edited)?;
        self.record_change(session, channel, *seq, Change::Update, now)?;
        self.count_change(session, channel, actor, now)?;
        self.db
            .collection::<Document>("nonces")
            .insert_one(doc! {"_id":key, "seq":seq, "kind":"edit", "hash":hash})
            .session(&mut *session)
            .run()?;
        self.current(session, channel, (message, sent), false)
    }

    fn delete(
        &self,
        session: &mut ClientSession,
        request: &MessageDelete,
        (actor, generation): (&str, i64),
        manages: bool,
    ) -> MongoResult<Reply> {
        let MessageDelete {
            channel,
            message: id @ MessageId(seq),
            nonce,
            ..
        } = request;
        let key = self.message_nonce(channel, actor, nonce.as_str());
        match self.receipt(session, &key, "delete", *seq, None)? {
            Receipt::New => {}
            Receipt::Repeated => return Ok(Ok(json!({"ok":true, "id":id, "replay":true}))),
            Receipt::Gone | Receipt::Other => return Ok(Err(Failure::Conflict)),
        }
        let Some(row) = self.live_row(session, channel, *seq)? else {
            return Ok(Err(Failure::NotFound));
        };
        let message = self.message(&row, channel, *seq)?;
        let author = message.author_id.as_str();
        if author != actor && !manages {
            return Ok(Err(Failure::Denied));
        }
        let now = DateTime::now();
        if let Some(limit) = self.changes_limited(session, channel, actor, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        let message_key = self.message_key(channel, *seq);
        changed(
            self.db
                .collection::<Document>("messages")
                .replace_one(
                    doc! {"_id":&message_key},
                    doc! {"deletedAt":now, "createdAt":message.created},
                )
                .session(&mut *session)
                .run()?,
        )?;
        // A hash of the content would confirm a guess at the deleted text.
        // Without it, the author's old requests are known but not repeated.
        let mut receipts = self.scope_filter();
        receipts.extend(doc! {
            "_id.channel":channel, "_id.author":author, "seq":seq,
            // For a database that lacks the index over these fields.
            "_id":{
                "$gte":self.message_nonce(channel, author, Bson::MinKey),
                "$lt":self.message_nonce(channel, author, Bson::MaxKey)
            }
        });
        self.db
            .collection::<Document>("nonces")
            .update_many(receipts, doc! {"$unset":{"hash":""}})
            .session(&mut *session)
            .run()?;
        self.withdraw_files(session, channel, &message)?;
        self.drop_reactions(session, channel, *seq)?;
        self.drop_pin(session, channel, *seq)?;
        self.drop_poll(session, channel, *seq)?;
        self.drop_stickers(session, channel, *seq)?;
        self.drop_embed(session, channel, *seq, "")?;
        self.drop_mentions(session, channel, *seq)?;
        self.drop_words(session, channel, *seq)?;
        self.record_change(session, channel, *seq, Change::Delete, now)?;
        self.count_change(session, channel, actor, now)?;
        self.count_deleted_post(session, channel, author, message.created, now)?;
        if author != actor {
            // Keyed by the message, which can be deleted only once.
            let mut audit = rows::key(self.scope);
            audit.insert("event", DELETE_EVENT);
            audit.insert("channel", channel);
            audit.insert("seq", seq);
            self.db
                .collection::<Document>("audit")
                .insert_one(doc! {
                    "_id":audit, "event":DELETE_EVENT, "actor":actor, "actorGeneration":generation,
                    "channel":channel, "seq":seq, "target":author, "createdAt":now
                })
                .session(&mut *session)
                .run()?;
            let entry = audit_log::Entry {
                action: audit_log::Action::MessageDelete,
                actor: Some(actor),
                target: Some(author),
                channel: Some(channel),
                reason: None,
                count: Some(1),
                changes: vec![],
            };
            self.log(session, entry)?;
        }
        self.db
            .collection::<Document>("nonces")
            .insert_one(doc! {"_id":key, "seq":seq, "kind":"delete"})
            .session(session)
            .run()?;
        Ok(Ok(json!({"ok":true, "id":id, "replay":false})))
    }
}

pub(super) fn json_bytes(value: &impl Serialize) -> MongoResult<usize> {
    serde_json::to_vec(value)
        .map(|bytes| bytes.len())
        .map_err(|_| corrupt())
}

/// The messages found for a page. When the byte limit shortens the page, it
/// loses the last of them, so they stand in the order of their distance from
/// where the reader is. `older` and `newer` say whether there are more on that
/// side, or nothing if the page does not go there.
struct Selected {
    messages: Vec<Message>,
    older: Option<bool>,
    newer: Option<bool>,
}

/// Where a side goes on: at the outermost message sent, unless that is the
/// outermost one found and there are no more.
fn next_cursor(more: bool, sent: Option<i64>, found: Option<i64>) -> MongoResult<Option<i64>> {
    if sent.is_none() && (more || found.is_some()) {
        return Err(corrupt());
    }
    Ok(sent.filter(|_| more || sent != found))
}

/// Keep the whole reply in budget. When the byte limit shortens a page, the
/// cursors are the outermost messages actually sent.
fn page_reply(
    selected: &Selected,
    (manages, can_pin, can_poll): (bool, Option<bool>, Option<bool>),
    latest: Marker,
    changes: &Changes,
) -> MongoResult<serde_json::Value> {
    let mut reply = json!({
        "ok":true, "authors":[], "messages":[],
        "canManage":manages, "change":latest,
        "updated":changes.updated, "deleted":changes.deleted, "reset":changes.reset
    });
    if selected.older.is_some() {
        reply["nextBefore"] = json!(i64::MAX);
    }
    if selected.newer.is_some() {
        reply["nextAfter"] = json!(i64::MAX);
    }
    if let Some(can_pin) = can_pin {
        reply["canPin"] = json!(can_pin);
    }
    if let Some(can_poll) = can_poll {
        reply["canPoll"] = json!(can_poll);
    }
    let mut bytes = json_bytes(&reply)?;
    let mut authors: BTreeSet<_> = changes
        .updated
        .iter()
        .map(|message| message.author_id.as_str())
        .collect();
    // One separator per entry is an upper bound, including the first entry.
    for author in &authors {
        bytes += json_bytes(author)? + 1;
    }
    if bytes > PAGE_REPLY_BYTES {
        return Err(corrupt());
    }
    let mut found = Vec::with_capacity(selected.messages.len());
    for message in &selected.messages {
        found.push(message.number()?);
    }
    let mut page = Vec::new();
    for (seq, message) in found.iter().zip(&selected.messages) {
        let author = message.author_id.as_str();
        let author_bytes = if authors.contains(author) {
            0
        } else {
            json_bytes(&author)? + 1
        };
        bytes += json_bytes(message)? + 1 + author_bytes;
        if bytes > PAGE_REPLY_BYTES {
            break;
        }
        authors.insert(author);
        page.push((*seq, message));
    }
    page.sort_unstable_by_key(|(seq, _)| *seq);
    let sent = |entry: Option<&(i64, &Message)>| entry.map(|(seq, _)| *seq);
    if let Some(more) = selected.older {
        let oldest = found.iter().copied().min();
        reply["nextBefore"] = json!(next_cursor(more, sent(page.first()), oldest)?);
    }
    if let Some(more) = selected.newer {
        let newest = found.iter().copied().max();
        reply["nextAfter"] = json!(next_cursor(more, sent(page.last()), newest)?);
    }
    let page: Vec<_> = page.into_iter().map(|(_, message)| message).collect();
    reply["authors"] = json!(authors);
    reply["messages"] = json!(page);
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::{
        mentions::Mentions, message_embeds, message_reactions::Reaction, polls::Shown,
    };

    /// Every message has its own author, a pin, a poll, stickers, a thread, a card, mentions, 20 reactions, an edit and a deleted
    /// parent, so that each part of the answer counts.
    #[test]
    fn the_largest_page_ends_exactly_below_the_limit() {
        let latest = format!("{}.{}", i64::MAX, "f".repeat(24));
        let latest: Marker = serde_json::from_value(json!(latest)).unwrap();
        let messages = (0..50)
            .map(|n| Message {
                edited_at: Some("2026-12-29T00:00:00.000Z".into()),
                parent_deleted: true,
                reactions: Reaction::widest(),
                pinned: true,
                poll: Some(Shown::widest()),
                stickers: Sent::widest(),
                embeds: message_embeds::Shown::widest(),
                thread: Some(json!({"title":"🟩".repeat(100)})),
                mentions: Some(Mentions {
                    everyone: true,
                    members: vec![format!("m_{}", "a".repeat(43)); 95],
                    roles: vec!["r".into(); 3],
                }),
                ..Message::sample(i64::MAX - n, "🟩".repeat(6_000))
            })
            .collect();
        let changes = Changes::default();
        let sent = |selected: &Selected| {
            let reply =
                page_reply(selected, (true, Some(false), Some(false)), latest, &changes).unwrap();
            let count = reply["messages"].as_array().unwrap().len();
            assert_eq!(reply["authors"].as_array().unwrap().len(), count);
            assert_eq!(
                reply["nextBefore"],
                i64::MAX - i64::try_from(count).unwrap() + 1
            );
            (serde_json::to_vec(&reply).unwrap().len(), count)
        };
        let mut page = Selected {
            messages,
            older: Some(true),
            newer: None,
        };
        let (bytes, count) = sent(&page);
        assert!((1..50).contains(&count));

        // Fill the rest of the budget byte by byte, over the edge.
        let room = PAGE_REPLY_BYTES - bytes;
        let mut largest = 0;
        for extra in room - 40..room + 40 {
            page.messages[0].content = "🟩".repeat(6_000) + &"a".repeat(extra);
            let (bytes, now) = sent(&page);
            assert!(bytes <= PAGE_REPLY_BYTES, "{bytes}");
            assert!(now == count || now == count - 1);
            largest = largest.max(bytes);
        }
        assert!(largest + 10 > PAGE_REPLY_BYTES, "{largest}");
    }

    /// The message that was asked for stays, and both cursors follow what was
    /// sent, also where nothing older or newer exists.
    #[test]
    fn a_shortened_window_keeps_its_center_and_both_cursors() {
        let latest: Marker = serde_json::from_value(json!("0")).unwrap();
        let distance = |seq: &i64| ((seq - 100).abs(), *seq);
        let mut found: Vec<i64> = (76..=125).collect();
        found.sort_unstable_by_key(distance);
        let messages = found
            .iter()
            .map(|seq| Message::sample(*seq, "🟩".repeat(16_000)))
            .collect();
        let selected = Selected {
            messages,
            older: Some(false),
            newer: Some(false),
        };
        let changes = Changes::default();
        let reply = page_reply(&selected, (false, None, None), latest, &changes).unwrap();
        assert!(serde_json::to_vec(&reply).unwrap().len() <= PAGE_REPLY_BYTES);
        let sent: Vec<i64> = reply["messages"]
            .as_array()
            .unwrap()
            .iter()
            .map(|message| message["id"].as_str().unwrap()[4..].parse().unwrap())
            .collect();
        assert!((3..50).contains(&sent.len()));
        let (first, last) = (sent[0], sent[sent.len() - 1]);
        assert_eq!(sent, (first..=last).collect::<Vec<_>>());
        assert!(
            (0..=1).contains(&((100 - first) - (last - 100))),
            "{sent:?}"
        );
        assert_eq!(
            (&reply["nextBefore"], &reply["nextAfter"]),
            (&json!(first), &json!(last))
        );
    }
}
