//! Who is in a private thread of a text channel.
//!
//! As in Discord, only its members and whoever has `MANAGE_THREADS` see such a
//! thread. Everybody in it may add others unless `invitable` is off, and then
//! only its author and those moderators. The author and the moderators remove
//! members, and anybody may leave. A mention adds whom it names.
//!
//! `thread_members` has one row for each member of each thread. It counts only
//! for the exact membership of the community that it names, and only while the
//! member can read the parent channel. So a departure ends all of them at once,
//! and `ended.rs` removes them later.
use super::{
    audit_log::{Change, PRIVATE_LOG},
    change_request::Request,
    chat::{exact_key, field, timestamp},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    forum::{valid_thread_id, Access, ThreadRow},
    forum_commands::{ForumGrant, ForumPostAccess},
    pairwise, rows,
    schema::{Collection, Index, Kind},
    text_threads::{holds, parent},
    valid_id,
    verify::survey::read,
    wire::{request, Digest},
    Channel, ClientSession, DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
    MAX_GENERATION,
};
use intercord_storage::{
    admission::{Member, Membership},
    roles,
};
use mongodb::bson::{doc, Bson};
use serde::Deserialize;
use serde_json::json;
use std::collections::{BTreeMap, BTreeSet};

mod ended;
pub(super) use ended::keep_removing;

pub(super) const MEMBERS: &str = "thread_members";
pub(super) const STEP: &str = "thread-members";
/// Members of one thread, with its author.
pub(super) const MAX_IN_THREAD: usize = 100;
/// So many threads fit into one query by a list of their keys.
pub(super) const AT_ONCE: usize = 1000;

/// The audit row that each change of a thread's members leaves, in the same
/// transaction. `--verify` knows from them who must be in it.
pub(super) const EVENT: &str = "thread_member_changed";
pub(super) const ADDED: &str = "added";
pub(super) const REMOVED: &str = "removed";
pub(super) const LEFT: &str = "left";
/// The author, with the first message.
pub(super) const STARTED: &str = "started";
pub(super) const MENTIONED: &str = "mentioned";

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ThreadMember>(),
        member::<ThreadMembers>(),
        member::<ThreadLeave>(),
    ],
    collections: &[Collection {
        name: MEMBERS,
        required: false,
        saved: true,
        indexes: &[Index {
            keys: &[
                ("_id.origin", 1),
                ("_id.community", 1),
                ("_id.thread", 1),
                ("_id.member", 1),
            ],
            kind: Kind::Plain,
            required: false,
        }],
        check: read::thread_members,
    }],
};

/// Say whether a member should be in the thread.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ThreadMember {
    pub session: Digest,
    pub thread: String,
    pub member: String,
    /// The membership of the community that the actor saw.
    pub generation: i64,
    pub present: bool,
    pub request_id: String,
}

request!(
    ThreadMember,
    "thread_member",
    optional: [],
    example: { "session": "b".repeat(64), "thread": "thread-1",
        "member": format!("m_{}", "a".repeat(43)), "generation": 1, "present": true,
        "request_id": "request-1" }
);

/// Who is in the thread, in the order in which they came.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ThreadMembers {
    pub session: Digest,
    pub thread: String,
}

request!(
    ThreadMembers,
    "thread_members",
    optional: [],
    example: { "session": "b".repeat(64), "thread": "thread-1" }
);

/// Leave the thread. A command of its own, because it works during a timeout.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ThreadLeave {
    pub session: Digest,
    pub thread: String,
    pub request_id: String,
}

request!(
    ThreadLeave,
    "thread_leave",
    optional: [],
    example: { "session": "b".repeat(64), "thread": "thread-1", "request_id": "request-1" }
);

/// Every command here first asks whether the actor sees the thread at all.
fn visible(thread: &str) -> ForumPostAccess {
    ForumPostAccess::read(thread)
}

