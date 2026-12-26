//! What one community stores, and whether it fits together.
//!
//! `read` takes the rows of each collection, parses them as the worker does and
//! keeps what `compare` needs. A row that a transaction wrote together with
//! another one is checked in both directions, so losing either is noticed.
//!
//! A large community has far more messages than anything else, so names are kept
//! once and rows refer to them by number.
mod compare;
pub(in crate::worker) mod read;

use super::{
    super::{attachment_objects::AttachmentObjects, schema::Collection, Layout},
    Verdict,
};
use crate::rows;
use intercord_storage::roles::Config;
use mongodb::{
    bson::{Bson, DateTime, Document, RawDocument},
    error::Result as MongoResult,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    io::{self, Write},
};

/// Takes one row of a collection. An error means that the worker cannot read
/// the row.
pub(in crate::worker) type Check = fn(&mut Survey<'_>, &Document) -> MongoResult<()>;

const UNREADABLE: &str = "rows that the worker cannot read";
const NO_ROW: &str = "the row is missing";

/// How much data has a shape that only earlier workers wrote.
#[derive(Clone, Copy, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::worker) struct Older {
    upload_receipts: u64,
    channel_records: u64,
    timeout_numbers: u64,
}

/// For each count above: the collection, the note, and the problem if there was
/// less of it before.
const OLDER: [(&str, &str, &str); 3] = [
    (
        "attachments",
        "older data, uploads without a receipt",
        "uploads that lost their receipt since an earlier backup",
    ),
    (
        "messages",
        "older data, removed channels without a record of it",
        "removed channels whose record was lost since an earlier backup",
    ),
    (
        "member_timeouts",
        "older data, timeouts numbered from zero after joining again",
        "timeouts that were lost since an earlier backup",
    ),
];

impl Older {
    fn counts(&self) -> [u64; 3] {
        [
            self.upload_receipts,
            self.channel_records,
            self.timeout_numbers,
        ]
    }
}

/// A member or a channel.
type Name = u32;
type Hash = [u8; 32];

