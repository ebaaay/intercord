//! The forum commands. `forum.rs` holds the rules, queries and writes.
use super::{
    access::{Access, Policy},
    chat,
    chat_commands::history_before,
    dispatch::{member, Context, Feature, MemberCommand},
    forum,
    schema::{collection, indexed, optional},
    text_threads, valid_id,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use intercord_storage::roles::{Channel, Config};
use mongodb::error::Result as MongoResult;
use serde::{de::Error as _, Deserialize, Deserializer};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumPost {
    pub session: Digest,
    pub channel: String,
    pub title: String,
    pub tags: Vec<String>,
    pub content: String,
    pub nonce: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub visibility: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub source: Option<chat::MessageId>,
    /// Whether everyone in a private thread may add others. They may by default.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub invitable: Option<bool>,
    /// After how many minutes without activity a thread of a text channel closes.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub auto_archive: Option<i64>,
}

request!(
    ForumPost,
    "forum_post",
    optional: ["visibility", "source", "invitable", "auto_archive"],
    example: { "session": "b".repeat(64), "channel": "help", "title": "Need help", "tags": ["bug"],
        "content": "Details", "nonce": "n1", "visibility": "public", "source": "msg-1", "invitable": true,
        "auto_archive": 60 }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumList {
    pub session: Digest,
    pub channel: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub tag: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub sort: Option<String>,
    #[serde(default, deserialize_with = "forum_limit")]
    pub limit: Option<u32>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub cursor: Option<String>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub archived: Option<bool>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub visibility: Option<String>,
}

request!(
    ForumList,
    "forum_list",
    optional: ["tag", "sort", "limit", "cursor", "archived", "visibility"],
    example: { "session": "b".repeat(64), "channel": "help", "tag": "bug", "sort": "created", "limit": 50,
        "cursor": "vfc1.00", "archived": true, "visibility": "public" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumThread {
    pub session: Digest,
    pub thread: String,
}

request!(
    ForumThread,
    "forum_thread",
    optional: [],
    example: { "session": "b".repeat(64), "thread": "thread-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumThreadPage {
    pub session: Digest,
    pub thread: String,
    #[serde(default, deserialize_with = "history_before")]
    pub before: Option<i64>,
}

request!(
    ForumThreadPage,
    "forum_thread_page",
    optional: ["before"],
    example: { "session": "b".repeat(64), "thread": "thread-1", "before": 50 }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumReply {
    pub session: Digest,
    pub thread: String,
    pub content: String,
    pub nonce: String,
}

request!(
    ForumReply,
    "forum_reply",
    optional: [],
    example: { "session": "b".repeat(64), "thread": "thread-1", "content": "Answer", "nonce": "n1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumUpdate {
    pub session: Digest,
    pub thread: String,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub pinned: Option<bool>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub locked: Option<bool>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub archived: Option<bool>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub invitable: Option<bool>,
    #[serde(default, deserialize_with = "optional_non_null")]
    pub auto_archive: Option<i64>,
    pub nonce: String,
}

request!(
    ForumUpdate,
    "forum_update",
    optional: ["pinned", "locked", "archived", "invitable", "auto_archive"],
    example: { "session": "b".repeat(64), "thread": "thread-1", "pinned": true, "locked": false, "archived": false,
        "invitable": true, "auto_archive": 60, "nonce": "n1" }
);

fn forum_limit<'de, D: Deserializer<'de>>(input: D) -> Result<Option<u32>, D::Error> {
    let limit = u32::deserialize(input)?;
    if (1..=50).contains(&limit) {
        Ok(Some(limit))
    } else {
        Err(D::Error::custom("invalid forum page limit"))
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ForumList>(),
        member::<ForumPost>(),
        member::<ForumReply>(),
        member::<ForumThread>(),
        member::<ForumThreadPage>(),
        member::<ForumUpdate>(),
    ],
    collections: &[
        collection("forum_messages", read::forum_messages),
        collection("forum_nonces", read::forum_nonces),
        indexed("forum_threads", read::forum_threads, text_threads::INDEXES),
        optional(text_threads::SOURCES, read::thread_sources),
        collection("outbox", read::outbox),
    ],
};

/// Read or write in one forum.
pub(super) struct ForumChannel {
    channel: String,
    write: bool,
    /// The archive is for moderators.
    archived: bool,
}

/// Read, answer or moderate one visible thread.
pub(super) struct ForumPostAccess {
    thread: String,
    write: bool,
    moderate: bool,
}

pub(super) struct ForumGrant {
    config: Config,
    owner: String,
    owner_generation: i64,
    pub(super) channel: Channel,
}

impl ForumPostAccess {
    pub(super) fn read(thread: &str) -> Self {
        Self {
            thread: thread.to_owned(),
            write: false,
            moderate: false,
        }
    }
}

impl ForumGrant {
    pub(super) fn access<'a>(&'a self, ctx: &Context<'a>) -> forum::Access<'a> {
        forum::Access {
            config: &self.config,
            owner: &self.owner,
            owner_generation: self.owner_generation,
            member: &ctx.actor.member,
            generation: ctx.actor.revision,
        }
    }
}

impl Policy for ForumChannel {
    const ACCESS: Access = Access::Permission;
    type Granted = ForumGrant;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<ForumGrant, Failure>> {
        let config = ctx.roles()?;
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let access = forum::Access {
            config: &config,
            owner: &owner,
            owner_generation,
            member: &ctx.actor.member,
            generation: ctx.actor.revision,
        };
        let channel = match ctx
            .store
            .found_channel(&config, &self.channel, &access, self.write)?
        {
            Ok(channel) => channel.clone(),
            Err(error) => return Ok(Err(error)),
        };
        if self.archived && !text_threads::parent(&channel) && !access.is_moderator() {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(ForumGrant {
            config,
            owner,
            owner_generation,
            channel,
        }))
    }
}

impl Policy for ForumPostAccess {
    const ACCESS: Access = Access::Permission;
    type Granted = (ForumGrant, forum::ThreadRow);

    fn check(
        &self,
        ctx: &mut Context<'_>,
    ) -> MongoResult<Result<(ForumGrant, forum::ThreadRow), Failure>> {
        let config = ctx.roles()?;
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        let access = forum::Access {
            config: &config,
            owner: &owner,
            owner_generation,
            member: &ctx.actor.member,
            generation: ctx.actor.revision,
        };
        let thread = match ctx
            .store
            .visible_thread(ctx.session, &access, &self.thread)?
        {
            Ok(thread) => thread,
            Err(error) => return Ok(Err(error)),
        };
        let channel =
            match ctx
                .store
                .found_channel(&config, &thread.channel, &access, self.write)?
            {
                Ok(channel) => channel.clone(),
                Err(error) => return Ok(Err(error)),
            };
        if self.moderate && !text_threads::parent(&channel) && !access.is_moderator() {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok((
            ForumGrant {
                config,
                owner,
                owner_generation,
                channel,
            },
            thread,
        )))
    }
}

impl MemberCommand for ForumPost {
    type Input = (Self, forum::Visibility);
    type Policy = ForumChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self::Input), Failure> {
        let Some(visibility) = forum::Visibility::parse(self.visibility.as_deref()) else {
            return Err(Failure::Invalid);
        };
        if !valid_id(&self.channel)
            || !valid_id(&self.nonce)
            || !forum::valid_title(&self.title)
            || !chat::valid_content(&self.content)
            || self.tags.len() > 20
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, (self, visibility)))
    }

    fn policy((input, _): &Self::Input) -> ForumChannel {
        ForumChannel {
            channel: input.channel.clone(),
            write: true,
            archived: false,
        }
    }

    fn run(
        (input, visibility): &Self::Input,
        ctx: &mut Context<'_>,
        granted: ForumGrant,
    ) -> MongoResult<Reply> {
        ctx.store.forum_post(
            ctx.session,
            &granted.access(ctx),
            &granted.channel,
            forum::PostRequest {
                channel: &input.channel,
                nonce: &input.nonce,
                title: &input.title,
                tags: &input.tags,
                content: &input.content,
                visibility: *visibility,
                source: input.source,
                invitable: input.invitable,
                auto_archive: input.auto_archive,
            },
        )
    }
}

pub(super) struct ListInput {
    request: ForumList,
    sort: forum::Sort,
    visibility: forum::Visibility,
    limit: usize,
}

impl MemberCommand for ForumList {
    type Input = ListInput;
    type Policy = ForumChannel;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, ListInput), Failure> {
        let Some(sort) = forum::Sort::parse(self.sort.as_deref()) else {
            return Err(Failure::Invalid);
        };
        let Some(visibility) = forum::Visibility::parse(self.visibility.as_deref()) else {
            return Err(Failure::Invalid);
        };
        let limit = self
            .limit
            .map(|value| value as usize)
            .unwrap_or(forum::DEFAULT_LIMIT);
        if !valid_id(&self.channel)
            || !(1..=forum::MAX_LIMIT).contains(&limit)
            || self.tag.as_deref().is_some_and(|tag| !valid_id(tag))
        {
            return Err(Failure::Invalid);
        }
        Ok((
            self.session,
            ListInput {
                request: self,
                sort,
                visibility,
                limit,
            },
        ))
    }

    fn policy(input: &ListInput) -> ForumChannel {
        ForumChannel {
            channel: input.request.channel.clone(),
            write: false,
            archived: input.request.archived.unwrap_or(false),
        }
    }

    fn run(input: &ListInput, ctx: &mut Context<'_>, granted: ForumGrant) -> MongoResult<Reply> {
        let request = &input.request;
        ctx.store.forum_list(
            ctx.session,
            &granted.access(ctx),
            &granted.channel,
            forum::ListRequest {
                channel: &request.channel,
                tag: request.tag.as_deref(),
                sort: input.sort,
                limit: input.limit,
                cursor: request.cursor.as_deref(),
                archived: request.archived.unwrap_or(false),
                visibility: input.visibility,
            },
        )
    }
}

impl MemberCommand for ForumThread {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !forum::valid_thread_id(&self.thread) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        ForumPostAccess {
            thread: input.thread.clone(),
            write: false,
            moderate: false,
        }
    }

    fn run(
        _: &Self,
        ctx: &mut Context<'_>,
        (_, thread): (ForumGrant, forum::ThreadRow),
    ) -> MongoResult<Reply> {
        ctx.store.forum_thread(ctx.session, &thread)
    }
}

impl MemberCommand for ForumThreadPage {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !forum::valid_thread_id(&self.thread) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        ForumPostAccess {
            thread: input.thread.clone(),
            write: false,
            moderate: false,
        }
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (_, thread): (ForumGrant, forum::ThreadRow),
    ) -> MongoResult<Reply> {
        ctx.store
            .forum_thread_page(ctx.session, &thread, input.before)
    }
}

impl MemberCommand for ForumReply {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !forum::valid_thread_id(&self.thread)
            || !valid_id(&self.nonce)
            || !chat::valid_content(&self.content)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        ForumPostAccess {
            thread: input.thread.clone(),
            write: true,
            moderate: false,
        }
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (granted, thread): (ForumGrant, forum::ThreadRow),
    ) -> MongoResult<Reply> {
        ctx.store.forum_reply(
            ctx.session,
            &granted.access(ctx),
            &granted.channel,
            thread,
            forum::ReplyRequest {
                thread: &input.thread,
                nonce: &input.nonce,
                content: &input.content,
            },
        )
    }
}

