//! The text and announcement channel commands. `chat.rs` holds the queries and writes.
use super::{
    access::{Access, Policy},
    attachment,
    chat::{self, MessageId},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    mentions::{Allowed, Writer},
    message_stickers, polls,
    schema::{collection, indexed, Index, Kind},
    valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use intercord_storage::roles::{self, Config};
use mongodb::error::Result as MongoResult;
use serde::{de::Error as _, Deserialize, Deserializer};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Post {
    pub session: Digest,
    pub channel: String,
    pub nonce: String,
    pub content: String,
    #[serde(default)]
    pub attachments: Vec<String>,
    /// IDs of stickers of this community.
    #[serde(default)]
    pub stickers: Vec<String>,
    #[serde(default, rename = "replyTo", deserialize_with = "optional_non_null")]
    pub reply_to: Option<MessageId>,
    /// Whether the reply mentions the author of that message.
    #[serde(default, rename = "mentionAuthor")]
    pub mention_author: bool,
    /// Answer a repeated post with the message as it is now. Older gateways
    /// expect the text they sent, without new fields.
    #[serde(default)]
    pub current: bool,
    /// Only a post by Discord's IDs has it. No field of this command sets it.
    #[serde(skip)]
    pub allowed_mentions: Option<Allowed>,
}

request!(
    Post,
    "post",
    optional: ["attachments", "stickers", "replyTo", "mentionAuthor", "current"],
    example: { "session": "b".repeat(64), "channel": "general", "nonce": "n1", "content": "Hello",
        "attachments": [], "stickers": [], "replyTo": "msg-1", "mentionAuthor": true, "current": true }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct History {
    pub session: Digest,
    pub channel: String,
}

request!(
    History,
    "history",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HistoryPage {
    pub session: Digest,
    pub channel: String,
    #[serde(default, deserialize_with = "history_before")]
    pub before: Option<i64>,
}

request!(
    HistoryPage,
    "history_page",
    optional: ["before"],
    example: { "session": "b".repeat(64), "channel": "general", "before": 50 }
);

pub(super) fn history_before<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    let before = i64::deserialize(input)?;
    if before > 0 {
        Ok(Some(before))
    } else {
        Err(D::Error::custom("invalid history cursor"))
    }
}

/// The messages of one channel that still exist, newest first. Without it,
/// each page walks over the messages that were deleted at the end.
pub(super) const LIVE_MESSAGES: Index = Index {
    keys: &[
        ("_id.origin", 1),
        ("_id.community", 1),
        ("_id.channel", 1),
        ("_id.seq", -1),
    ],
    kind: Kind::Present("author"),
    required: false,
};

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<History>(),
        member::<HistoryPage>(),
        member::<Post>(),
    ],
    collections: &[
        collection("chat_counters", read::chat_counters),
        // Queries are correct without these indexes, only slower.
        indexed(
            "messages",
            read::messages,
            &[
                Index {
                    keys: &[
                        ("_id.origin", 1),
                        ("_id.community", 1),
                        ("_id.channel", 1),
                        ("author", 1),
                        ("createdAt", -1),
                    ],
                    kind: Kind::Plain,
                    required: false,
                },
                Index {
                    keys: &[
                        ("_id.origin", 1),
                        ("_id.community", 1),
                        ("_id.channel", 1),
                        ("bucket", 1),
                        ("messageId", -1),
                    ],
                    kind: Kind::Plain,
                    required: false,
                },
                LIVE_MESSAGES,
                // Whether another message still shows a file.
                Index {
                    keys: &[
                        ("_id.origin", 1),
                        ("_id.community", 1),
                        ("_id.channel", 1),
                        ("attachments.id", 1),
                    ],
                    kind: Kind::Present("attachments"),
                    required: false,
                },
            ],
        ),
        indexed(
            "nonces",
            read::nonces,
            // The receipts of a message, which a deletion strips.
            &[Index {
                keys: &[
                    ("_id.origin", 1),
                    ("_id.community", 1),
                    ("_id.channel", 1),
                    ("_id.author", 1),
                    ("seq", 1),
                ],
                kind: Kind::Plain,
                required: false,
            }],
        ),
    ],
};