struct Person {
    active: bool,
    generation: i64,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change {
    Joined,
    Left,
    Kicked,
}

struct Owner {
    member: Name,
    generation: i64,
    revision: i64,
}

struct Consent {
    member: Name,
    generation: i64,
    revision: i64,
}

/// An invite as its row and its creation record both describe it.
#[derive(PartialEq, Eq)]
struct Invited {
    inviter: Name,
    max_uses: i32,
    created: i64,
    expires: i64,
}

/// Members with their generations.
#[derive(PartialEq, Eq)]
struct Transfer {
    from: (Name, i64),
    to: (Name, i64),
}

struct Message {
    author: Name,
    hash: Hash,
    day: i64,
}

struct MessageReceipt {
    channel: Name,
    seq: i64,
    author: Name,
    hash: Hash,
    /// Older receipts do not name it.
    day: Option<i64>,
}

/// A file as the message that shows it describes it.
struct Shown {
    file: String,
    author: Name,
    channel: Name,
    details: Details,
}

#[derive(PartialEq, Eq)]
struct Details {
    filename: String,
    content_type: String,
    size: i64,
    sha256: String,
}

struct Upload {
    author: Name,
    nonce: String,
    channel: String,
    details: Details,
    in_file: bool,
    /// Whether its ID is the SHA-256 of its content. The other kind of ID is
    /// made from the request.
    named_by_content: bool,
    revoked: bool,
    created_at: DateTime,
    /// The hash of the request that made it, without and with the scoped flag.
    requests: Option<[String; 2]>,
}

struct UploadReceipt {
    author: String,
    nonce: String,
    file: String,
    hash: String,
}

/// What moderators change about a thread.
#[derive(Clone, Copy, Default, PartialEq, Eq, Hash)]
struct State {
    pinned: bool,
    locked: bool,
    archived: bool,
}

struct Thread {
    channel: Name,
    author: Name,
    starter: i64,
    created_order: i64,
    activity_order: i64,
    created_at: DateTime,
    activity_at: DateTime,
    revision: i64,
    private: bool,
    state: State,
    /// A hash of everything that never changes. Every receipt repeats it.
    facts: Hash,
}

struct ForumMessage {
    thread: i64,
    seq: i64,
    author: Name,
    created_at: DateTime,
    starter: bool,
    /// A hash of the message as its receipt repeats it.
    facts: Hash,
}

/// The receipts of one post or reply.
struct Answer {
    count: u64,
    message: Hash,
}

/// One accepted forum write. The same transaction stores it as an audit row,
/// an outbox row and a request receipt.
#[derive(Clone, Copy, PartialEq, Eq, Hash)]
enum ForumWrite {
    Post { thread: i64 },
    Reply { thread: i64, message: i64 },
    Update { thread: i64, revision: i64 },
}

#[derive(PartialEq, Eq)]
struct Origin {
    actor: Name,
    actor_generation: i64,
    channel: Name,
    private: bool,
    /// After an update.
    state: Option<State>,
}

pub(in crate::worker) struct Survey<'a> {
    layout: Layout<'a>,
    problems: BTreeMap<(&'static str, &'static str), u64>,
    notes: BTreeMap<(&'static str, &'static str), u64>,
    older: Older,
    /// What could not be looked at.
    unchecked: BTreeMap<(&'static str, &'static str), u64>,
    rows: u64,
    files: u64,
    names: HashMap<String, Name>,
    joins: Option<i64>,
    settings: bool,
    counter: Option<i64>,
    owner: Option<Owner>,
    config: Option<Config>,
    people: HashMap<Name, Person>,
    consents: Vec<Consent>,
    timeouts: Vec<rows::TimeoutRecord>,
    /// Removed channels, with the role revision that removed them.
    removed: HashMap<Name, i64>,
    changes: HashMap<(Name, i64), Change>,
    transfers: BTreeMap<i64, Transfer>,
    /// Receipts of transfers that had a request ID, with the revision that each
    /// one made.
    transfer_receipts: Vec<(i64, Transfer)>,
    role_changes: BTreeSet<i64>,
    /// By public ID. An invite that an operator made by hand has no details.
    invites: Vec<(String, Option<Invited>)>,
    /// Also names the generation of the member who made it.
    invites_created: HashMap<String, (Invited, i64)>,
    /// Whether a member had made it.
    invites_revoked: HashMap<String, bool>,
    timeout_receipts: HashMap<String, rows::TimeoutReceipt>,
    kicks: Vec<rows::KickReceipt>,
    messages: HashMap<(Name, i64), Message>,
    /// The time of the latest message in each channel.
    last_message: HashMap<Name, DateTime>,
    /// The time of the first upload or thread.
    first_upload_or_thread: Option<DateTime>,
    message_receipts: Vec<MessageReceipt>,
    shown: Vec<Shown>,
    uploads: HashMap<String, Upload>,
    upload_receipts: Vec<UploadReceipt>,
    threads: HashMap<i64, Thread>,
    forum_messages: Vec<ForumMessage>,
    audited: HashMap<ForumWrite, Origin>,
    queued: HashMap<ForumWrite, Origin>,
    /// The highest number that an outbox row holds.
    queued_order: i64,
    answered: HashMap<ForumWrite, Answer>,
    /// Receipts of updates. They do not name the revision, but they do name the
    /// thread, who changed it and its new state.
    updates_answered: HashMap<(i64, Name, State), u64>,
    /// Each thread as receipts repeat it.
    described: HashSet<(i64, Hash)>,
}

impl<'a> Survey<'a> {
    pub(in crate::worker) fn new(layout: Layout<'a>) -> Self {
        Self {
            layout,
            problems: BTreeMap::new(),
            notes: BTreeMap::new(),
            older: Older::default(),
            unchecked: BTreeMap::new(),
            rows: 0,
            files: 0,
            names: HashMap::new(),
            joins: None,
            settings: false,
            counter: None,
            owner: None,
            config: None,
            people: HashMap::new(),
            consents: Vec::new(),
            timeouts: Vec::new(),
            removed: HashMap::new(),
            changes: HashMap::new(),
            transfers: BTreeMap::new(),
            transfer_receipts: Vec::new(),
            role_changes: BTreeSet::new(),
            invites: Vec::new(),
            invites_created: HashMap::new(),
            invites_revoked: HashMap::new(),
            timeout_receipts: HashMap::new(),
            kicks: Vec::new(),
            messages: HashMap::new(),
            last_message: HashMap::new(),
            first_upload_or_thread: None,
            message_receipts: Vec::new(),
            shown: Vec::new(),
            uploads: HashMap::new(),
            upload_receipts: Vec::new(),
            threads: HashMap::new(),
            forum_messages: Vec::new(),
            audited: HashMap::new(),
            queued: HashMap::new(),
            queued_order: 0,
            answered: HashMap::new(),
            updates_answered: HashMap::new(),
            described: HashSet::new(),
        }
    }