impl MemberCommand for ForumUpdate {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !forum::valid_thread_id(&self.thread)
            || !valid_id(&self.nonce)
            || [self.pinned, self.locked, self.archived, self.invitable] == [None; 4]
                && self.auto_archive.is_none()
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        ForumPostAccess {
            thread: input.thread.clone(),
            write: false,
            moderate: true,
        }
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (granted, thread): (ForumGrant, forum::ThreadRow),
    ) -> MongoResult<Reply> {
        ctx.store.forum_update(
            ctx.session,
            &granted.access(ctx),
            &granted.channel,
            thread,
            forum::UpdateRequest {
                thread: &input.thread,
                nonce: &input.nonce,
                pinned: input.pinned,
                locked: input.locked,
                archived: input.archived,
                invitable: input.invitable,
                auto_archive: input.auto_archive,
            },
        )
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::{
        catalog::ReplaceChannels,
        wire::testing::{accepted, parse},
    };
    use serde_json::{json, Value};

    #[test]
    fn forum_commands_and_channel_metadata_are_strict() {
        let session = "b".repeat(64);
        let post = json!({"op":"forum_post","session":session,"channel":"help",
            "title":"Need help","tags":["bug"],"content":"Details","nonce":"n1"});
        assert!(matches!(
            parse::<ForumPost>(post.clone()),
            Some(ForumPost {
                tags,
                visibility: None,
                ..
            }) if tags == vec!["bug".to_owned()]
        ));
        let mut private_post = post.clone();
        private_post["visibility"] = json!("private");
        assert!(matches!(
            parse::<ForumPost>(private_post),
            Some(ForumPost {
                visibility: Some(visibility),
                ..
            }) if visibility == "private"
        ));
        for (key, bad) in [
            ("tags", json!("bug")),
            ("tags", json!([1])),
            ("tags", Value::Null),
            ("title", json!(1)),
            ("source", Value::Null),
            ("source", json!("msg-01")),
            ("invitable", Value::Null),
            ("invitable", json!("true")),
            ("nonce", Value::Null),
            ("visibility", Value::Null),
            ("visibility", json!(1)),
            ("extra", json!(true)),
        ] {
            let mut command = post.clone();
            command[key] = bad;
            assert!(!accepted(command));
        }

        let list = json!({"op":"forum_list","session":session,"channel":"help"});
        assert!(matches!(
            parse::<ForumList>(list.clone()),
            Some(ForumList {
                tag: None,
                sort: None,
                limit: None,
                cursor: None,
                archived: None,
                visibility: None,
                ..
            })
        ));
        let mut full = list.clone();
        full["tag"] = json!("bug");
        full["sort"] = json!("created");
        full["limit"] = json!(50);
        full["cursor"] = json!("vfc1.00");
        full["archived"] = json!(true);
        full["visibility"] = json!("private");
        assert!(matches!(
            parse::<ForumList>(full),
            Some(ForumList {
                tag: Some(_),
                sort: Some(_),
                limit: Some(50),
                cursor: Some(_),
                archived: Some(true),
                visibility: Some(visibility),
                ..
            }) if visibility == "private"
        ));
        for (key, bad) in [
            ("tag", Value::Null),
            ("sort", Value::Null),
            ("limit", Value::Null),
            ("limit", json!(0)),
            ("limit", json!(51)),
            ("limit", json!(-1)),
            ("cursor", Value::Null),
            ("archived", Value::Null),
            ("archived", json!("true")),
            ("visibility", Value::Null),
            ("visibility", json!(1)),
            ("extra", json!(true)),
        ] {
            let mut command = list.clone();
            command[key] = bad;
            assert!(!accepted(command));
        }

        let update = json!({"op":"forum_update","session":session,"thread":"thread-1",
            "pinned":true,"nonce":"n1"});
        assert!(matches!(
            parse::<ForumUpdate>(update.clone()),
            Some(ForumUpdate {
                pinned: Some(true),
                locked: None,
                archived: None,
                ..
            })
        ));
        for (key, bad) in [
            ("pinned", Value::Null),
            ("pinned", json!("true")),
            ("locked", json!(1)),
            ("archived", Value::Null),
            ("invitable", Value::Null),
            ("auto_archive", Value::Null),
            ("auto_archive", json!("60")),
            ("nonce", Value::Null),
            ("extra", json!(true)),
        ] {
            let mut command = update.clone();
            command[key] = bad;
            assert!(!accepted(command));
        }

        let catalog = json!({"op":"replace_channels","session":session,"revision":0,
        "channels":[
            {"id":"general","overwrites":[]},
            {"id":"help","overwrites":[],
             "forum":{"guidelines":"Read first.","tags":[
                {"id":"bug","name":"Bug","required":true,"restricted":false}
             ]}}
        ]});
        let Some(ReplaceChannels { channels, .. }) = parse::<ReplaceChannels>(catalog.clone())
        else {
            panic!("valid forum catalog was rejected");
        };
        assert!(channels[0].forum.is_none());
        assert!(channels[1].forum.as_ref().is_some_and(Option::is_some));

        let mut nulled = catalog;
        nulled["channels"][1]["forum"] = Value::Null;
        let Some(ReplaceChannels { channels, .. }) = parse::<ReplaceChannels>(nulled) else {
            panic!("explicit null forum must parse for validation");
        };
        assert!(matches!(channels[1].forum, Some(None)));

        let mut extra = json!({"op":"replace_channels","session":session,"revision":0,
            "channels":[{"id":"general","forum":{"guidelines":"x","tags":[] ,"extra":1}}]});
        assert!(!accepted(extra.clone()));
        extra["channels"][0]["forum"] = json!("forums");
        assert!(!accepted(extra));
    }
}