/// Read or write in one channel with message history.
pub(super) struct TextChannel {
    channel: String,
    write: bool,
    /// Whether the message carries files.
    files: bool,
}

pub(super) struct TextGrant {
    pub(super) config: Config,
    pub(super) owner: String,
    slowmode_seconds: u32,
}

impl TextChannel {
    pub(super) fn read(channel: &str) -> Self {
        Self {
            channel: channel.to_owned(),
            write: false,
            files: false,
        }
    }

    pub(super) fn post(channel: &str) -> Self {
        Self {
            write: true,
            ..Self::read(channel)
        }
    }

    pub(super) fn check_channel(
        &self,
        ctx: &mut Context<'_>,
        config: Config,
    ) -> MongoResult<Result<TextGrant, Failure>> {
        let owner = ctx.store.ownership_state(ctx.session)?.owner;
        let Some(entry) = config
            .channels
            .iter()
            .find(|entry| entry.id == self.channel)
        else {
            return Ok(Err(Failure::Denied));
        };
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let rule = match (self.write, self.files) {
            (false, _) => roles::can_read,
            (true, false) => roles::can_post,
            (true, true) => roles::can_attach,
        };
        let allowed = rule(&config, actor, Some(&owner), &self.channel).map_err(|_| corrupt())?;
        if !allowed {
            return Ok(Err(Failure::Denied));
        }
        let slowmode_seconds = entry.slowmode_seconds;
        Ok(Ok(TextGrant {
            config,
            owner,
            slowmode_seconds,
        }))
    }
}

impl Policy for TextChannel {
    const ACCESS: Access = Access::Permission;
    type Granted = TextGrant;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<TextGrant, Failure>> {
        let config = ctx.roles()?;
        self.check_channel(ctx, config)
    }
}

impl MemberCommand for Post {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel)
            || !valid_id(&self.nonce)
            || !attachment::valid_references(&self.attachments)
            || (self.mention_author && self.reply_to.is_none())
            || !message_stickers::valid_references(&self.stickers)
            || !chat::valid_post_content(
                &self.content,
                !self.attachments.is_empty() || !self.stickers.is_empty(),
            )
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel {
            channel: input.channel.clone(),
            write: true,
            files: !input.attachments.is_empty(),
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, granted: TextGrant) -> MongoResult<Reply> {
        input.write(None, ctx, &granted)
    }
}

impl Post {
    /// Store it in a channel where the member may post.
    pub(super) fn write(
        &self,
        poll: Option<&polls::Asked>,
        ctx: &mut Context<'_>,
        granted: &TextGrant,
    ) -> MongoResult<Reply> {
        let member = &ctx.actor.member;
        ctx.store.post(
            ctx.session,
            chat::PostRequest {
                channel: &self.channel,
                author: member,
                generation: ctx.actor.revision,
                nonce: &self.nonce,
                content: &self.content,
                attachments: &self.attachments,
                stickers: &self.stickers,
                reply_to: self.reply_to,
                mention_author: self.mention_author,
                writer: Writer::new(ctx, granted, &self.channel)?
                    .only(self.allowed_mentions.as_ref()),
                poll,
                current: self.current,
                max_files: ctx.attachment_limits.max_files_per_message,
                slowmode_seconds: granted.slowmode_seconds,
                bypass_slowmode: roles::skips_slowmode(
                    &granted.config,
                    (member, ctx.actor.revision),
                    &granted.owner,
                    &self.channel,
                )
                .map_err(|_| corrupt())?,
            },
        )
    }
}

impl MemberCommand for History {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        Ok(Ok(ctx.store.history(ctx.session, &input.channel)?))
    }
}

impl MemberCommand for HistoryPage {
    type Input = Self;
    type Policy = TextChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) || self.before.is_some_and(|before| before <= 0) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> TextChannel {
        TextChannel::read(&input.channel)
    }

    fn run(input: &Self, ctx: &mut Context<'_>, _: TextGrant) -> MongoResult<Reply> {
        let page = ctx
            .store
            .history_page(ctx.session, &input.channel, input.before)?;
        Ok(Ok(page))
    }
}
