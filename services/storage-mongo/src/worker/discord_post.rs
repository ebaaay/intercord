//! Post a message on Discord's route, and repeat the answer if it is asked again.
use super::{
    chat::{self, MessageId},
    chat_commands::{Post, TextGrant},
    corrupt,
    discord_history::{Asked, DiscordChannel, Place},
    dispatch::{member, Context, Feature, MemberCommand},
    mentions::Allowed,
    wire::{optional_non_null, request, Digest},
    wire_ids::MessageIds,
    ClientSession, Failure, MongoResult, Reply, Store,
};
use crate::valid_discord_id;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest as _, Sha256};

/// As in Discord.
const MAX_NONCE: usize = 25;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<DiscordPost>()],
    collections: &[],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DiscordPost {
    session: Digest,
    channel: String,
    content: String,
    /// A second message of this member in this channel with the same one is a
    /// repeat of the first, whatever its text. In Discord that is a nonce with
    /// `enforce_nonce`, and only for a few minutes. Here it is for good.
    nonce: String,
    #[serde(default, rename = "replyTo", deserialize_with = "optional_non_null")]
    reply_to: Option<String>,
    /// Whether the reply mentions the author of that message.
    #[serde(default, rename = "mentionAuthor")]
    mention_author: bool,
    /// Whom the message may mention at most. It then also says whether the reply
    /// mentions the author, and `mentionAuthor` cannot say otherwise.
    #[serde(default, deserialize_with = "optional_non_null")]
    allowed_mentions: Option<Allowed>,
}

request!(DiscordPost, "discord_post", optional: ["replyTo", "mentionAuthor", "allowed_mentions",
        "allowed_mentions.parse", "allowed_mentions.users", "allowed_mentions.roles", "allowed_mentions.replied_user"],
    example: {"session":"b".repeat(64), "channel":"123", "content":"Hello", "nonce":"n1",
        "replyTo":"456", "mentionAuthor":true,
        "allowed_mentions":{"parse":["roles", "everyone"], "users":["789"], "roles":[], "replied_user":true}});

/// Discord allows any text, and the receipts only some. The prefix keeps these
/// apart from the nonces of Intercord's own route.
fn receipt(nonce: &str) -> String {
    format!("v10-{}", hex::encode(Sha256::digest(nonce)))
}

impl Store<'_> {
    /// The message that this member posted with this nonce, if there is one.
    fn posted(
        &self,
        session: &mut ClientSession,
        channel: &str,
        author: &str,
        nonce: &str,
    ) -> MongoResult<Option<Result<i64, Failure>>> {
        let mut key = self.channel_key(channel);
        key.insert("author", author);
        key.insert("nonce", nonce);
        let Some(receipt) = self.read(session, "nonces", key)? else {
            return Ok(None);
        };
        if receipt.contains_key("kind") {
            // An edit or a deletion on Intercord's own route.
            return Ok(Some(Err(Failure::Conflict)));
        }
        let seq = receipt.get_i64("seq").map_err(|_| corrupt())?;
        // A deleted message does not come back.
        let there = self.live_row(session, channel, seq)?.is_some();
        Ok(Some(there.then_some(seq).ok_or(Failure::NotFound)))
    }
}

impl MemberCommand for DiscordPost {
    type Input = Self;
    type Policy = DiscordChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const FOR_BOTS: bool = true;

    fn prepare(mut self) -> Result<(Digest, Self), Failure> {
        let nonce = &self.nonce;
        if !valid_discord_id(&self.channel)
            || !chat::valid_content(&self.content)
            || !(1..=MAX_NONCE).contains(&nonce.chars().count())
            || nonce.chars().any(char::is_control)
            || (self.reply_to.as_deref()).is_some_and(|id| !valid_discord_id(id))
            || self.mention_author && self.reply_to.is_none()
            || (self.allowed_mentions.as_ref()).is_some_and(|allowed| {
                !allowed.is_valid() || self.mention_author && !allowed.answered()
            })
        {
            return Err(Failure::Invalid);
        }
        if let Some(allowed) = &self.allowed_mentions {
            // Libraries also say it for a message that answers nothing.
            self.mention_author = allowed.answered() && self.reply_to.is_some();
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> DiscordChannel {
        DiscordChannel {
            id: input.channel.clone(),
            write: true,
        }
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (channel, granted): (String, TextGrant),
    ) -> MongoResult<Reply> {
        let nonce = receipt(&input.nonce);
        let author = &ctx.actor.member;
        let (seq, replay) = match ctx.store.posted(ctx.session, &channel, author, &nonce)? {
            Some(Ok(seq)) => (seq, true),
            Some(Err(refusal)) => return Ok(Err(refusal)),
            None => {
                let mut reply_to = None;
                if let Some(raw) = &input.reply_to {
                    let ids = MessageIds::new(ctx.store.scope, &channel);
                    let id = raw.parse().map_err(|_| corrupt())?;
                    let found = ctx.store.seq_of(ctx.session, &channel, &ids, id)?;
                    let parent = match found {
                        Some(seq) => ctx.store.live_row(ctx.session, &channel, seq)?.and(found),
                        None => None,
                    };
                    // The request is wrong, as in Discord. `not_found` is for a
                    // message of this request that is gone.
                    let Some(parent) = parent else {
                        return Ok(Err(Failure::Invalid));
                    };
                    reply_to = Some(MessageId(parent));
                }
                let post = Post {
                    session: input.session,
                    channel: channel.clone(),
                    nonce,
                    content: input.content.clone(),
                    attachments: Vec::new(),
                    stickers: Vec::new(),
                    reply_to,
                    mention_author: input.mention_author,
                    current: true,
                    allowed_mentions: input.allowed_mentions.clone(),
                };
                let sent = match post.write(None, ctx, &granted)? {
                    Ok(sent) => sent,
                    Err(refusal) => return Ok(Err(refusal)),
                };
                let id = sent["message"]["id"].as_str().ok_or_else(corrupt)?;
                let seq = id.strip_prefix("msg-").and_then(|n| n.parse().ok());
                (seq.ok_or_else(corrupt)?, false)
            }
        };
        let row = ctx.store.live_row(ctx.session, &channel, seq)?;
        let page = vec![ctx
            .store
            .load_message(&row.ok_or_else(corrupt)?, &channel)?];
        let place = Place {
            id: &input.channel,
            channel: &channel,
            config: &granted.config,
        };
        let asked = Asked {
            mentions: true,
            stickers: true,
            bots: true,
        };
        let shown = ctx
            .store
            .discord_messages(ctx.session, &place, page, asked)?;
        let message = shown.into_iter().next().ok_or_else(corrupt)?;
        Ok(Ok(json!({"ok":true, "message":message, "replay":replay})))
    }
}
