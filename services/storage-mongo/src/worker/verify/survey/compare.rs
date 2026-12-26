//! Compare the rows with each other, once all have been read.
use super::{Change, Details, ForumWrite, Name, Survey, Upload, NO_ROW, UNREADABLE};
use crate::worker::{attachment, attachment_objects::AttachmentObjects, MAX_MEMBERS};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::roles;
use mongodb::error::Result as MongoResult;
use std::{
    collections::{BTreeMap, HashMap, HashSet},
    io,
};

/// The collection that is damaged, and how.
type Problem = (&'static str, &'static str);

impl Survey<'_> {
    pub(in crate::worker::verify) fn compare(&mut self) {
        let problems = [
            self.single_rows(),
            self.roles(),
            self.people(),
            self.owner(),
            self.moderation(),
            self.messages(),
            self.uploads(),
            self.forum(),
        ];
        self.add(problems.into_iter().flatten());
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
        } else if last
            .is_some_and(|(_, to)| (to.to, to.to_generation) != (owner.member, owner.generation))
        {
            problems.push(("ownership", "an owner who is not the last recorded one"));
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
        for record in &self.timeouts {
            timed_out.insert(&record.member);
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
            let receipts = self.timeout_receipts.values();
            let receipts = receipts.filter(|receipt| receipt.target == record.member);
            if receipts.count() as i64 != record.revision + 1 {
                problems.push(("audit", "timeouts that are missing"));
            }
        }
        if !self.unread("member_timeouts") {
            let targets: HashSet<_> = self.timeout_receipts.values().map(|r| &r.target).collect();
            for _ in targets.difference(&timed_out) {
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
        let channels = self.known_channels();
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
                    if (message.author, message.hash) != (receipt.author, receipt.hash) =>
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
        let mut answered = HashSet::new();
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
            answered.insert(&receipt.file);
        }
        for file in self.uploads.keys() {
            if !answered.contains(file) {
                problems.push(("attachment_nonces", "uploads without a receipt"));
            }
        }
        problems
    }

    fn forum(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let channels = self.known_channels();
        // Everything that must have an audit row, an outbox row and a receipt.
        let mut writes = HashSet::new();
        // Replies and updates in each thread, and its latest message.
        let mut revisions: HashMap<i64, i64> = HashMap::new();
        let mut latest: HashMap<i64, i64> = HashMap::new();
        let mut started = HashSet::new();
        for message in &self.forum_messages {
            let Some(thread) = self.threads.get(&message.thread) else {
                problems.push(("forum_threads", "threads that are missing"));
                continue;
            };
            if !self.people.contains_key(&message.author) {
                problems.push(("forum_messages", "messages of an unknown member"));
            }
            let last = latest.entry(message.thread).or_default();
            *last = message.seq.max(*last);
            if message.starter != (message.seq == thread.starter)
                || message.starter
                    && (message.author, message.created_at) != (thread.author, thread.created_at)
            {
                problems.push(("forum_messages", "messages that differ from their thread"));
            }
            if message.starter {
                started.insert(message.thread);
            } else {
                *revisions.entry(message.thread).or_default() += 1;
                writes.insert(ForumWrite::Reply {
                    thread: message.thread,
                    message: message.seq,
                });
            }
        }
        let mut updates: HashMap<i64, u64> = HashMap::new();
        for write in self.audited.keys().chain(self.queued.keys()) {
            if let ForumWrite::Update { thread, .. } = *write {
                if self.threads.contains_key(&thread) && writes.insert(*write) {
                    *revisions.entry(thread).or_default() += 1;
                    *updates.entry(thread).or_default() += 1;
                }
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
            if !started.contains(id) {
                problems.push(("forum_messages", "first messages that are missing"));
            }
            // Every reply and every update raises the revision by one.
            if revisions.get(id).copied().unwrap_or(0) != thread.revision
                || latest.get(id) != Some(&thread.activity_order)
            {
                problems.push(("forum_threads", "threads with replies or updates missing"));
            }
            if updates.get(id) != self.updates_answered.get(id) {
                problems.push(("forum_nonces", "forum writes without a receipt"));
            }
            order = order.max(thread.activity_order).max(thread.created_order);
            writes.insert(ForumWrite::Post { thread: *id });
        }

        for write in &writes {
            match (self.audited.get(write), self.queued.get(write)) {
                (Some(audit), Some(queued)) if audit != queued => {
                    problems.push(("outbox", "forum writes that differ from the audit history"));
                }
                (Some(_), Some(_)) => {}
                (None, _) => problems.push(("audit", "forum writes that are missing")),
                (_, None) => problems.push(("outbox", "forum writes that are missing")),
            }
            let receipts = self.answered.get(write).copied().unwrap_or(0);
            if !matches!(write, ForumWrite::Update { .. }) && receipts != 1 {
                problems.push(("forum_nonces", "forum writes without a receipt"));
            }
        }
        let recorded = self.audited.keys().chain(self.queued.keys());
        for write in recorded.chain(self.answered.keys()) {
            if !writes.contains(write) {
                problems.push(match write {
                    ForumWrite::Reply { .. } => ("forum_messages", "replies that are missing"),
                    _ => ("forum_threads", "threads that are missing"),
                });
            }
        }
        for thread in self.updates_answered.keys() {
            if !self.threads.contains_key(thread) {
                problems.push(("forum_threads", "threads that are missing"));
            }
        }

        // Every message and forum write advanced the counter in its own
        // transaction: a new thread by two, everything else by one. A counter
        // that is too low would give the next thread an ID already in use.
        let used =
            self.messages.len() + 2 * self.threads.len() + revisions.values().sum::<i64>() as usize;
        match self.counter {
            Some(counter) if counter < order.max(used as i64) => {
                problems.push(("chat_counters", "a counter lower than the rows it counted"));
            }
            Some(counter) if counter > used as i64 => {
                problems.push(("messages", "messages or forum writes that are missing"));
            }
            _ => {}
        }
        problems
    }

    /// Read every attachment file, and compare the content of all uploads with
    /// their rows and with the requests that made them.
    pub(in crate::worker::verify) fn read_files(
        &mut self,
        objects: Option<&AttachmentObjects>,
    ) -> io::Result<()> {
        let mut problems = Vec::new();
        // Uploads of the same content share a file.
        let mut files: BTreeMap<(String, i64), Vec<String>> = BTreeMap::new();
        for (id, upload) in &self.uploads {
            if upload.in_file && !upload.revoked {
                let Details { sha256, size, .. } = &upload.details;
                let uploads = files.entry((sha256.clone(), *size)).or_default();
                uploads.push(id.clone());
            }
        }
        match objects {
            None if files.is_empty() => {}
            None => problems.push((
                "attachments",
                "uploads were not checked, because INTERCORD_ATTACHMENT_OBJECT_DIR is not set",
            )),
            Some(objects) => {
                for ((digest, size), uploads) in &files {
                    let bytes = match objects.get(digest, usize::try_from(*size).unwrap_or(0)) {
                        Ok(bytes) => bytes,
                        Err(error) if error.kind() == io::ErrorKind::NotFound => {
                            problems.push(("attachments", "files that are missing"));
                            continue;
                        }
                        // The worker also refuses a file that others can read.
                        Err(error) if error.kind() == io::ErrorKind::InvalidData => {
                            problems.push(("attachments", "files that are damaged or not private"));
                            continue;
                        }
                        Err(error) => return Err(error),
                    };
                    self.files += 1;
                    let data = STANDARD.encode(bytes);
                    for id in uploads {
                        if let Some(upload) = self.uploads.get_mut(id) {
                            upload.requests = upload.requests(&data).ok();
                        }
                    }
                }
                let uploads = self.uploads.values();
                let known: HashSet<_> = uploads.map(|u| u.details.sha256.as_str()).collect();
                for _ in 0..objects.strays(|digest| known.contains(digest))? {
                    self.note("attachments", "files without an upload, which do no harm");
                }
            }
        }
        for receipt in &self.upload_receipts {
            let upload = self.uploads.get(&receipt.file);
            let Some((upload, [plain, scoped])) =
                upload.and_then(|upload| Some((upload, upload.requests.as_ref()?)))
            else {
                continue;
            };
            let named = |hash| {
                attachment::scoped_id(self.store.scope, &receipt.author, &receipt.nonce, hash)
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
        Ok(())
    }
}

impl Upload {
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
