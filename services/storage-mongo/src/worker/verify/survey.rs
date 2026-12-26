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

use super::super::{schema::Collection, Store};
use crate::rows;
use intercord_storage::roles::Config;
use mongodb::{
    bson::{Bson, DateTime, Document},
    error::Result as MongoResult,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap},
    io::{self, Write},
};

/// Takes one row of a collection. An error means that the worker cannot read
/// the row.
pub(in crate::worker) type Check = fn(&mut Survey<'_>, &Document) -> MongoResult<()>;

const UNREADABLE: &str = "rows that the worker cannot read";
const NO_ROW: &str = "the row is missing";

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

struct Transfer {
    to: Name,
    to_generation: i64,
}

struct Message {
    author: Name,
    hash: Hash,
}

struct MessageReceipt {
    channel: Name,
    seq: i64,
    author: Name,
    hash: Hash,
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
    revoked: bool,
    /// The hash of the request that made it, without and with the scoped flag.
    requests: Option<[String; 2]>,
}

struct UploadReceipt {
    author: String,
    nonce: String,
    file: String,
    hash: String,
}

struct Thread {
    channel: Name,
    author: Name,
    starter: i64,
    created_order: i64,
    activity_order: i64,
    created_at: DateTime,
    revision: i64,
}

struct ForumMessage {
    thread: i64,
    seq: i64,
    author: Name,
    created_at: DateTime,
    starter: bool,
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
    channel: Name,
}

pub(in crate::worker) struct Survey<'a> {
    store: &'a Store<'a>,
    problems: BTreeMap<(&'static str, &'static str), u64>,
    notes: BTreeMap<(&'static str, &'static str), u64>,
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
    role_changes: BTreeSet<i64>,
    timeout_receipts: HashMap<String, rows::TimeoutReceipt>,
    kicks: Vec<rows::KickReceipt>,
    messages: HashMap<(Name, i64), Message>,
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
    /// Receipts of posts and replies.
    answered: HashMap<ForumWrite, u64>,
    /// Receipts of updates in each thread. They do not name the revision.
    updates_answered: HashMap<i64, u64>,
}

impl<'a> Survey<'a> {
    pub(super) fn new(store: &'a Store<'a>) -> Self {
        Self {
            store,
            problems: BTreeMap::new(),
            notes: BTreeMap::new(),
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
            role_changes: BTreeSet::new(),
            timeout_receipts: HashMap::new(),
            kicks: Vec::new(),
            messages: HashMap::new(),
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
        }
    }

    pub(super) fn problem(&mut self, collection: &'static str, what: &'static str) {
        *self.problems.entry((collection, what)).or_default() += 1;
    }

    pub(super) fn note(&mut self, collection: &'static str, what: &'static str) {
        *self.notes.entry((collection, what)).or_default() += 1;
    }

    pub(super) fn unknown_collection(&mut self) {
        self.problem(
            "other collections",
            "collections with rows of this community that this version does not know",
        );
    }

    pub(super) fn is_empty(&self) -> bool {
        self.rows == 0
    }

    pub(super) fn sound(&self) -> bool {
        self.problems.is_empty()
    }

    pub(super) fn read(&mut self, collection: &Collection, row: &Document) {
        self.rows += 1;
        if (collection.check)(self, row).is_err() {
            self.problem(collection.name, UNREADABLE);
        }
    }

    /// Collections, problems and counts. Never a name, an ID or content.
    pub(super) fn report(&self, out: &mut impl Write) -> io::Result<()> {
        writeln!(
            out,
            "Checked {} rows and {} attachment files.",
            self.rows, self.files
        )?;
        for ((collection, what), count) in &self.problems {
            writeln!(out, "PROBLEM {collection}: {what}: {count}")?;
        }
        for ((collection, what), count) in &self.notes {
            writeln!(out, "Note {collection}: {what}: {count}")?;
        }
        if self.sound() {
            writeln!(out, "No problems found.")?;
        }
        out.flush()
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
        let mut key = rows::key(self.store.scope);
        for (name, value) in fields {
            key.insert(*name, value.clone());
        }
        key
    }
}
