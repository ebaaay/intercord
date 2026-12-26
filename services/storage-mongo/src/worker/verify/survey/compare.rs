//! Compare the rows with each other, once all have been read.
use super::{
    Change, Details, ForumWrite, Hash, Name, Older, State, Survey, Upload, NO_ROW, OLDER,
    UNREADABLE,
};
use crate::{
    rows::TimeoutReceipt,
    worker::{attachment, MAX_MEMBERS},
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles;
use mongodb::{bson::DateTime, error::Result as MongoResult};
use std::{
    collections::{hash_map::Entry, BTreeMap, HashMap, HashSet},
    io,
};

/// A counter below this has gone up by one or two at a time.
const COUNTED: i64 = 1 << 53;

/// The collection that is damaged, and how.
type Problem = (&'static str, &'static str);

impl Survey<'_> {
    pub(in crate::worker) fn compare(&mut self) {
        self.older = self.older_data();
        for ((collection, what, _), count) in OLDER.into_iter().zip(self.older.counts()) {
            if count > 0 {
                self.notes.insert((collection, what), count);
            }
        }
        let problems = [
            self.single_rows(),
            self.roles(),
            self.people(),
            self.owner(),
            self.moderation(),
            self.invites(),
            self.messages(),
            self.uploads(),
            self.forum(),
        ];
        self.add(problems.into_iter().flatten());
    }

    /// What workers from before 2026-12-26 stored differently, and the worker
    /// still accepts.
    fn older_data(&self) -> Older {
        let receipts = self.timeouts_by_member();
        let pairs = receipts.values().flat_map(|all| all.windows(2));
        let uploads = self.uploads_without_receipt();
        Older {
            upload_receipts: uploads.iter().filter(|older| **older).count() as u64,
            channel_records: self.channels_without_tombstone().len() as u64,
            timeout_numbers: pairs.filter(|pair| restarted(pair[0], pair[1])).count() as u64,
        }
    }

    /// Nobody writes older data any more. So if there is more of it than in an
    /// earlier backup, what looks like it was lost since.
    pub(in crate::worker) fn compare_older(&mut self, before: &Older) {
        let counts = self.older.counts().into_iter().zip(before.counts());
        for ((collection, _, lost), (now, before)) in OLDER.into_iter().zip(counts) {
            if now > before {
                self.problems.insert((collection, lost), now - before);
            }
        }
    }

    fn add(&mut self, problems: impl IntoIterator<Item = Problem>) {
        for (collection, what) in problems {
            self.problem(collection, what);
        }
    }

    /// Whether the collection has a row that the worker cannot read. Such a row
    /// is reported once, not also as missing.
    fn unread(&self, collection: &'static str) -> bool {
        self.problems.contains_key(&(collection, UNREADABLE))
    }

    fn single_rows(&self) -> Vec<Problem> {
        [
            ("policies", self.joins.is_some()),
            ("community_settings", self.settings),
            ("chat_counters", self.counter.is_some()),
            ("role_config", self.config.is_some()),
            // The first join creates it.
            (
                "ownership",
                self.owner.is_some() || self.joins.is_none_or(|joins| joins == 0),
            ),
        ]
        .into_iter()
        .filter(|(name, found)| !found && !self.unread(name))
        .map(|(name, _)| (name, NO_ROW))
        .collect()
    }

    fn roles(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let Some(config) = &self.config else {
            return problems;
        };
        let active = |member: &str| {
            let person = self.person(member)?;
            person.active.then_some(person.generation)
        };
        if roles::validate(config, active).is_err() {
            problems.push(("role_config", "roles or channels that the worker refuses"));
        }
        if self.role_changes.last() > Some(&config.revision) {
            problems.push(("role_config", "a revision older than the audit history"));
        }
        if self.removed.values().any(|at| *at > config.revision) {
            problems.push(("role_config", "a revision older than a removed channel"));
        }
        for channel in &config.channels {
            let name = self.names.get(&channel.id);
            if name.is_some_and(|name| self.removed.contains_key(name)) {
                problems.push(("channel_tombstones", "removed channels that still exist"));
            }
        }
        problems
    }

    /// Every join and departure raises a member's generation by one and is in
    /// the audit history.
    fn people(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        if self.people.len() > MAX_MEMBERS as usize {
            problems.push(("members", "more members than the worker accepts"));
        }
        let mut recorded: HashMap<Name, i64> = HashMap::new();
        for ((member, generation), change) in &self.changes {
            match self.people.get(member) {
                Some(person) if *generation <= person.generation => {
                    *recorded.entry(*member).or_default() += 1;
                    if *generation == person.generation
                        && person.active != (*change == Change::Joined)
                    {
                        problems.push(("members", "members whose last change is another one"));
                    }
                }
                Some(_) => problems.push(("members", "members older than the audit history")),
                None => problems.push(("members", "members who are missing")),
            }
        }
        for (member, person) in &self.people {
            if recorded.get(member).copied().unwrap_or(0) != person.generation {
                problems.push(("audit", "members with joins or departures that are missing"));
            }
        }
        let joined = self.changes.values().filter(|c| **c == Change::Joined);
        let joined = joined.count() as i64;
        match self.joins {
            Some(joins) if joins < joined => {
                problems.push(("policies", "a join count lower than the audit history"));
            }
            Some(joins) if joins > joined => problems.push(("audit", "joins that are missing")),
            _ => {}
        }
        problems
    }

    fn is_active(&self, member: Name, generation: i64) -> bool {
        self.people
            .get(&member)
            .is_some_and(|person| person.active && person.generation == generation)
    }

    /// Every transfer raises the ownership revision by one and is in the audit
    /// history.
    fn owner(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let Some(owner) = &self.owner else {
            return problems;
        };
        if !self.is_active(owner.member, owner.generation) {
            problems.push(("ownership", "an owner who is not an active member"));
        }
        let last = self.transfers.last_key_value();
        if last.is_some_and(|(revision, _)| *revision > owner.revision) {
            problems.push(("ownership", "an owner older than the audit history"));
        } else if self.transfers.len() as i64 != owner.revision {
            problems.push(("audit", "ownership transfers that are missing"));
        } else if last.is_some_and(|(_, transfer)| transfer.to != (owner.member, owner.generation))
        {
            problems.push(("ownership", "an owner who is not the last recorded one"));
        }
        // Only transfers with a request ID have a receipt.
        let mut answered = HashSet::new();
        for (revision, transfer) in &self.transfer_receipts {
            if self.transfers.get(revision) != Some(transfer) {
                problems.push(("audit", "transfer receipts that differ from their transfer"));
            } else if !answered.insert(revision) {
                problems.push(("audit", "ownership transfers with two receipts"));
            }
        }
        for consent in &self.consents {
            if !self.is_active(consent.member, consent.generation) {
                problems.push(("ownership_consents", "consents of someone who has left"));
            }
            if consent.revision > owner.revision {
                problems.push(("ownership_consents", "consents newer than the ownership"));
            }
        }
        problems
    }

    /// A timeout and a kick each have a receipt in the audit history.
    fn moderation(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut timed_out = HashSet::new();
        let receipts = self.timeouts_by_member();
        for record in &self.timeouts {
            timed_out.insert(record.member.as_str());
            match self.person(&record.member) {
                Some(person) if record.generation <= person.generation => {}
                Some(_) => problems.push(("members", "members older than their timeout")),
                None => problems.push(("members", "members who are missing")),
            }
            let receipt = self.timeout_receipts.get(&record.request_id);
            if receipt.is_none_or(|receipt| {
                receipt.target != record.member
                    || receipt.target_generation != record.generation
                    || receipt.until != record.until
                    || receipt.revision != record.revision
            }) {
                problems.push(("member_timeouts", "timeouts that differ from their receipt"));
            }
            // The first timeout has revision zero, and each later one adds one.
            let receipts = receipts.get(record.member.as_str());
            let receipts = receipts.map_or(&[][..], Vec::as_slice);
            let complete = receipts.first().is_some_and(|first| first.revision == 0)
                && receipts.last().map(|last| last.revision) == Some(record.revision)
                && receipts.windows(2).all(|pair| {
                    pair[1].revision == pair[0].revision + 1 || restarted(pair[0], pair[1])
                });
            if !complete {
                problems.push(("audit", "timeouts that are missing"));
            }
        }
        if !self.unread("member_timeouts") {
            for _ in receipts
                .keys()
                .filter(|member| !timed_out.contains(*member))
            {
                problems.push(("member_timeouts", "timeouts that are missing"));
            }
        }
        let mut kicks = HashSet::new();
        for receipt in &self.kicks {
            let kick = self
                .names
                .get(&receipt.target)
                .map(|n| (*n, receipt.revision));
            if kick.and_then(|kick| self.changes.get(&kick)) != Some(&Change::Kicked) {
                problems.push(("audit", "kicks without their departure"));
            }
            kicks.extend(kick);
        }
        for (departure, change) in &self.changes {
            if *change == Change::Kicked && !kicks.contains(departure) {
                problems.push(("audit", "kicks without their receipt"));
            }
        }
        problems
    }

    /// Making an invite and revoking one are in the audit history. Revoking it
    /// and the departure of its maker both remove the row. So does cleaning up
    /// after it was used or expired, so nothing can be said about one that is
    /// gone.
    fn invites(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut seen = HashSet::new();
        for (id, invite) in &self.invites {
            if self.invites_revoked.contains_key(id) || !seen.insert(id) {
                problems.push(("invites", "invites that were revoked or replaced"));
            }
            let Some(invite) = invite else {
                continue;
            };
            match self.invites_created.get(id) {
                None => problems.push(("audit", "new invites that are missing")),
                Some((created, _)) if created != invite => {
                    problems.push(("invites", "invites that differ from the audit history"));
                }
                Some((_, generation)) if !self.is_active(invite.inviter, *generation) => {
                    problems.push(("invites", "invites of someone who has left"));
                }
                Some(_) => {}
            }
        }
        for (id, made) in &self.invites_revoked {
            if *made && !self.invites_created.contains_key(id) {
                problems.push(("audit", "new invites that are missing"));
            }
        }
        problems
    }

    /// Every timeout of each member, in order.
    fn timeouts_by_member(&self) -> HashMap<&str, Vec<&TimeoutReceipt>> {
        let mut members: HashMap<_, Vec<_>> = HashMap::new();
        for receipt in self.timeout_receipts.values() {
            let receipts = members.entry(receipt.target.as_str()).or_default();
            receipts.push(receipt);
        }
        for receipts in members.values_mut() {
            receipts.sort_by_key(|receipt| (receipt.target_generation, receipt.revision));
        }
        members
    }

    /// Channels that only messages name. Workers from before channel tombstones
    /// left no other trace of a removed channel, but they had neither uploads
    /// nor threads. So a message from after the first of those cannot be theirs.
    fn channels_without_tombstone(&self) -> HashSet<Name> {
        let known = self.known_channels();
        let unknown = self.last_message.iter().filter(|(channel, last)| {
            !known.contains(channel)
                && self.config.is_some()
                && self
                    .first_upload_or_thread
                    .is_none_or(|first| **last < first)
        });
        unknown.map(|(channel, _)| *channel).collect()
    }

    /// Whether a channel exists or was removed on purpose.
    fn known_channels(&self) -> HashSet<Name> {
        let channels = self.config.iter().flat_map(|config| &config.channels);
        channels
            .filter_map(|channel| self.names.get(&channel.id))
            .chain(self.removed.keys())
            .copied()
            .collect()
    }

    /// Each message has exactly one receipt, written in its transaction.
    fn messages(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut channels = self.known_channels();
        channels.extend(self.channels_without_tombstone());
        for ((channel, _), message) in &self.messages {
            if !self.people.contains_key(&message.author) {
                problems.push(("messages", "messages of an unknown member"));
            }
            if !channels.contains(channel) {
                problems.push(("messages", "messages in an unknown channel"));
            }
        }
        let mut answered = HashSet::new();
        for receipt in &self.message_receipts {
            let place = (receipt.channel, receipt.seq);
            match self.messages.get(&place) {
                None => problems.push(("messages", "messages that are missing")),
                Some(message)
                    if (message.author, message.hash) != (receipt.author, receipt.hash)
                        || receipt.day.is_some_and(|day| day != message.day) =>
                {
                    problems.push(("messages", "messages that differ from their receipt"));
                }
                Some(_) if !answered.insert(place) => {
                    problems.push(("nonces", "messages with two receipts"));
                }
                Some(_) => {}
            }
        }
        for place in self.messages.keys() {
            if !answered.contains(place) {
                problems.push(("nonces", "messages without a receipt"));
            }
        }
        for shown in &self.shown {
            match self.uploads.get(&shown.file) {
                None => problems.push(("attachments", "uploads that are missing")),
                Some(upload)
                    if upload.author != shown.author
                        || self.names.get(&upload.channel) != Some(&shown.channel)
                        || upload.details != shown.details =>
                {
                    problems.push(("attachments", "uploads that differ from their message"));
                }
                Some(_) => {}
            }
        }
        problems
    }

    /// Each upload has exactly one receipt too. `read_files` compares the
    /// content.
    fn uploads(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let channels = self.known_channels();
        for upload in self.uploads.values() {
            if !self.people.contains_key(&upload.author) {
                problems.push(("attachments", "uploads of an unknown member"));
            }
            let channel = self.names.get(&upload.channel);
            if !channel.is_some_and(|channel| channels.contains(channel)) {
                problems.push(("attachments", "uploads in an unknown channel"));
            }
        }
        for receipt in &self.upload_receipts {
            match self.uploads.get(&receipt.file) {
                None => problems.push(("attachments", "uploads that are missing")),
                Some(upload)
                    if self.names.get(&receipt.author) != Some(&upload.author)
                        || upload.nonce != receipt.nonce =>
                {
                    problems.push(("attachments", "uploads that differ from their receipt"));
                }
                Some(_) => {}
            }
        }
        for _ in self
            .uploads_without_receipt()
            .iter()
            .filter(|older| !**older)
        {
            problems.push(("attachment_nonces", "uploads without a receipt"));
        }
        problems
    }

    /// Uploads that have none, and whether each can be from before receipts.
    /// Those workers kept every file in its row, under an ID made from its
    /// content. Once one upload has a receipt, all later ones must have one.
    fn uploads_without_receipt(&self) -> Vec<bool> {
        let receipts = self.upload_receipts.iter();
        let answered: HashSet<_> = receipts.map(|receipt| receipt.file.as_str()).collect();
        let (with, without): (Vec<_>, Vec<_>) =
            (self.uploads.iter()).partition(|(file, _)| answered.contains(file.as_str()));
        let first = with.into_iter().map(|(_, upload)| upload.created_at).min();
        let older = |upload: &Upload| {
            !upload.in_file
                && upload.named_by_content
                && first.is_none_or(|first| upload.created_at <= first)
        };
        without.iter().map(|(_, upload)| older(upload)).collect()
    }

    fn forum(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let channels = self.known_channels();
        // Everything that must have an audit row, an outbox row and a receipt,
        // with the author and the text of a new message.
        let mut writes: HashMap<ForumWrite, Option<(Name, Hash)>> = HashMap::new();
        // Replies and updates in each thread, and its latest message.
        let mut revisions: HashMap<i64, i64> = HashMap::new();
        let mut latest: HashMap<i64, (i64, DateTime)> = HashMap::new();
        for message in &self.forum_messages {
            let Some(thread) = self.threads.get(&message.thread) else {
                problems.push(("forum_threads", "threads that are missing"));
                continue;
            };
            if !self.people.contains_key(&message.author) {
                problems.push(("forum_messages", "messages of an unknown member"));
            }
            let (id, seq) = (message.thread, message.seq);
            let last = latest.entry(id).or_insert((seq, message.created_at));
            if seq > last.0 {
                *last = (seq, message.created_at);
            }
            if message.starter != (message.seq == thread.starter)
                || message.starter
                    && (message.author, message.created_at) != (thread.author, thread.created_at)
            {
                problems.push(("forum_messages", "messages that differ from their thread"));
            }
            let write = if message.starter {
                ForumWrite::Post { thread: id }
            } else {
                *revisions.entry(id).or_default() += 1;
                let message = seq;
                ForumWrite::Reply {
                    thread: id,
                    message,
                }
            };
            writes.insert(write, Some((message.author, message.facts)));
        }
        let mut updates = HashMap::new();
        // The state after the last update of each thread.
        let mut states: HashMap<i64, (i64, State)> = HashMap::new();
        for (write, origin) in self.audited.iter().chain(&self.queued) {
            let ForumWrite::Update { thread, revision } = *write else {
                continue;
            };
            if self.threads.contains_key(&thread) && writes.insert(*write, None).is_none() {
                *revisions.entry(thread).or_default() += 1;
                let state = origin.state.unwrap_or_default();
                *updates.entry((thread, origin.actor, state)).or_default() += 1;
                let last = states.entry(thread).or_insert((revision, state));
                if revision > last.0 {
                    *last = (revision, state);
                }
            }
        }
        for update in updates.keys().chain(self.updates_answered.keys()) {
            let receipts = self.updates_answered.get(update);
            if self.threads.contains_key(&update.0) && updates.get(update) != receipts {
                problems.push(("forum_nonces", "updates that differ from their receipt"));
            }
        }
        for (thread, facts) in &self.described {
            match self.threads.get(thread) {
                Some(thread) if thread.facts != *facts => {
                    problems.push(("forum_threads", "threads that differ from their receipts"));
                }
                _ => {}
            }
        }
        let mut order = self.queued_order;
        for (id, thread) in &self.threads {
            if !self.people.contains_key(&thread.author) {
                problems.push(("forum_threads", "threads of an unknown member"));
            }
            if !channels.contains(&thread.channel) {
                problems.push(("forum_threads", "threads in an unknown channel"));
            }
            if let Entry::Vacant(post) = writes.entry(ForumWrite::Post { thread: *id }) {
                problems.push(("forum_messages", "first messages that are missing"));
                post.insert(None);
            }
            if states.get(id).map_or(State::default(), |last| last.1) != thread.state {
                problems.push((
                    "forum_threads",
                    "threads that differ from their last update",
                ));
            }
            // Every reply and every update raises the revision by one.
            if revisions.get(id).copied().unwrap_or(0) != thread.revision
                || latest.get(id) != Some(&(thread.activity_order, thread.activity_at))
            {
                problems.push(("forum_threads", "threads with replies or updates missing"));
            }
            order = order.max(thread.activity_order).max(thread.created_order);
        }

        for (write, message) in &writes {
            let thread = self.threads.get(&write.thread());
            for (name, rows) in [("audit", &self.audited), ("outbox", &self.queued)] {
                let Some((origin, thread)) = rows.get(write).zip(thread) else {
                    continue;
                };
                if (origin.channel, origin.private) != (thread.channel, thread.private)
                    || message.is_some_and(|(author, _)| author != origin.actor)
                {
                    problems.push((name, "forum writes that differ from their thread"));
                }
            }
            match (self.audited.get(write), self.queued.get(write)) {
                (Some(audit), Some(queued)) if audit != queued => {
                    problems.push(("outbox", "forum writes that differ from the audit history"));
                }
                (Some(_), Some(_)) => {}
                (None, _) => problems.push(("audit", "forum writes that are missing")),
                (_, None) => problems.push(("outbox", "forum writes that are missing")),
            }
            if matches!(write, ForumWrite::Update { .. }) {
                continue;
            }
            match self.answered.get(write) {
                None => problems.push(("forum_nonces", "forum writes without a receipt")),
                Some(answer) if answer.count != 1 => {
                    problems.push(("forum_nonces", "forum writes with two receipts"));
                }
                Some(answer) if message.is_some_and(|(_, facts)| facts != answer.message) => {
                    problems.push(("forum_messages", "messages that differ from their receipt"));
                }
                Some(_) => {}
            }
        }
        let recorded = self.audited.keys().chain(self.queued.keys());
        for write in recorded.chain(self.answered.keys()) {
            if !writes.contains_key(write) {
                problems.push(match write {
                    ForumWrite::Reply { .. } => ("forum_messages", "replies that are missing"),
                    _ => ("forum_threads", "threads that are missing"),
                });
            }
        }
        for (thread, ..) in self.updates_answered.keys() {
            if !self.threads.contains_key(thread) {
                problems.push(("forum_threads", "threads that are missing"));
            }
        }

        // Every message and forum write advanced the counter in its own
        // transaction: a new thread by two, everything else by one or more. A
        // counter that is too low would give the next thread an ID in use.
        let used =
            self.messages.len() + 2 * self.threads.len() + revisions.values().sum::<i64>() as usize;
        match self.counter {
            Some(counter) if counter < order.max(used as i64) => {
                problems.push(("chat_counters", "a counter lower than the rows it counted"));
            }
            // Numbers that follow the clock have gaps, so they count nothing.
            Some(counter) if counter < COUNTED && counter > used as i64 => {
                problems.push(("messages", "messages or forum writes that are missing"));
            }
            _ => {}
        }
        problems
    }

    /// The attachment files that uploads need, as SHA-256 and size.
    fn files(&self) -> BTreeMap<(String, i64), Vec<String>> {
        let mut files: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (id, upload) in &self.uploads {
            // Uploads of the same content share a file.
            for (digest, size) in upload.files().filter(|_| !upload.revoked) {
                let uploads = files.entry((digest.to_owned(), size)).or_default();
                uploads.push(id.clone());
            }
        }
        files
    }

    /// Read every attachment file, and compare the content of all uploads with
    /// their rows and with the requests that made them. `read` must return only
    /// content with this SHA-256 and size. Its outer error stops everything.
    pub(in crate::worker) fn read_files<E>(
        &mut self,
        mut read: impl FnMut(&str, usize) -> Result<io::Result<Vec<u8>>, E>,
    ) -> Result<(), E> {
        let mut problems = Vec::new();
        for ((digest, size), uploads) in self.files() {
            let bytes = match read(&digest, usize::try_from(size).unwrap_or(0))? {
                Ok(bytes) => bytes,
                Err(error) => {
                    let what = match error.kind() {
                        io::ErrorKind::NotFound => "files that are missing",
                        // The worker also refuses a file that others can read.
                        io::ErrorKind::InvalidData => "files that are damaged or not private",
                        // A bad disk, or a file of another user.
                        _ => "files that cannot be opened or read",
                    };
                    problems.push(("attachments", what));
                    continue;
                }
            };
            self.files += 1;
            let data = STANDARD.encode(bytes);
            for id in uploads {
                if let Some(upload) = self.uploads.get_mut(&id) {
                    upload.requests = upload.requests(&data).ok();
                }
            }
        }
        self.add(problems);
        self.compare_content();
        Ok(())
    }

    /// For a worker without a directory for files.
    pub(in crate::worker) fn skip_files(&mut self) {
        for _ in self.files() {
            self.unchecked(
                "attachments",
                "files, because INTERCORD_ATTACHMENT_OBJECT_DIR is not set",
            );
        }
        self.compare_content();
    }

    fn compare_content(&mut self) {
        let mut problems = Vec::new();
        for receipt in &self.upload_receipts {
            let upload = self.uploads.get(&receipt.file);
            let Some((upload, [plain, scoped])) =
                upload.and_then(|upload| Some((upload, upload.requests.as_ref()?)))
            else {
                continue;
            };
            let named = |hash| {
                attachment::scoped_id(self.layout.scope, &receipt.author, &receipt.nonce, hash)
            };
            let matches = if receipt.file == format!("att-{}", upload.details.sha256) {
                receipt.hash == *plain
            } else {
                receipt.hash == *scoped && named(scoped).is_ok_and(|id| id == receipt.file)
            };
            if !matches {
                problems.push(("attachments", "uploads that differ from their receipt"));
            }
        }
        self.add(problems);
    }
}

/// Before 2026-12-26, a member who joined again started with timeout zero.
fn restarted(earlier: &TimeoutReceipt, later: &TimeoutReceipt) -> bool {
    later.revision == 0 && later.target_generation > earlier.target_generation
}

impl ForumWrite {
    fn thread(&self) -> i64 {
        match *self {
            Self::Post { thread } | Self::Reply { thread, .. } | Self::Update { thread, .. } => {
                thread
            }
        }
    }
}

impl Upload {
    /// The SHA-256 and size of every file that the row names. The check, the
    /// backup and the search for files without an upload all start from this
    /// list, so another kind of file only needs its line here.
    pub(super) fn files(&self) -> impl Iterator<Item = (&str, i64)> {
        let content = (self.details.sha256.as_str(), self.details.size);
        self.in_file.then_some(content).into_iter()
    }

    pub(super) fn requests(&self, data: &str) -> MongoResult<[String; 2]> {
        let Details {
            filename,
            content_type,
            ..
        } = &self.details;
        let hash =
            |scoped| attachment::request_hash(&self.channel, filename, content_type, data, scoped);
        Ok([hash(false)?, hash(true)?])
    }
}