impl MemberCommand for ThreadMember {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_thread_id(&self.thread)
            || !pairwise(&self.member)
            || !valid_id(&self.request_id)
            || !(1..=MAX_GENERATION).contains(&self.generation)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        visible(&input.thread)
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (granted, thread): (ForumGrant, ThreadRow),
    ) -> MongoResult<Reply> {
        ctx.store.change_member(ctx, &granted, &thread, input)
    }
}

impl MemberCommand for ThreadMembers {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_thread_id(&self.thread) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        visible(&input.thread)
    }

    fn run(
        _: &Self,
        ctx: &mut Context<'_>,
        (granted, thread): (ForumGrant, ThreadRow),
    ) -> MongoResult<Reply> {
        if thread.invitable.is_none() {
            return Ok(Err(Failure::Invalid));
        }
        let access = granted.access(ctx);
        let rights = Rights::new(&access, &granted.channel, &thread)?;
        let found = ctx.store.members_of(ctx.session, &thread.id)?;
        let mut members: Vec<_> = found.into_iter().map(|(id, at)| (at, id)).collect();
        members.sort_unstable();
        let members = members
            .into_iter()
            .map(|(at, id)| Ok(json!({"id":id, "addedAt":timestamp(at)?})))
            .collect::<MongoResult<Vec<_>>>()?;
        Ok(Ok(json!({"ok":true, "members":members,
            "canAdd":rights.add, "canRemove":rights.remove})))
    }
}

impl MemberCommand for ThreadLeave {
    type Input = Self;
    type Policy = ForumPostAccess;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_thread_id(&self.thread) || !valid_id(&self.request_id) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ForumPostAccess {
        visible(&input.thread)
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (_, thread): (ForumGrant, ThreadRow),
    ) -> MongoResult<Reply> {
        if thread.invitable.is_none() {
            return Ok(Err(Failure::Invalid));
        }
        // Somebody who was invited again since stays in.
        let request = Request::new(&input.request_id, EVENT, LEFT, &json!([thread.id]));
        if let Some(reply) = request.completed(ctx, first_answer)? {
            return Ok(reply);
        }
        let (store, now) = (ctx.store, DateTime::now());
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        // Only a moderator sees a thread without being in it.
        let inside = store.is_in(ctx.session, actor.0, actor.1, &thread)?;
        let mut order = None;
        if inside {
            order = Some(store.next_order(ctx.session)?);
            store.remove_member(ctx.session, actor.0, &thread)?;
        }
        request.record(ctx, details(&thread, actor, order, now))?;
        Ok(Ok(json!({"ok":true, "changed":inside})))
    }
}

/// What the actor may do with the members of a thread that they see.
struct Rights {
    manage: bool,
    /// Whether the audit log says what they do here.
    moderates: bool,
    add: bool,
    remove: bool,
}

impl Rights {
    fn new(access: &Access<'_>, entry: &Channel, thread: &ThreadRow) -> MongoResult<Self> {
        let manage = holds(access, entry, roles::MANAGE_THREADS)?;
        let trusted = manage || thread.author == access.member;
        let open = manage || !thread.locked;
        Ok(Self {
            manage,
            moderates: manage && thread.author != access.member,
            add: open
                && (trusted || thread.invitable == Some(true))
                && holds(access, entry, roles::SEND_MESSAGES_IN_THREADS)?,
            remove: open && trusted,
        })
    }
}

/// A row of `thread_members`.
pub(super) struct InThread {
    pub(super) member: String,
    pub(super) channel: String,
    pub(super) thread: String,
    pub(super) generation: i64,
    /// Who added them. The author adds themselves.
    pub(super) by: String,
    pub(super) at: DateTime,
}

