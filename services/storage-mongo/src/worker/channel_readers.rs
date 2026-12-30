//! Which of many signed-in members may read one channel.
//!
//! One new message concerns everybody who is online. Asking `channel_read` for
//! each of them would fill the one queue that all requests share.
use super::{
    chat::exact_key,
    corrupt,
    dispatch::{gateway, Feature, GatewayCommand, Worker},
    rows, valid_id,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::{classify, run_transaction, Attempt, Store, DEFAULT_TIME};
use intercord_storage::{
    admission::{Member, Membership, Scope},
    roles,
};
use mongodb::bson::{doc, Bson, Document};
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeSet, HashMap};

/// The gateway splits a longer list. Each part is one snapshot.
const MAX_ASKED: usize = 256;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelReaders {
    pub channel: String,
    pub sessions: Vec<Digest>,
}

request!(
    ChannelReaders,
    "channel_readers",
    optional: [],
    example: { "channel": "general", "sessions": ["b".repeat(64)] }
);

fn key(scope: Scope<'_>, id: &str) -> Document {
    rows::member_key(Member { scope, id })
}

impl GatewayCommand for ChannelReaders {
    /// Like `channel_read`: a kick whose commit is still open has not happened.
    const NEEDS_SETTLED: bool = false;

    fn run(self, worker: &Worker<'_>, store: &Store<'_>) -> Reply {
        if !valid_id(&self.channel) || !(1..=MAX_ASKED).contains(&self.sessions.len()) {
            return Err(Failure::Invalid);
        }
        store.stored_nothing();
        let grants = worker.live(&self.sessions);
        let people: BTreeSet<_> = grants
            .iter()
            .flatten()
            .map(|grant| grant.member.as_str())
            .collect();
        if people.is_empty() {
            return Ok(json!({"ok": true, "allowed": vec![false; grants.len()]}));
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
        let allowed: Vec<bool> = run_transaction(&mut session, &deadline, |session| {
            store
                .read(session, "policies", rows::key(store.scope))?
                .ok_or_else(corrupt)?;
            let config = store.roles(session)?;
            let (owner, owner_generation) = store.ownership_binding(session)?;
            if !config.channels.iter().any(|entry| entry.id == self.channel) {
                return Ok(vec![false; grants.len()]);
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
            grants
                .iter()
                .map(|grant| {
                    // The same rules as for every command of a signed-in member. A
                    // running timeout leaves the right to read, so it is not asked for.
                    let Some(grant) = grant.as_ref().filter(|grant| grant.deadline.live()) else {
                        return Ok(false);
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
                        return Ok(false);
                    }
                    let actor = Some((grant.member.as_str(), grant.revision));
                    roles::can_read(&config, actor, Some(&owner), &self.channel)
                        .map_err(|_| corrupt())
                })
                .collect()
        })
        .map_err(classify)?;
        Ok(json!({"ok": true, "allowed": allowed}))
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[gateway::<ChannelReaders>()],
    collections: &[],
};
