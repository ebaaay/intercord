//! The text-channel commands. `chat.rs` holds the queries and writes.
use super::{attachment, chat, corrupt, valid_id, wire::Digest, Failure, Reply, Worker};
use intercord_storage::roles::{self, Action};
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
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct History {
    pub session: Digest,
    pub channel: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct HistoryPage {
    pub session: Digest,
    pub channel: String,
    #[serde(default, deserialize_with = "history_before")]
    pub before: Option<i64>,
}

pub(super) fn history_before<'de, D: Deserializer<'de>>(input: D) -> Result<Option<i64>, D::Error> {
    let before = i64::deserialize(input)?;
    if before > 0 {
        Ok(Some(before))
    } else {
        Err(D::Error::custom("invalid history cursor"))
    }
}

impl Worker<'_> {
    pub(super) fn post(
        &self,
        Post {
            session,
            channel,
            nonce,
            content,
            attachments,
        }: Post,
    ) -> Reply {
        if !valid_id(&channel)
            || !valid_id(&nonce)
            || !attachment::valid_references(&attachments)
            || !chat::valid_post_content(&content, !attachments.is_empty())
        {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let owner = self.store.ownership_state(s)?.owner;
            let Some(entry) = config.channels.iter().find(|entry| entry.id == channel) else {
                return Ok(Err(Failure::Denied));
            };
            if entry.kind != "text" {
                return Ok(Err(Failure::Denied));
            }
            let permissions = roles::permissions(
                &config,
                Some((&grant.member, grant.revision)),
                Some(&owner),
                &channel,
                Action::Send,
            )
            .map_err(|_| corrupt())?;
            if permissions
                & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
                != (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
            {
                return Ok(Err(Failure::Denied));
            }
            self.store.post(
                s,
                chat::PostRequest {
                    channel: &channel,
                    author: &grant.member,
                    nonce: &nonce,
                    content: &content,
                    attachments: &attachments,
                    max_files: self.attachment_limits.max_files_per_message,
                    slowmode_seconds: entry.slowmode_seconds,
                    bypass_slowmode: grant.member == owner
                        || roles::administrator(&config, Some((&grant.member, grant.revision))),
                },
            )
        })
    }

    pub(super) fn history(&self, History { session, channel }: History) -> Reply {
        self.history_response(session, channel, None, false)
    }

    pub(super) fn history_page(
        &self,
        HistoryPage {
            session,
            channel,
            before,
        }: HistoryPage,
    ) -> Reply {
        self.history_response(session, channel, before, true)
    }

    fn history_response(
        &self,
        session: Digest,
        channel: String,
        before: Option<i64>,
        page: bool,
    ) -> Reply {
        if !valid_id(&channel) || (page && before.is_some_and(|before| before <= 0)) {
            return Err(Failure::Invalid);
        }
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let owner = self.store.ownership_state(s)?.owner;
            let Some(entry) = config.channels.iter().find(|entry| entry.id == channel) else {
                return Ok(Err(Failure::Denied));
            };
            if matches!(entry.kind.as_str(), "category" | "forum" | "voice") {
                return Ok(Err(Failure::Denied));
            }
            let permissions = roles::permissions(
                &config,
                Some((&grant.member, grant.revision)),
                Some(&owner),
                &channel,
                Action::History,
            )
            .map_err(|_| corrupt())?;
            if permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
                != (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
            {
                return Ok(Err(Failure::Denied));
            }
            let history = if page {
                self.store.history_page(s, &channel, before)?
            } else {
                self.store.history(s, &channel)?
            };
            Ok(Ok(history))
        })
    }
}
