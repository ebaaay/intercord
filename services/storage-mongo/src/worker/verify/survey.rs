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
    super::{
        bots::Bot,
        schema::Collection,
        stickers::Words,
        webhooks::{Version, Webhook},
        Layout,
    },
    Verdict,
};
use crate::rows;
use intercord_storage::roles::{Channel, Config, Role};
use mongodb::{
    bson::{Bson, DateTime, Document, RawDocument},
    error::Result as MongoResult,
};
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    io::{self, Write},
};

/// Takes one row of a collection. An error means that the worker cannot read
/// the row.
pub(in crate::worker) type Check = fn(&mut Survey<'_>, &Document) -> MongoResult<()>;

const UNREADABLE: &str = "rows that the worker cannot read";
const NO_ROW: &str = "the row is missing";
const OTHERS: &str = "other collections";
/// The next message of the channel would get the number of a lost one, whose
/// receipt, reactions and read marks are still there.
pub(in crate::worker) const NEWEST_MESSAGES: &str =
    "messages that are missing at the end of a channel";

/// How often each problem was found, by collection.
pub(in crate::worker) type Problems = BTreeMap<(&'static str, &'static str), u64>;

/// A member or a channel.
type Name = u32;
type Hash = [u8; 32];

/// When a picture or a role's icon changed, and what it was before and after.
type IconChange = (DateTime, [Option<String>; 2]);

struct Person {
    active: bool,
    generation: i64,
    discord_id: Option<String>,
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum Change {
    Joined,
    Left,
    Kicked,
    Banned,
}

/// A timeout, or the removal of one, which also counts as a change of it.
struct TimeoutStep {
    generation: i64,
    revision: i64,
    /// Known only for a timeout. A removal keeps its time in the row alone.
    until: Option<i64>,
    request: String,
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
    /// Of the last edit, or of the post if there was none.
    hash: Hash,
    edited: Option<DateTime>,
    day: i64,
}

struct Mentioned {
    author: Name,
    members: Vec<Name>,
    edited: Option<DateTime>,
}

/// What a message request asked for.
#[derive(Clone, Copy, PartialEq, Eq)]
enum Asked {
    Post,
    Edit,
    Delete,
    /// To take reactions of others away.
    RemoveReactions,
}

struct MessageReceipt {
    asked: Asked,
    channel: Name,
    seq: i64,
    author: Name,
    /// A deletion takes it away from the receipts of the author.
    hash: Option<Hash>,
    /// Only a post has it, and older ones do not.
    day: Option<i64>,
}

/// One row in the log of a channel's changed messages.
struct Logged {
    channel: Name,
    change: i64,
    seq: i64,
    deleted: bool,
    at: DateTime,
}

/// A deletion by someone other than the author.
#[derive(PartialEq, Eq)]
struct Moderated {
    actor: Name,
    target: Name,
}

/// A moderator's request to take reactions away: the channel, who and the nonce.
type Removal = (Name, Name, String);

/// What one member has read.
struct Reads {
    member: String,
    generation: i64,
    empty: bool,
    positions: Vec<(Name, i64)>,
}

/// The settings that a member can save.
#[derive(PartialEq, Eq)]
struct Settings {
    name: String,
    description: Option<String>,
    direct: bool,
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
    /// Whether everyone who can read the channel may open it.
    open: bool,
    created_at: DateTime,
    /// The hash of the request that made it.
    request: Option<String>,
}

struct Polled {
    counts: Vec<i64>,
    voters: i64,
    multiple: bool,
    /// The hash of the post that asked the question.
    request: Hash,
}

#[derive(Default)]
struct Votes {
    /// For each answer up to the last that somebody chose.
    counts: Vec<i64>,
    voters: i64,
    /// Whether somebody chose more than one.
    several: bool,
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
    /// Only of a private thread in a text channel.
    invitable: Option<bool>,
    /// After how many minutes it closes.
    auto_archive: Option<i64>,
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
    source: Option<i64>,
    text: bool,
    private: bool,
    state: State,
    archives_at: Option<DateTime>,
    /// A hash of everything that never changes. Every receipt repeats it.
    facts: Hash,
}

/// Someone in a private thread.
#[derive(PartialEq, Eq)]
struct InThread {
    member: Name,
    generation: i64,
    channel: Name,
    thread: i64,
    by: Name,
    at: DateTime,
}

/// A change of the members of a private thread.
struct MemberStep {
    order: i64,
    /// Whether they are in it afterwards.
    inside: bool,
    /// As the row then says it, or said it.
    entry: InThread,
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

/// A scheduled or active event.
struct ScheduledEvent {
    revision: i64,
    /// What the receipt of its last change must say.
    intent: String,
    creator: Name,
    channel: Option<Name>,
    interested: Vec<Name>,
}

/// What the receipt of one change of an event says.
struct EventChange {
    intent: String,
    /// Whether the event went on after it.
    live: bool,
    channel: Option<Name>,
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
    /// After an update, and of a new private thread in a text channel.
    state: Option<State>,
    /// When the thread closes after an update.
    archives_at: Option<DateTime>,
}

pub(in crate::worker) struct Survey<'a> {
    layout: Layout<'a>,
    problems: Problems,
    notes: BTreeMap<(&'static str, &'static str), u64>,
    /// What could not be looked at.
    unchecked: BTreeMap<(&'static str, &'static str), u64>,
    rows: u64,
    files: u64,
    names: HashMap<String, Name>,
    joins: Option<i64>,
    direct: bool,
    settings: Option<rows::CommunitySettings>,
    /// Settings that members saved, by revision.
    saves: BTreeMap<i64, Settings>,
    /// The SHA-256 of the community's picture.
    icon: Option<String>,
    /// The pictures before and after each change of it.
    icon_changes: Vec<IconChange>,
    /// The same for the banner.
    banner: Option<String>,
    banner_changes: Vec<IconChange>,
    /// The icon of each role, by its SHA-256 or as an emoji, and those before
    /// and after each change.
    role_icons: HashMap<String, String>,
    role_icon_changes: HashMap<String, Vec<IconChange>>,
    /// How often the audit rows gave a custom emoji this name, less how often they
    /// took it away and less one if it has it now. So each is zero.
    emoji_names: HashMap<(i64, String), i64>,
    /// Who added each emoji, by the audit rows, and what the emoji themselves
    /// say, with whether they are animated.
    emoji_added: HashMap<i64, Name>,
    emojis: Vec<(i64, Name, bool)>,
    /// The stickers in each message.
    sent_stickers: HashMap<(Name, i64), Vec<i64>>,
    /// The same as for emoji.
    sticker_words: HashMap<(i64, Words), i64>,
    sticker_added: HashMap<i64, Name>,
    stickers: Vec<(i64, Name)>,
    /// The revision of the rules of automatic moderation, and of each save.
    automod_revision: i64,
    automod_saves: Vec<i64>,
    /// The revision of the questions for new members, and their digest.
    onboarding: Option<(i64, String)>,
    onboarding_saves: Vec<(i64, String)>,
    /// Who answered its questions, in which membership.
    answers: Vec<(Name, i64)>,
    bots: Vec<Bot>,
    /// Who made each bot, and what the request asked for.
    bots_made: HashMap<String, (String, String)>,
    /// Bots that the owner removed.
    bots_ended: Vec<String>,
    /// The bots that have a token.
    bot_tokens: HashSet<String>,
    webhooks: Vec<Webhook>,
    /// A webhook before and after each request to change it, by its ID.
    webhook_edits: Vec<(String, Option<Version>, Option<Version>)>,
    /// Who made each webhook, by its ID.
    webhook_makers: HashMap<String, String>,
    events: HashMap<String, ScheduledEvent>,
    /// The changes of each event, by the revision that they made.
    event_changes: HashMap<String, BTreeMap<i64, EventChange>>,
    /// The finished upgrades.
    upgrades: Vec<String>,
    /// Channels that a member made, changed or moved.
    kept_channels: Vec<Name>,
    /// Channels that a member deleted.
    deleted_channels: Vec<Name>,
    /// A channel before and after each request to change that one channel.
    channel_edits: Vec<(Option<Channel>, Option<Channel>)>,
    counter: Option<i64>,
    owner: Option<Owner>,
    config: Option<Config>,
    people: HashMap<Name, Person>,
    consents: Vec<Consent>,
    timeouts: Vec<rows::TimeoutRecord>,
    /// Members with the generation in which they told their name.
    profiles: Vec<(Name, i64)>,
    /// Removed channels, with the role revision that removed them.
    removed: HashMap<Name, i64>,
    changes: HashMap<(Name, i64), Change>,
    transfers: BTreeMap<i64, Transfer>,
    /// Receipts of transfers that had a request ID, with the revision that each
    /// one made.
    transfer_receipts: Vec<(i64, Transfer)>,
    role_changes: BTreeSet<i64>,
    /// A role before and after each request to change that one role.
    role_edits: Vec<(Option<Role>, Option<Role>)>,
    /// Other requests that changed `role_config`: a new order, or a role given
    /// to a member or taken away.
    role_moves: usize,
    /// Who acted, or whom it concerned, in which generation, and whether they
    /// must have been a member then or must have left.
    involved: HashSet<(Name, i64, bool)>,
    /// By public ID. An invite that an operator made by hand has no details.
    invites: Vec<(String, Option<Invited>)>,
    /// Also names the generation of the member who made it.
    invites_created: HashMap<String, (Invited, i64)>,
    /// Whether a member had made it.
    invites_revoked: HashMap<String, bool>,
    /// Every change of a member's timeout, by member.
    timeout_steps: HashMap<String, Vec<TimeoutStep>>,
    kicks: Vec<rows::ActionReceipt>,
    bans: Vec<rows::Ban>,
    ban_receipts: Vec<rows::ActionReceipt>,
    unban_receipts: Vec<rows::ActionReceipt>,
    messages: HashMap<(Name, i64), Message>,
    /// The rows of the word index whose message was not read yet.
    words: HashMap<(Name, i64), Hash>,
    /// The time of the latest message in each channel.
    last_message: HashMap<Name, DateTime>,
    /// The time of the first upload or thread.
    first_upload_or_thread: Option<DateTime>,
    message_receipts: Vec<MessageReceipt>,
    /// Deleted messages, with the day of writing if the row still has it.
    deleted: HashMap<(Name, i64), Option<i64>>,
    logged: Vec<Logged>,
    moderated: HashMap<(Name, i64), Moderated>,
    /// The emoji of each message, as its own row counts them and as the rows of
    /// the members add up.
    counted: HashMap<(Name, i64), HashMap<String, i64>>,
    reacted: HashMap<(Name, i64), HashMap<String, i64>>,
    /// Members who reacted or did so a moment ago.
    reactors: HashSet<Name>,
    /// The message of each such request.
    removals: HashMap<Removal, i64>,
    /// Those that found something to take away.
    removed_reactions: HashMap<Removal, i64>,
    /// Pinned messages of each channel, with who pinned them and when.
    pins: HashMap<Name, Vec<(i64, Name, DateTime)>>,
    /// The member and the generation of each sign-in, and all their digests.
    sign_ins: Vec<(Name, i64)>,
    sign_in_keys: HashSet<Hash>,
    /// Whom each message mentions: the author, the members and the edit.
    mentions: HashMap<(Name, i64), Mentioned>,
    /// The poll of each message, and what the rows of its voters add up to.
    polls: HashMap<(Name, i64), Polled>,
    embeds: HashSet<(Name, i64)>,
    votes: HashMap<(Name, i64), Votes>,
    poll_voters: HashSet<Name>,
    /// How many more times the audit log says pinned than unpinned.
    /// And the first entry about it.
    pins_logged: HashMap<(Name, i64), (i64, DateTime)>,
    /// The last entry of the audit log. Writing it removed older ones.
    last_logged: Option<DateTime>,
    reads: Vec<Reads>,
    /// Members and channels that a row of limits names.
    limits: Vec<(Name, Name)>,
    /// Files of deleted messages, with the content of those in a file.
    withdrawn: HashMap<String, Option<String>>,
    shown: Vec<Shown>,
    /// The files whose dimensions are stored.
    measured: Vec<String>,
    uploads: HashMap<String, Upload>,
    upload_receipts: Vec<UploadReceipt>,
    threads: HashMap<i64, Thread>,
    thread_sources: HashMap<(Name, i64), i64>,
    thread_members: Vec<InThread>,
    member_steps: Vec<MemberStep>,
    thread_updates: HashMap<i64, (i64, i64)>,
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
            unchecked: BTreeMap::new(),
            rows: 0,
            files: 0,
            names: HashMap::new(),
            joins: None,
            direct: false,
            settings: None,
            saves: BTreeMap::new(),
            icon: None,
            icon_changes: Vec::new(),
            banner: None,
            banner_changes: Vec::new(),
            emoji_names: HashMap::new(),
            emoji_added: HashMap::new(),
            emojis: Vec::new(),
            sent_stickers: HashMap::new(),
            sticker_words: HashMap::new(),
            sticker_added: HashMap::new(),
            stickers: Vec::new(),
            role_icons: HashMap::new(),
            role_icon_changes: HashMap::new(),
            automod_revision: 0,
            automod_saves: Vec::new(),
            onboarding: None,
            onboarding_saves: Vec::new(),
            answers: Vec::new(),
            bots: Vec::new(),
            bots_made: HashMap::new(),
            bots_ended: Vec::new(),
            bot_tokens: HashSet::new(),
            webhooks: Vec::new(),
            webhook_edits: Vec::new(),
            webhook_makers: HashMap::new(),
            events: HashMap::new(),
            event_changes: HashMap::new(),
            upgrades: Vec::new(),
            kept_channels: Vec::new(),
            deleted_channels: Vec::new(),
            channel_edits: Vec::new(),
            counter: None,
            owner: None,
            config: None,
            people: HashMap::new(),
            consents: Vec::new(),
            timeouts: Vec::new(),
            profiles: Vec::new(),
            removed: HashMap::new(),
            changes: HashMap::new(),
            transfers: BTreeMap::new(),
            transfer_receipts: Vec::new(),
            role_changes: BTreeSet::new(),
            role_edits: Vec::new(),
            role_moves: 0,
            involved: HashSet::new(),
            invites: Vec::new(),
            invites_created: HashMap::new(),
            invites_revoked: HashMap::new(),
            timeout_steps: HashMap::new(),
            kicks: Vec::new(),
            bans: Vec::new(),
            ban_receipts: Vec::new(),
            unban_receipts: Vec::new(),
            messages: HashMap::new(),
            words: HashMap::new(),
            last_message: HashMap::new(),
            first_upload_or_thread: None,
            message_receipts: Vec::new(),
            deleted: HashMap::new(),
            logged: Vec::new(),
            moderated: HashMap::new(),
            counted: HashMap::new(),
            reacted: HashMap::new(),
            reactors: HashSet::new(),
            removals: HashMap::new(),
            removed_reactions: HashMap::new(),
            pins: HashMap::new(),
            sign_ins: Vec::new(),
            sign_in_keys: HashSet::new(),
            mentions: HashMap::new(),
            polls: HashMap::new(),
            embeds: HashSet::new(),
            votes: HashMap::new(),
            poll_voters: HashSet::new(),
            pins_logged: HashMap::new(),
            last_logged: None,
            reads: Vec::new(),
            limits: Vec::new(),
            withdrawn: HashMap::new(),
            shown: Vec::new(),
            measured: Vec::new(),
            uploads: HashMap::new(),
            upload_receipts: Vec::new(),
            threads: HashMap::new(),
            thread_sources: HashMap::new(),
            thread_members: Vec::new(),
            member_steps: Vec::new(),
            thread_updates: HashMap::new(),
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

    pub(super) fn note(&mut self, collection: &'static str, what: &'static str) {
        *self.notes.entry((collection, what)).or_default() += 1;
    }

    fn unchecked(&mut self, collection: &'static str, what: &'static str) {
        *self.unchecked.entry((collection, what)).or_default() += 1;
    }

    pub(super) fn unknown_collection(&mut self) {
        self.problem(
            OTHERS,
            "collections that this version does not know, with rows that can be of this community",
        );
    }

    /// Whether there may be data of this community that `read` never got.
    pub(in crate::worker) fn incomplete(&self) -> bool {
        self.problems.keys().any(|(place, _)| *place == OTHERS)
    }

    pub(in crate::worker) fn sound(&self) -> bool {
        self.problems.is_empty()
    }

    pub(in crate::worker) fn problems(&self) -> &Problems {
        &self.problems
    }

    pub(super) fn is_empty(&self) -> bool {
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

    fn involve(&mut self, member: &str, generation: i64, active: bool) {
        let member = self.name(member);
        self.involved.insert((member, generation, active));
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
