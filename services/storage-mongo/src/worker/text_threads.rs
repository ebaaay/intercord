//! Threads inherit the permissions of their text or announcement parent. Who is
//! in a private one is in `thread_members.rs`.
use super::{
    chat::{field, Message, MessageId},
    corrupt,
    forum::{can_read, Access, ThreadRow, Visibility},
    schema::{Index, Kind},
    thread_archive, Channel, ClientSession, DateTime, Document, Failure, MongoResult, Store,
};
use intercord_storage::roles;
use mongodb::bson::doc;
use std::collections::{BTreeMap, BTreeSet};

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

pub(super) const INDEXES: &[Index] = &[
    list_index!("activityOrder"),
    list_index!("createdOrder"),
    // Finds the open threads among many that have closed by themselves.
    Index {
        keys: &[
            ("_id.origin", 1),
            ("_id.community", 1),
            ("channel", 1),
            ("archived", 1),
            ("archivesAt", 1),
            ("_id.thread", 1),
        ],
        kind: Kind::Plain,
        required: false,
    },
];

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

/// Whether a member may write in the threads of a channel, which starting one
/// needs too.
pub(super) fn may_write(access: &Access<'_>, entry: &Channel) -> MongoResult<bool> {
    Ok(can_read(access.config, access, entry)?
        && holds(access, entry, roles::SEND_MESSAGES_IN_THREADS)?)
}

/// Whether a member who may write in threads may also start one.
pub(super) fn may_start(access: &Access<'_>, entry: &Channel, private: bool) -> MongoResult<bool> {
    let needed = if private {
        roles::CREATE_PRIVATE_THREADS
    } else {
        roles::CREATE_PUBLIC_THREADS
    };
    holds(access, entry, needed)
}

/// Whether a member who can read the channel may manage the threads of others.
pub(super) fn may_manage(access: &Access<'_>, entry: &Channel) -> MongoResult<bool> {
    holds(access, entry, roles::MANAGE_THREADS)
}

/// The member directory shows these, so they must say what the commands do.
pub(super) fn rights(
    access: &Access<'_>,
    entry: &Channel,
) -> MongoResult<[(&'static str, bool); 4]> {
    let writes = may_write(access, entry)?;
    // As in Discord, an announcement channel has no private threads, and a public one
    // starts only from a message there.
    let text = entry.kind == "text";
    Ok([
        (
            "canCreatePublicThreads",
            writes && may_start(access, entry, false)?,
        ),
        (
            "canCreatePrivateThreads",
            writes && text && may_start(access, entry, true)?,
        ),
        ("canSendInThreads", writes),
        (
            "canManageThreads",
            can_read(access.config, access, entry)? && may_manage(access, entry)?,
        ),
    ])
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

    /// Put the thread below each message that started one. Only public ones start from
    /// a message, and whoever reads the channel reads those. The same message may be
    /// there twice: in the page and among what changed.
    pub(super) fn add_threads(
        &self,
        session: &mut ClientSession,
        channel: &str,
        mut messages: Vec<(i64, &mut Message)>,
    ) -> MongoResult<()> {
        let sequences: BTreeSet<_> = messages.iter().map(|(seq, _)| *seq).collect();
        let keys = sequences.iter().map(|seq| self.message_key(channel, *seq));
        let mut started = BTreeMap::new();
        for row in self.rows_of(session, SOURCES, keys.collect())? {
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let seq = key.get_i64("seq").map_err(|_| corrupt())?;
            started.insert(field(&row, "thread")?.to_owned(), seq);
        }
        let keys = started.keys().map(|thread| self.thread_key(thread));
        let now = DateTime::now();
        let mut shown = BTreeMap::new();
        for row in self.rows_of(session, "forum_threads", keys.collect())? {
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let id = field(key, "thread")?;
            let mut thread = self.parse_thread(&row, id)?;
            let seq = started.get(id).copied().ok_or_else(corrupt)?;
            if thread.visibility != Visibility::Public
                || thread.channel != channel
                || thread.source != Some(MessageId(seq))
            {
                return Err(corrupt());
            }
            thread.close_by(now);
            shown.insert(seq, self.thread_value(&thread)?);
        }
        if shown.len() != started.len() {
            return Err(corrupt());
        }
        for (seq, message) in &mut messages {
            message.thread = shown.get(seq).cloned();
        }
        Ok(())
    }

    fn rows_of(
        &self,
        session: &mut ClientSession,
        collection: &str,
        keys: Vec<Document>,
    ) -> MongoResult<Vec<Document>> {
        if keys.is_empty() {
            return Ok(Vec::new());
        }
        let rows = self.db.collection::<Document>(collection);
        let mut found = rows
            .find(doc! {"_id": {"$in": keys}})
            .session(&mut *session)
            .run()?;
        found.iter(session).collect()
    }

    /// Whether one more thread can be open: 1,000 public ones in the channel, and
    /// 100 private ones of each author, while they are in it. A shared limit would
    /// tell everybody how many private threads there are.
    pub(super) fn thread_has_room(
        &self,
        session: &mut ClientSession,
        channel: &str,
        private_of: Option<&Access<'_>>,
    ) -> MongoResult<bool> {
        let mut filter = self.scope_filter();
        filter.extend(doc! {"channel": channel, "source": {"$exists": true}});
        filter.extend(thread_archive::open(DateTime::now()));
        let threads = self.db.collection::<Document>("forum_threads");
        // In the order of the one index that leaves out what has closed by itself.
        // Without it, MongoDB may choose another and read all of that too.
        let order = doc! {"archivesAt": 1};
        let Some(author) = private_of else {
            filter.insert("visibility", "public");
            let mut last = threads
                .find(filter)
                .projection(doc! {"_id": 1})
                .sort(order)
                .skip(999)
                .limit(1)
                .session(&mut *session)
                .run()?;
            return Ok(last.next(session).transpose()?.is_none());
        };
        filter.extend(doc! {"visibility": "private", "author": author.member});
        let mut found = threads
            .find(filter)
            .projection(doc! {"_id": 1})
            .sort(order)
            .session(&mut *session)
            .run()?;
        let ids = found
            .iter(session)
            .map(|row| {
                let row = row?;
                let key = row.get_document("_id").map_err(|_| corrupt())?;
                Ok(field(key, "thread")?.to_owned())
            })
            .collect::<MongoResult<Vec<_>>>()?;
        let ids: Vec<_> = ids.iter().map(|id| (channel, id.as_str())).collect();
        Ok(self.inside_of(session, author, &ids)?.len() < 100)
    }

    /// The same for a closed thread. Only the author of a private one hears about
    /// their limit, so others can always reopen it.
    pub(super) fn can_reopen(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        thread: &ThreadRow,
    ) -> MongoResult<bool> {
        let private = thread.invitable.is_some();
        if private && thread.author != access.member {
            return Ok(true);
        }
        let author = private.then_some(access);
        self.thread_has_room(session, &thread.channel, author)
    }
}