    pub(in crate::worker) fn problem(&mut self, collection: &'static str, what: &'static str) {
        *self.problems.entry((collection, what)).or_default() += 1;
    }

    pub(in crate::worker) fn note(&mut self, collection: &'static str, what: &'static str) {
        *self.notes.entry((collection, what)).or_default() += 1;
    }

    fn unchecked(&mut self, collection: &'static str, what: &'static str) {
        *self.unchecked.entry((collection, what)).or_default() += 1;
    }

    pub(in crate::worker) fn note_strays(&mut self, objects: &AttachmentObjects) {
        let uploads = self.uploads.values();
        let files = uploads.flat_map(Upload::files);
        let known: HashSet<_> = files.map(|(digest, _)| digest).collect();
        match objects.strays(|digest| known.contains(digest)) {
            Ok(strays) => {
                for _ in 0..strays {
                    self.note("attachments", "files without an upload");
                }
            }
            Err(_) => self.unchecked("attachments", "whether files have an upload"),
        }
    }

    pub(in crate::worker) fn unknown_collection(&mut self) {
        self.problem(
            "other collections",
            "collections with rows of this community that this version does not know",
        );
    }

    pub(in crate::worker) fn is_empty(&self) -> bool {
        self.rows == 0
    }

    /// Damage is certain, also if something else could not be looked at.
    pub(in crate::worker) fn verdict(&self) -> Verdict {
        if !self.problems.is_empty() {
            Verdict::Damaged
        } else if !self.unchecked.is_empty() {
            Verdict::Unchecked
        } else {
            Verdict::Sound
        }
    }

    pub(in crate::worker) fn sound(&self) -> bool {
        self.problems.is_empty()
    }

    pub(in crate::worker) fn older(&self) -> Older {
        self.older
    }

    pub(in crate::worker) fn rows(&self) -> u64 {
        self.rows
    }

    pub(in crate::worker) fn read(&mut self, collection: &Collection, row: &RawDocument) {
        self.rows += 1;
        let read = Document::try_from(row).is_ok_and(|row| (collection.check)(self, &row).is_ok());
        if !read {
            self.problem(collection.name, UNREADABLE);
        }
    }

    /// Collections, problems and counts. Never a name, an ID or content.
    pub(in crate::worker) fn report(&self, out: &mut impl Write) -> io::Result<()> {
        writeln!(
            out,
            "Checked {} rows and {} attachment files.",
            self.rows, self.files
        )?;
        for (kind, found) in [
            ("PROBLEM", &self.problems),
            ("NOT CHECKED", &self.unchecked),
            ("Note", &self.notes),
        ] {
            for ((collection, what), count) in found {
                writeln!(out, "{kind} {collection}: {what}: {count}")?;
            }
        }
        if self.verdict() == Verdict::Sound {
            writeln!(out, "No problems found.")?;
        }
        out.flush()
    }

    fn upload_or_thread(&mut self, time: DateTime) {
        let first = self.first_upload_or_thread.get_or_insert(time);
        *first = time.min(*first);
    }

    fn name(&mut self, text: &str) -> Name {
        if let Some(name) = self.names.get(text) {
            return *name;
        }
        let name = self.names.len() as Name;
        self.names.insert(text.to_owned(), name);
        name
    }

    fn person(&self, member: &str) -> Option<&Person> {
        self.people.get(self.names.get(member)?)
    }

    fn key(&self, fields: &[(&str, Bson)]) -> Document {
        let mut key = rows::key(self.layout.scope);
        for (name, value) in fields {
            key.insert(*name, value.clone());
        }
        key
    }
}
