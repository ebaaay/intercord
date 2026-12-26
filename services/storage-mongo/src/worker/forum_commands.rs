//! The forum commands. `forum.rs` holds the rules, queries and writes.
use super::{
    chat,
    chat_commands::history_before,
    forum, valid_id,
    wire::{optional_non_null, Digest},
    Failure, Reply, Worker,
};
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
}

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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumThread {
    pub session: Digest,
    pub thread: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumThreadPage {
    pub session: Digest,
    pub thread: String,
    #[serde(default, deserialize_with = "history_before")]
    pub before: Option<i64>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ForumReply {
    pub session: Digest,
    pub thread: String,
    pub content: String,
    pub nonce: String,
}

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
    pub nonce: String,
}

fn forum_limit<'de, D: Deserializer<'de>>(input: D) -> Result<Option<u32>, D::Error> {
    let limit = u32::deserialize(input)?;
    if (1..=50).contains(&limit) {
        Ok(Some(limit))
    } else {
        Err(D::Error::custom("invalid forum page limit"))
    }
}

impl Worker<'_> {
    pub(super) fn forum_post(
        &self,
        ForumPost {
            session,
            channel,
            title,
            tags,
            content,
            nonce,
            visibility,
        }: ForumPost,
    ) -> Reply {
        let Some(visibility) = forum::Visibility::parse(visibility.as_deref()) else {
            return Err(Failure::Invalid);
        };
        if !valid_id(&channel)
            || !valid_id(&nonce)
            || !forum::valid_title(&title)
            || !chat::valid_content(&content)
            || tags.len() > 20
        {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_post(
                s,
                &access,
                forum::PostRequest {
                    channel: &channel,
                    nonce: &nonce,
                    title: &title,
                    tags: &tags,
                    content: &content,
                    visibility,
                },
            )
        })
    }

    pub(super) fn forum_list(
        &self,
        ForumList {
            session,
            channel,
            tag,
            sort,
            limit,
            cursor,
            archived,
            visibility,
        }: ForumList,
    ) -> Reply {
        let Some(sort) = forum::Sort::parse(sort.as_deref()) else {
            return Err(Failure::Invalid);
        };
        let Some(visibility) = forum::Visibility::parse(visibility.as_deref()) else {
            return Err(Failure::Invalid);
        };
        let limit = limit
            .map(|value| value as usize)
            .unwrap_or(forum::DEFAULT_LIMIT);
        if !valid_id(&channel)
            || !(1..=forum::MAX_LIMIT).contains(&limit)
            || tag.as_deref().is_some_and(|tag| !valid_id(tag))
        {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_list(
                s,
                &access,
                forum::ListRequest {
                    channel: &channel,
                    tag: tag.as_deref(),
                    sort,
                    limit,
                    cursor: cursor.as_deref(),
                    archived: archived.unwrap_or(false),
                    visibility,
                },
            )
        })
    }

    pub(super) fn forum_thread(&self, ForumThread { session, thread }: ForumThread) -> Reply {
        if !forum::valid_thread_id(&thread) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_thread(s, &access, &thread)
        })
    }

    pub(super) fn forum_thread_page(
        &self,
        ForumThreadPage {
            session,
            thread,
            before,
        }: ForumThreadPage,
    ) -> Reply {
        if !forum::valid_thread_id(&thread) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_thread_page(s, &access, &thread, before)
        })
    }

    pub(super) fn forum_reply(
        &self,
        ForumReply {
            session,
            thread,
            content,
            nonce,
        }: ForumReply,
    ) -> Reply {
        if !forum::valid_thread_id(&thread) || !valid_id(&nonce) || !chat::valid_content(&content) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_reply(
                s,
                &access,
                forum::ReplyRequest {
                    thread: &thread,
                    nonce: &nonce,
                    content: &content,
                },
            )
        })
    }

    pub(super) fn forum_update(
        &self,
        ForumUpdate {
            session,
            thread,
            pinned,
            locked,
            archived,
            nonce,
        }: ForumUpdate,
    ) -> Reply {
        if !forum::valid_thread_id(&thread)
            || !valid_id(&nonce)
            || (pinned.is_none() && locked.is_none() && archived.is_none())
        {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            let access = forum::Access {
                config: &config,
                owner: &owner,
                owner_generation,
                member: &grant.member,
                generation: grant.revision,
            };
            self.store.forum_update(
                s,
                &access,
                forum::UpdateRequest {
                    thread: &thread,
                    nonce: &nonce,
                    pinned,
                    locked,
                    archived,
                },
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::{catalog::ReplaceChannels, wire::Command};
    use serde_json::{json, Value};

    #[test]
    fn forum_commands_and_channel_metadata_are_strict() {
        let session = "b".repeat(64);
        let post = json!({"op":"forum_post","session":session,"channel":"help",
            "title":"Need help","tags":["bug"],"content":"Details","nonce":"n1"});
        assert!(matches!(
            serde_json::from_value::<Command>(post.clone()),
            Ok(Command::ForumPost(ForumPost {
                tags,
                visibility: None,
                ..
            })) if tags == vec!["bug".to_owned()]
        ));
        let mut private_post = post.clone();
        private_post["visibility"] = json!("private");
        assert!(matches!(
            serde_json::from_value::<Command>(private_post),
            Ok(Command::ForumPost(ForumPost {
                visibility: Some(visibility),
                ..
            })) if visibility == "private"
        ));
        for (key, bad) in [
            ("tags", json!("bug")),
            ("tags", json!([1])),
            ("tags", Value::Null),
            ("title", json!(1)),
            ("nonce", Value::Null),
            ("visibility", Value::Null),
            ("visibility", json!(1)),
            ("extra", json!(true)),
        ] {
            let mut command = post.clone();
            command[key] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let list = json!({"op":"forum_list","session":session,"channel":"help"});
        assert!(matches!(
            serde_json::from_value::<Command>(list.clone()),
            Ok(Command::ForumList(ForumList {
                tag: None,
                sort: None,
                limit: None,
                cursor: None,
                archived: None,
                visibility: None,
                ..
            }))
        ));
        let mut full = list.clone();
        full["tag"] = json!("bug");
        full["sort"] = json!("created");
        full["limit"] = json!(50);
        full["cursor"] = json!("vfc1.00");
        full["archived"] = json!(true);
        full["visibility"] = json!("private");
        assert!(matches!(
            serde_json::from_value::<Command>(full),
            Ok(Command::ForumList(ForumList {
                tag: Some(_),
                sort: Some(_),
                limit: Some(50),
                cursor: Some(_),
                archived: Some(true),
                visibility: Some(visibility),
                ..
            })) if visibility == "private"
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
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let update = json!({"op":"forum_update","session":session,"thread":"thread-1",
            "pinned":true,"nonce":"n1"});
        assert!(matches!(
            serde_json::from_value::<Command>(update.clone()),
            Ok(Command::ForumUpdate(ForumUpdate {
                pinned: Some(true),
                locked: None,
                archived: None,
                ..
            }))
        ));
        for (key, bad) in [
            ("pinned", Value::Null),
            ("pinned", json!("true")),
            ("locked", json!(1)),
            ("archived", Value::Null),
            ("nonce", Value::Null),
            ("extra", json!(true)),
        ] {
            let mut command = update.clone();
            command[key] = bad;
            assert!(serde_json::from_value::<Command>(command).is_err());
        }

        let catalog = json!({"op":"replace_channels","session":session,"revision":0,
        "channels":[
            {"id":"general","overwrites":[]},
            {"id":"help","overwrites":[],
             "forum":{"guidelines":"Read first.","tags":[
                {"id":"bug","name":"Bug","required":true,"restricted":false}
             ]}}
        ]});
        let Ok(Command::ReplaceChannels(ReplaceChannels { channels, .. })) =
            serde_json::from_value::<Command>(catalog.clone())
        else {
            panic!("valid forum catalog was rejected");
        };
        assert!(channels[0].forum.is_none());
        assert!(channels[1].forum.as_ref().is_some_and(Option::is_some));

        let mut nulled = catalog;
        nulled["channels"][1]["forum"] = Value::Null;
        let Ok(Command::ReplaceChannels(ReplaceChannels { channels, .. })) =
            serde_json::from_value::<Command>(nulled)
        else {
            panic!("explicit null forum must parse for validation");
        };
        assert!(matches!(channels[1].forum, Some(None)));

        let mut extra = json!({"op":"replace_channels","session":session,"revision":0,
            "channels":[{"id":"general","forum":{"guidelines":"x","tags":[] ,"extra":1}}]});
        assert!(serde_json::from_value::<Command>(extra.clone()).is_err());
        extra["channels"][0]["forum"] = json!("forums");
        assert!(serde_json::from_value::<Command>(extra).is_err());
    }
}
