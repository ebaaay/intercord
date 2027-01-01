//! The card below a message with a link, which the next part stores.
//!
//! The gateway asks here which link of a message to fetch. That takes the author's
//! sign-in and `EMBED_LINKS`, as in Discord. The link always comes from the stored
//! message, so nobody can have another one fetched.
use super::{
    access::{Access, Policy},
    chat::MessageId,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    links::first_link,
    valid_id,
    wire::{request, Digest},
    ClientSession, Failure, MongoResult, Reply, Store,
};
use intercord_storage::roles;
use serde::Deserialize;
use serde_json::json;

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<EmbedWanted>()],
    collections: &[],
};

/// Which link of one's own message to fetch for its card, if any.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct EmbedWanted {
    pub session: Digest,
    pub channel: String,
    pub message: MessageId,
}

request!(
    EmbedWanted,
    "embed_wanted",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "general", "message": "msg-1" }
);

/// May post in the channel and show cards there, at this moment.
pub(super) struct ShowsCards(String);

impl Policy for ShowsCards {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let config = ctx.roles()?;
        if !config.channels.iter().any(|entry| entry.id == self.0) {
            return Ok(Err(Failure::Denied));
        }
        let owner = ctx.store.ownership_state(ctx.session)?.owner;
        let actor = Some((ctx.actor.member.as_str(), ctx.actor.revision));
        let allowed =
            roles::can_embed(&config, actor, Some(&owner), &self.0).map_err(|_| corrupt())?;
        Ok(allowed.then_some(()).ok_or(Failure::Denied))
    }
}

impl Store<'_> {
    /// The link of this member's own message.
    fn link_for_card(
        &self,
        session: &mut ClientSession,
        channel: &str,
        seq: i64,
        author: &str,
    ) -> MongoResult<Option<String>> {
        let Some(row) = self.live_row(session, channel, seq)? else {
            return Ok(None);
        };
        let message = self.message(&row, channel, seq)?;
        let Some(link) = first_link(&message.content).filter(|_| message.author_id == author)
        else {
            return Ok(None);
        };
        // As in Discord, a poll shows nothing below it.
        if self.poll_of(session, channel, seq)?.is_some() {
            return Ok(None);
        }
        Ok(Some(link.to_owned()))
    }
}

impl MemberCommand for EmbedWanted {
    type Input = Self;
    type Policy = ShowsCards;
    /// Nobody sees anything of the answer.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ShowsCards {
        ShowsCards(input.channel.clone())
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let MessageId(seq) = input.message;
        let author = &ctx.actor.member;
        let link = (ctx.store).link_for_card(ctx.session, &input.channel, seq, author)?;
        Ok(Ok(match link {
            Some(url) => json!({"ok":true, "url":url}),
            None => json!({"ok":true}),
        }))
    }
}