impl Layout<'_> {
    /// Every row of one member in the community, or in one channel.
    fn rows_of(&self, member: &str, channel: Option<&str>) -> Document {
        let mut first = rows::key(self.scope);
        first.insert("member", member);
        if let Some(channel) = channel {
            first.insert("channel", channel);
        }
        let mut last = first.clone();
        let next = channel.map_or("channel", |_| "thread");
        last.insert(next, Bson::MaxKey);
        doc! {"_id":{"$gte":first, "$lt":last}}
    }

    fn in_thread_key(&self, member: &str, channel: &str, thread: &str) -> Document {
        let mut key = rows::key(self.scope);
        key.extend(doc! {"member":member, "channel":channel, "thread":thread});
        key
    }

    pub(super) fn in_thread(&self, row: &Document) -> MongoResult<InThread> {
        let key = row.get_document("_id").map_err(|_| corrupt())?;
        let found = InThread {
            member: field(key, "member")?.to_owned(),
            channel: field(key, "channel")?.to_owned(),
            thread: field(key, "thread")?.to_owned(),
            generation: row.get_i64("generation").map_err(|_| corrupt())?,
            by: field(row, "by")?.to_owned(),
            at: *row.get_datetime("addedAt").map_err(|_| corrupt())?,
        };
        exact_key(
            row,
            self.in_thread_key(&found.member, &found.channel, &found.thread),
        )?;
        timestamp(found.at)?;
        if row.len() != 4
            || found.generation < 1
            || !pairwise(&found.member)
            || !pairwise(&found.by)
            || !valid_id(&found.channel)
            || !valid_thread_id(&found.thread)
        {
            return Err(corrupt());
        }
        Ok(found)
    }
}

