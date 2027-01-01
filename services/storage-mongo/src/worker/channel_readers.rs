//! Which of many signed-in members may read one channel.
//!
//! One new message concerns everybody who is online. Asking `channel_read` for
//! each of them would fill the one queue that all requests share.
use super::{
    chat::exact_key,
    corrupt,
    dispatch::{gateway, Feature, GatewayCommand, Worker},
    mention_counts::{mine, Span},
    rows, valid_id,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use crate::{classify, run_transaction, Attempt, Store, DEFAULT_TIME};
use intercord_storage::{
    admission::{Member, Membership, Scope},
    roles,
};
use mongodb::bson::{doc, Bson, Document};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap};

/// The gateway splits a longer list. Each part is one snapshot.
const MAX_ASKED: usize = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelReaders {
    pub channel: String,
    pub sessions: Vec<Digest>,
    /// New messages. The answer then says how many of them mention each member.
    #[serde(default, deserialize_with = "optional_non_null")]
    pub messages: Option<Span>,
}

request!(
    ChannelReaders,
    "channel_readers",
    optional: ["messages"],
    example: { "channel": "general", "sessions": ["b".repeat(64)],
        "messages": { "from": "msg-1", "to": "msg-2" } }
);

fn key(scope: Scope<'_>, id: &str) -> Document {
    rows::member_key(Member { scope, id })
}

impl ChannelReaders {
    /// For each session the number of mentions, or nothing if it may not read.
    fn answer(&self, readers: &[Option<usize>]) -> Value {
        let allowed: Vec<_> = readers.iter().map(Option::is_some).collect();
        let mut answer = json!({"ok": true, "allowed": allowed});
        if self.messages.is_some() {
            let mentions = readers.iter().map(|mentions| mentions.unwrap_or(0));
            answer["mentions"] = mentions.collect();
        }
        answer
    }
}

impl GatewayCommand for ChannelReaders {
    /// Like `channel_read`: a kick whose commit is still open has not happened.
    const NEEDS_SETTLED: bool = false;

    fn run(self, worker: &Worker<'_>, store: &Store<'_>) -> Reply {
        if !valid_id(&self.channel)
            || !(1..=MAX_ASKED).contains(&self.sessions.len())
            || self.messages.is_some_and(|span| !span.valid())
        {
            return Err(Failure::Invalid);
        }
        store.stored_nothing();
        let grants = worker.live(store, &self.sessions)?;
        let people: BTreeSet<_> = grants
            .iter()
            .flatten()
            .map(|grant| grant.member.as_str())
            .collect();
        if people.is_empty() {
            return Ok(self.answer(&vec![None; grants.len()]));
        }
        let keys: Vec<Bson> = people
            .iter()
            .map(|id| key(store.scope, id).into())
            .collect();
        let mut session = store.client.start_session().run().map_err(classify)?;
        let deadline = store
            .attempt
            .clone()
            .unwrap_or_else(|| Attempt::within(DEFAULT_TIME));
        let db = &store.db;
        let readers: Vec<Option<usize>> = run_transaction(db, &mut session, &deadline, |session| {
            store
                .read(session, "policies", rows::key(store.scope))?
                .ok_or_else(corrupt)?;
            let config = store.roles(session)?;
            let (owner, owner_generation) = store.ownership_binding(session)?;
            if !config.channels.iter().any(|entry| entry.id == self.channel) {
                return Ok(vec![None; grants.len()]);
            }
            store.still_wanted()?;
            let mut cursor = store
                .db
                .collection::<Document>("members")
                .find(doc! {"_id": {"$in": &keys}})
                .session(&mut *session)
                .run()?;
            let mut active = HashMap::new();
            for row in cursor.iter(session) {
                let row = row?;
                let id = row
                    .get_document("_id")
                    .and_then(|key| key.get_str("member"))
                    .map_err(|_| corrupt())?;
                exact_key(&row, key(store.scope, id))?;
                if let Membership::Active { generation, .. } = rows::membership(
                    Member {
                        scope: store.scope,
                        id,
                    },
                    Some(&row),
                )
                .map_err(|_| corrupt())?
                {
                    let discord_id = rows::discord_id(&row).map_err(|_| corrupt())?;
                    active.insert(id.to_owned(), (generation, discord_id));
                }
            }
            let alerts = match self.messages {
                Some(span) => store.alerts(session, &self.channel, span)?,
                None => Vec::new(),
            };
            grants
                .iter()
                .map(|grant| {
                    // The same rules as for every command of a signed-in member. A
                    // running timeout leaves the right to read, so it is not asked for.
                    let Some(grant) = grant.as_ref().filter(|grant| grant.deadline.live()) else {
                        return Ok(None);
                    };
                    let current =
                        active
                            .get(&grant.member)
                            .is_some_and(|(generation, discord_id)| {
                                *generation == grant.revision
                                    && (grant.discord_id.is_none()
                                        || grant.discord_id == *discord_id)
                            });
                    if !current || owner == grant.member && owner_generation != grant.revision {
                        return Ok(None);
                    }
                    let actor = Some((grant.member.as_str(), grant.revision));
                    let may = roles::can_read(&config, actor, Some(&owner), &self.channel)
                        .map_err(|_| corrupt())?;
                    Ok(may.then(|| mine(&alerts, &config, &grant.member, grant.revision)))
                })
                .collect()
        })
        .map_err(classify)?;
        Ok(self.answer(&readers))
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[gateway::<ChannelReaders>()],
    collections: &[],
};
