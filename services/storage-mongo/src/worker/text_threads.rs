//! Public threads inherit the permissions of their text or announcement parent.
use super::{
    chat::MessageId,
    corrupt,
    forum::Access,
    schema::{Index, Kind},
    Channel, ClientSession, Document, Failure, MongoResult, Store,
};
use intercord_storage::roles;
use mongodb::bson::doc;

pub(super) const SOURCES: &str = "thread_sources";

macro_rules! list_index {
    ($order:literal) => {
        Index {
            keys: &[
                ("_id.origin", 1),
                ("_id.community", 1),
                ("channel", 1),
                ("archived", 1),
                ("pinned", -1),
                ($order, -1),
                ("_id.thread", -1),
            ],
            kind: Kind::Plain,
            required: false,
        }
    };
}

pub(super) const INDEXES: &[Index] = &[list_index!("activityOrder"), list_index!("createdOrder")];

pub(super) fn parent(entry: &Channel) -> bool {
    matches!(entry.kind.as_str(), "text" | "announcement")
}

pub(super) fn holds(access: &Access<'_>, entry: &Channel, required: u64) -> MongoResult<bool> {
    let bits = roles::channel_bits(
        access.config,
        Some((access.member, access.generation)),
        Some(access.owner),
        &entry.id,
    )
    .map_err(|_| corrupt())?;
    Ok(bits & required == required)
}

impl Store<'_> {
    pub(super) fn available_source(
        &self,
        session: &mut ClientSession,
        channel: &str,
        source: MessageId,
    ) -> MongoResult<Result<Document, Failure>> {
        let key = self.message_key(channel, source.0);
        if self.read(session, SOURCES, key.clone())?.is_some() {
            return Ok(Err(Failure::Conflict));
        }
        if self.live_row(session, channel, source.0)?.is_none() {
            return Ok(Err(Failure::NotFound));
        }
        Ok(Ok(key))
    }

    pub(super) fn thread_has_room(
        &self,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<bool> {
        let mut filter = self.scope_filter();
        filter.extend(doc! {"channel": channel, "archived": false, "source": {"$exists": true}});
        let count = self
            .db
            .collection::<Document>("forum_threads")
            .count_documents(filter)
            .limit(1000)
            .session(session)
            .run()?;
        Ok(count < 1000)
    }
}