impl Store<'_> {
    /// Whether this private thread exists for the actor, who can read its
    /// channel.
    pub(super) fn sees_private(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        thread: &ThreadRow,
    ) -> MongoResult<bool> {
        Ok(holds(access, entry, roles::MANAGE_THREADS)?
            || self.is_in(session, access.member, access.generation, thread)?)
    }

    fn is_in(
        &self,
        session: &mut ClientSession,
        member: &str,
        generation: i64,
        thread: &ThreadRow,
    ) -> MongoResult<bool> {
        let key = self.in_thread_key(member, &thread.channel, &thread.id);
        let Some(row) = self.read(session, MEMBERS, key)? else {
            return Ok(false);
        };
        Ok(self.in_thread(&row)?.generation == generation)
    }

    /// The private threads of a channel that the actor is in.
    pub(super) fn joined_threads(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        channel: &str,
    ) -> MongoResult<Vec<String>> {
        let mut filter = self.rows_of(access.member, Some(channel));
        filter.insert("generation", access.generation);
        let mut cursor = self
            .db
            .collection::<Document>(MEMBERS)
            .find(filter)
            .projection(doc! {"_id.thread":1})
            .session(&mut *session)
            .run()?;
        cursor
            .iter(session)
            .map(|row| {
                let row = row?;
                let key = row.get_document("_id").map_err(|_| corrupt())?;
                Ok(field(key, "thread")?.to_owned())
            })
            .collect()
    }

    /// Which of these threads, each with its channel, the actor is in.
    pub(super) fn inside_of(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        threads: &[(&str, &str)],
    ) -> MongoResult<Vec<String>> {
        let mut inside = Vec::new();
        for part in threads.chunks(AT_ONCE) {
            let keys = part.iter();
            let keys = keys.map(|(channel, id)| self.in_thread_key(access.member, channel, id));
            let keys: Vec<_> = keys.collect();
            let mut cursor = self
                .db
                .collection::<Document>(MEMBERS)
                .find(doc! {"_id":{"$in":keys}, "generation":access.generation})
                .session(&mut *session)
                .run()?;
            for row in cursor.iter(session) {
                inside.push(self.in_thread(&row?)?.thread);
            }
        }
        Ok(inside)
    }

    /// Filters for the entries about private threads in the audit log that the
    /// reader sees: those of every thread that exists for them now. It starts at
    /// the entries in this range of the log, however many threads they are in.
    pub(super) fn private_views(
        &self,
        ctx: &mut Context<'_>,
        range: &Document,
    ) -> MongoResult<Vec<Document>> {
        let config = ctx.roles()?;
        let (owner, owner_generation) = self.ownership_binding(ctx.session)?;
        let access = Access {
            config: &config,
            owner: &owner,
            owner_generation,
            member: &ctx.actor.member,
            generation: ctx.actor.revision,
        };
        let (mut managed, mut others) = (Vec::new(), Vec::new());
        for entry in config.channels.iter().filter(|entry| parent(entry)) {
            if !self.can_enter(&access, entry, access.member, access.generation)? {
                continue;
            }
            if holds(&access, entry, roles::MANAGE_THREADS)? {
                managed.push(&entry.id);
            } else {
                others.push(&entry.id);
            }
        }
        let mut views = Vec::new();
        if !managed.is_empty() {
            views.push(doc! {"channel":{"$in":managed}});
        }
        let mut named = Vec::new();
        if !others.is_empty() {
            let mut cursor = self
                .db
                .collection::<Document>(PRIVATE_LOG)
                .aggregate([
                    doc! {"$match":{"_id":range, "channel":{"$in":&others}}},
                    doc! {"$group":{"_id":{"channel":"$channel", "thread":"$target"}}},
                ])
                .session(&mut *ctx.session)
                .run()?;
            for row in cursor.iter(ctx.session) {
                let row = row?;
                let key = row.get_document("_id").map_err(|_| corrupt())?;
                let channel = field(key, "channel")?.to_owned();
                named.push((channel, field(key, "thread")?.to_owned()));
            }
        }
        let named = named.iter();
        let named: Vec<_> = named
            .map(|(channel, id)| (channel.as_str(), id.as_str()))
            .collect();
        let threads = self.inside_of(ctx.session, &access, &named)?;
        for threads in threads.chunks(AT_ONCE) {
            views.push(doc! {"channel":{"$in":&others}, "target":{"$in":threads}});
        }
        Ok(views)
    }

    /// The members of a thread and when they came. A row from an earlier
    /// membership counts for nothing.
    fn members_of(
        &self,
        session: &mut ClientSession,
        thread: &str,
    ) -> MongoResult<BTreeMap<String, DateTime>> {
        let mut filter = self.scope_filter();
        filter.insert("_id.thread", thread);
        let mut cursor = self
            .db
            .collection::<Document>(MEMBERS)
            .find(filter)
            .session(&mut *session)
            .run()?;
        let found = cursor
            .iter(session)
            .map(|row| self.in_thread(&row?))
            .collect::<MongoResult<Vec<_>>>()?;
        let names = found.iter().map(|row| row.member.clone()).collect();
        let active = self.generations(session, &names)?;
        Ok(found
            .into_iter()
            .filter(|row| active.get(&row.member) == Some(&row.generation))
            .map(|row| (row.member, row.at))
            .collect())
    }

    /// The active ones of these members, with their membership.
    fn generations(
        &self,
        session: &mut ClientSession,
        members: &BTreeSet<String>,
    ) -> MongoResult<BTreeMap<String, i64>> {
        if members.is_empty() {
            return Ok(BTreeMap::new());
        }
        let scope = self.scope;
        let keys = members
            .iter()
            .map(|id| rows::member_key(Member { scope, id }));
        let keys: Vec<_> = keys.collect();
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let mut active = BTreeMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let id = field(row.get_document("_id").map_err(|_| corrupt())?, "member")?;
            let member = Member { scope, id };
            exact_key(&row, rows::member_key(member))?;
            if let Membership::Active { generation, .. } =
                rows::membership(member, Some(&row)).map_err(|_| corrupt())?
            {
                active.insert(id.to_owned(), generation);
            }
        }
        Ok(active)
    }

    fn insert_member(
        &self,
        session: &mut ClientSession,
        thread: &ThreadRow,
        (member, generation): (&str, i64),
        by: &str,
        now: DateTime,
    ) -> MongoResult<()> {
        let key = self.in_thread_key(member, &thread.channel, &thread.id);
        self.db
            .collection::<Document>(MEMBERS)
            .replace_one(
                doc! {"_id":&key},
                doc! {"_id":&key, "generation":generation, "by":by, "addedAt":now},
            )
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    fn remove_member(
        &self,
        session: &mut ClientSession,
        member: &str,
        thread: &ThreadRow,
    ) -> MongoResult<()> {
        let key = self.in_thread_key(member, &thread.channel, &thread.id);
        self.db
            .collection::<Document>(MEMBERS)
            .delete_one(doc! {"_id":key})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Put the author of a new private thread and whom its first message
    /// mentions into it.
    pub(super) fn open_private(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        thread: &ThreadRow,
        content: &str,
        now: DateTime,
    ) -> MongoResult<()> {
        let author = (access.member, access.generation);
        let step = (STARTED, thread.starter_seq, now);
        self.bring_in(session, access, thread, author, step)?;
        self.add_mentioned(session, access, entry, thread, content, now)
    }

    /// As in Discord, a mention in a private thread invites. It adds nobody
    /// whom its writer could not add by hand. A role comes in as a whole or not
    /// at all, and `@everyone` only means those who are in already.
    pub(super) fn add_mentioned(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        thread: &ThreadRow,
        content: &str,
        now: DateTime,
    ) -> MongoResult<()> {
        let rights = Rights::new(access, entry, thread)?;
        if thread.invitable.is_none() || !rights.add {
            return Ok(());
        }
        let roles_too = holds(access, entry, roles::MENTION_EVERYONE)?;
        let groups = self.mentioned_groups(session, access.config, content, roles_too)?;
        if groups.is_empty() {
            return Ok(());
        }
        let mut changes = Vec::new();
        let mut inside: BTreeSet<_> = self.members_of(session, &thread.id)?.into_keys().collect();
        for group in groups {
            let new = group.difference(&inside).cloned().collect();
            let mut new = self.generations(session, &new)?;
            for (member, generation) in std::mem::take(&mut new) {
                if self.can_enter(access, entry, &member, generation)? {
                    new.insert(member, generation);
                }
            }
            if inside.len() + new.len() > MAX_IN_THREAD {
                continue;
            }
            for (member, generation) in new {
                let target = (member.as_str(), generation);
                let step = (MENTIONED, thread.activity_order, now);
                self.bring_in(session, access, thread, target, step)?;
                changes.push(Change::new("member", None, Some(member.clone())));
                inside.insert(member);
            }
        }
        if !rights.moderates {
            return Ok(());
        }
        self.log_private(session, access.member, (&entry.id, &thread.id), changes)
    }

    fn can_enter(
        &self,
        access: &Access<'_>,
        entry: &Channel,
        member: &str,
        generation: i64,
    ) -> MongoResult<bool> {
        let member = Some((member, generation));
        roles::can_read(access.config, member, Some(access.owner), &entry.id).map_err(|_| corrupt())
    }

    fn change_member(
        &self,
        ctx: &mut Context<'_>,
        granted: &ForumGrant,
        thread: &ThreadRow,
        input: &ThreadMember,
    ) -> MongoResult<Reply> {
        let access = granted.access(ctx);
        let (entry, target) = (&granted.channel, (input.member.as_str(), input.generation));
        let action = if input.present { ADDED } else { REMOVED };
        let content = json!([thread.id, target.0, target.1]);
        let request = Request::new(&input.request_id, EVENT, action, &content);
        if let Some(reply) = request.completed(ctx, first_answer)? {
            return Ok(reply);
        }
        let rights = Rights::new(&access, entry, thread)?;
        let allowed = if input.present {
            rights.add
        } else {
            rights.remove || input.member == access.member
        };
        if !allowed {
            return Ok(Err(Failure::Denied));
        }
        if thread.invitable.is_none() {
            return Ok(Err(Failure::Invalid));
        }
        let now = DateTime::now();
        if !rights.manage {
            if let Some(limit) = self.changes_limited(ctx.session, &entry.id, access.member, now)? {
                return Ok(Err(Failure::RateLimited(limit)));
            }
        }
        // The actor meant one membership. Whoever came back since is not in it.
        let names = BTreeSet::from([input.member.clone()]);
        let current = self.generations(ctx.session, &names)?;
        let current = current.get(&input.member).copied();
        if current.is_some_and(|generation| generation != input.generation) {
            return Ok(Err(Failure::Conflict));
        }
        let inside = self.members_of(ctx.session, &thread.id)?;
        let changes = inside.contains_key(&input.member) != input.present;
        if changes && input.present {
            // One answer for both, so that it says nothing about their rights.
            if current.is_none() || !self.can_enter(&access, entry, target.0, target.1)? {
                return Ok(Err(Failure::NotFound));
            }
            if inside.len() >= MAX_IN_THREAD {
                return Ok(Err(Failure::TooMany));
            }
        }
        if !rights.manage {
            self.count_change(ctx.session, &entry.id, access.member, now)?;
        }
        if !changes {
            request.record(ctx, details(thread, target, None, now))?;
            return Ok(Ok(json!({"ok":true, "changed":false})));
        }
        let order = self.next_order(ctx.session)?;
        if input.present {
            self.insert_member(ctx.session, thread, target, access.member, now)?;
        } else {
            self.remove_member(ctx.session, target.0, thread)?;
        }
        if rights.moderates {
            let member = Some(input.member.clone());
            let change = if input.present {
                Change::new("member", None, member)
            } else {
                Change::new("member", member, None)
            };
            let place = (entry.id.as_str(), thread.id.as_str());
            self.log_private(ctx.session, access.member, place, vec![change])?;
        }
        request.record(ctx, details(thread, target, Some(order), now))?;
        Ok(Ok(json!({"ok":true, "changed":true})))
    }

    /// Move the shared counter, which departures and every change of rights
    /// write too, so one of the two runs again and sees the other. Returns the
    /// place of this change among all others of the community.
    fn next_order(&self, session: &mut ClientSession) -> MongoResult<i64> {
        let seen = self.counter(session)?;
        self.advance(session, seen, doc! {"next":1_i64})?;
        seen.checked_add(1).ok_or_else(corrupt)
    }

    /// Put somebody in without a request of their own: the author of a new
    /// thread, or whom a message mentions. `order` is the number of the message.
    fn bring_in(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        thread: &ThreadRow,
        target: (&str, i64),
        (action, order, now): (&str, i64, DateTime),
    ) -> MongoResult<()> {
        self.insert_member(session, thread, target, access.member, now)?;
        let mut key = rows::key(self.scope);
        key.extend(doc! {"event":EVENT, "order":order, "member":target.0});
        let mut row = doc! {
            "_id":key, "event":EVENT, "action":action, "actor":access.member,
            "actorGeneration":access.generation,
        };
        row.extend(details(thread, target, Some(order), now));
        self.db
            .collection::<Document>("audit")
            .insert_one(row)
            .session(session)
            .run()?;
        Ok(())
    }
}

/// What the audit row of every change of a thread's members says. One without
/// an order changed nothing, and only answers the same request again.
fn details(
    thread: &ThreadRow,
    (member, generation): (&str, i64),
    order: Option<i64>,
    now: DateTime,
) -> Document {
    let mut row = doc! {
        "createdAt":now, "channel":&thread.channel, "thread":&thread.id, "member":member,
        "generation":generation,
    };
    if let Some(order) = order {
        row.insert("order", order);
    }
    row
}

fn first_answer(row: &Document) -> MongoResult<serde_json::Value> {
    Ok(json!({"ok":true, "changed":row.contains_key("order")}))
}
