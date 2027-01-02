//! `intercord-mongo --init`: create one new community in an operator's database.
//!
//! Collections and indexes come from the table in schema.rs. Creating them is
//! safe to interrupt and repeat, because an empty collection is not a community.
//! The community's own rows are written last, in one transaction, so `--check`
//! finds either all of them or none.
use super::{
    config::Problem,
    configured,
    owner_invite::{needs_terminal, Fresh},
    rows::{self, OwnerInvite},
    schema::{collections, Collection, Index, IndexState},
    upgrade,
};
use crate::{
    display::{displayable, MAX_DESCRIPTION, MAX_NAME},
    Store,
};
use intercord_storage::{
    admission::Scope,
    roles::{self, Channel, Config, Role},
};
use mongodb::{
    bson::{doc, Bson, Document},
    error::{Error, ErrorKind, Result as MongoResult, UNKNOWN_TRANSACTION_COMMIT_RESULT},
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
    sync::ClientSession,
};
use std::{
    collections::HashMap,
    ffi::OsString,
    fmt,
    io::{self, IsTerminal, Write},
    path::PathBuf,
};

const USAGE: &str = "Usage: intercord-mongo --init --name <text> --join open|invite \
[--description <text>]
       intercord-mongo --owner-invite
       intercord-mongo --verify
       intercord-mongo --backup [--keep <number>] <directory>
       intercord-mongo --check-backup <backup> [<earlier backup>]
       intercord-mongo --restore <backup> [--accept-problems <code>]
       intercord-mongo --remove-unfinished-restore <backup> [--accept-problems <code>]

--join applies once the owner has joined with the invite that --init shows:
  --join open    anyone can join
  --join invite  people need an invite, which the owner can create through the host";

/// What a backup leaves free on its disk.
pub(super) const RESERVE: u64 = 1 << 30;
/// And how many files must still fit there.
pub(super) const RESERVE_FILES: u64 = 1_000;

/// Server error codes. The driver does not name them.
const UNAUTHORIZED: i32 = 13;
const NAMESPACE_EXISTS: i32 = 48;
const INDEX_OPTIONS_CONFLICT: i32 = 85;
const INDEX_KEY_SPECS_CONFLICT: i32 = 86;
pub(super) const DUPLICATE_KEY: i32 = 11000;

/// Why a collection cannot be used.
const NOT_A_COLLECTION: &str = "it is a view or another special kind";
const HAS_OPTIONS: &str = "it has options, such as a validator, a collation or a size limit";
const WRONG_INDEX: &str =
    "a required index is missing although it holds data, or an index over the same fields is wrong";

/// Why a command for the operator stopped. Never holds a driver error, because
/// those can contain key material.
#[derive(Clone, Debug, PartialEq, Eq)]
pub(super) enum Refusal {
    Usage(&'static str),
    Config(&'static str),
    NoSocket(PathBuf),
    OtherUser,
    /// Rows of this community exist in the named collection.
    Exists(&'static str),
    ObjectsExist,
    /// The named collection cannot be used, and why.
    Unfit(&'static str, &'static str),
    /// The server refused the user or password.
    SignIn,
    Unauthorized,
    Unavailable,
    /// The answer to the commit was lost.
    Unknown,
    /// The rows were committed, but the final check failed.
    Unchecked,
    NoTerminal,
    /// The invite was stored, but could not be printed.
    NotShown,
    NoCommunity,
    /// The stored rows of this community are not valid.
    Damaged,
    /// Someone has joined, so the community has an owner.
    Joined,
    InviteUnknown,
    /// MongoDB must keep the past for this many seconds to read everything.
    TooSlow(u64),
    /// The result could not be printed.
    NoOutput,
    /// This version cannot read the community.
    Mismatch(upgrade::Mismatch),
    /// Another collection can hold more of this community.
    UnknownData,
    /// The directory for backups cannot be used, and why.
    Backups(&'static str),
    /// Another run is making a backup.
    Busy,
    Write(io::ErrorKind),
    /// So many bytes would be needed, and so many are free.
    NoRoom {
        needed: u64,
        free: u64,
    },
    /// The same for a number of files.
    NoFiles {
        needed: u64,
        free: u64,
    },
    /// What was written reads differently.
    NotAsSaved,
    /// What was named is not a complete backup, and why.
    NotABackup(&'static str),
    NewerBackup,
    Read(io::ErrorKind),
    /// Why the backup to compare with cannot be used.
    Earlier(Box<Refusal>),
    /// The backup is of this community and origin, not of the configured one.
    OtherBackup(String),
    /// The backup is damaged, or has problems that a restore cannot accept.
    Problems,
    /// It has only problems that the operator can accept, with this code.
    Unaccepted(String),
    /// There is nothing to accept.
    NoProblems,
    /// The directory for attachment files belongs to someone else.
    OtherOwner,
    /// A restore of this community is running or was interrupted.
    Restoring,
    /// The place for a restore still has attachment files.
    FilesLeft,
    /// Nobody can say whether the first write of a restore arrived.
    Beginning,
    /// This restore stopped halfway, and why.
    Interrupted(String),
    /// The answer to the last write of a restore was lost.
    Opening,
    /// Another run has put its mark in place of this one's.
    TakenOver,
    /// There is no unfinished restore to remove.
    NotUnfinished,
    /// The mark of the unfinished restore is not one that this version writes.
    OtherMark,
    /// This removal stopped halfway, and why.
    Removing(String),
}

impl fmt::Display for Refusal {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Usage(problem) => write!(out, "{problem}\n{USAGE}"),
            Self::Config(setting) => write!(
                out,
                "{setting} is missing or not valid. Use the same settings as for the worker."
            ),
            Self::NoSocket(path) => write!(
                out,
                "MongoDB does not seem to be running: its socket {} does not exist. Nothing was \
                 changed. Start MongoDB, or correct INTERCORD_MONGO_URI_FILE.",
                path.display()
            ),
            Self::OtherUser => write!(
                out,
                "MongoDB runs as another system user, so this user cannot open its socket. Run \
                 MongoDB, the gateway and this command as the same user. Nothing was changed."
            ),
            Self::Exists(collection) => write!(
                out,
                "This community already has data in the collection {collection}. \
                 Nothing in it was changed."
            ),
            Self::ObjectsExist => write!(
                out,
                "INTERCORD_ATTACHMENT_OBJECT_DIR already holds files of this community, but the \
                 database does not hold its data. Restore the database, or use another directory."
            ),
            Self::Unfit(collection, cause) => write!(
                out,
                "The collection {collection} cannot be used for a new community: {cause}. No \
                 community was created."
            ),
            Self::SignIn => write!(
                out,
                "MongoDB refused to sign in. Check the user and password in the file that \
                 INTERCORD_MONGO_URI_FILE names, and that the user exists. Nothing was changed."
            ),
            Self::Unauthorized => write!(
                out,
                "The database user lacks a right that this command needs. No community was changed."
            ),
            Self::Unavailable => write!(
                out,
                "MongoDB is not available as a writable primary of the replica set intercord, or \
                 a request failed. No community was changed. If MongoDB has just started, wait a \
                 few seconds. It is safe to run the command again."
            ),
            Self::Unknown => write!(
                out,
                "The connection was lost while saving. Run --check: if it passes, the community \
                 was created, and --owner-invite makes a new invite for it. If it fails, run \
                 --init again."
            ),
            Self::Unchecked => write!(
                out,
                "The community was created, but the final check failed. Run --check. When it \
                 passes, run --owner-invite."
            ),
            Self::NoTerminal => write!(
                out,
                "The owner invite is shown only on a terminal, so that it does not end up in a \
                 file or a log. Run this command in a terminal, for example with ssh -t."
            ),
            Self::NotShown => write!(
                out,
                "The owner invite could not be shown. Run intercord-mongo --owner-invite."
            ),
            Self::NoCommunity => write!(out, "This community does not exist. Run --init."),
            Self::Damaged => write!(
                out,
                "The stored data of this community is damaged. Nothing was changed. Run --check, \
                 and restore a backup if it fails."
            ),
            Self::Joined => write!(
                out,
                "Someone has already joined this community, so it cannot get an owner invite. \
                 Nothing was changed."
            ),
            Self::InviteUnknown => write!(
                out,
                "The connection was lost while saving. Older invites may no longer work. Run \
                 --owner-invite again."
            ),
            Self::TooSlow(seconds) => write!(
                out,
                "This community is too large to read before MongoDB forgets the moment that the \
                 read began, 300 seconds by default. It needs about {seconds} seconds. Let a \
                 database administrator run this in mongosh, then try again:\n\n    \
                 db.adminCommand({{ setParameter: 1, minSnapshotHistoryWindowInSeconds: {seconds} \
                 }})\n\nMongoDB then uses more disk space while the community is busy. The change \
                 lasts until it restarts. To keep it, add it to setParameter in mongod.conf."
            ),
            Self::NoOutput => write!(out, "The result could not be printed."),
            Self::Mismatch(mismatch) => mismatch.fmt(out),
            Self::UnknownData => write!(
                out,
                "The database has a collection that this version does not know, and it can hold \
                 data of this community. Use the version of Intercord that made it. If it is not \
                 from Intercord, move it to another database."
            ),
            Self::Backups(problem) => write!(out, "The directory for backups {problem}."),
            Self::Busy => write!(out, "Another backup of this community is running."),
            Self::Write(kind) => write!(out, "The backup could not be written: {kind}."),
            Self::NoRoom { needed, free } => write!(
                out,
                "The disk for the backups is too full. {} MB are free. This needs {} MB, and \
                 another {} MB must stay free, so that the community can go on writing.",
                free / 1_000_000,
                needed.div_ceil(1_000_000),
                RESERVE.div_ceil(1_000_000)
            ),
            Self::NoFiles { needed, free } => write!(
                out,
                "The disk for the backups is too full. It has room for {free} more files, \
                 however small. This needs {needed}, and another {RESERVE_FILES} must stay free, \
                 so that the community can go on writing."
            ),
            Self::NotAsSaved => write!(
                out,
                "The backup could not be read again as it was saved. The disk or the memory of \
                 this machine may be failing."
            ),
            Self::NotABackup(problem) => write!(out, "This is not a complete backup: {problem}."),
            Self::NewerBackup => write!(
                out,
                "A newer version of Intercord made this backup. Use that version."
            ),
            Self::Read(io::ErrorKind::NotFound) => {
                write!(
                    out,
                    "The backup could not be read: not found. Check the path."
                )
            }
            Self::Read(io::ErrorKind::PermissionDenied) => write!(
                out,
                "The backup could not be read: permission denied. Run this as the user that owns \
                 it."
            ),
            Self::Read(kind) => write!(out, "The backup could not be read: {kind}."),
            Self::Earlier(refusal) => write!(out, "The earlier backup cannot be used. {refusal}"),
            Self::OtherBackup(which) => write!(
                out,
                "This is a backup of {which}. INTERCORD_ORIGIN and INTERCORD_COMMUNITY_ID must \
                 name the same community."
            ),
            Self::Problems => write!(
                out,
                "The backup has the problems above, and --accept-problems cannot accept them. Use \
                 another backup."
            ),
            Self::Unaccepted(code) => write!(
                out,
                "The backup has the problems above. What is missing there is lost. Use a better \
                 backup if there is one. To go on with these problems and no others, add this to \
                 the same command:\n\n    --accept-problems {code}\n"
            ),
            Self::NoProblems => write!(
                out,
                "The backup has no problems. Run the same command without --accept-problems."
            ),
            Self::OtherOwner => write!(
                out,
                "INTERCORD_ATTACHMENT_OBJECT_DIR belongs to another system user, who could not \
                 read the restored files. Run this command as the user of the worker."
            ),
            Self::Restoring => write!(
                out,
                "A restore of this community has not finished, and no worker serves it. If the \
                 restore is still running, wait for it. If it was interrupted, stop the gateway, \
                 run `intercord-mongo --remove-unfinished-restore <backup>` with the backup that \
                 you want to restore, and then --restore again."
            ),
            Self::FilesLeft => write!(
                out,
                "INTERCORD_ATTACHMENT_OBJECT_DIR already holds files of this community. If they \
                 are left from before its database was lost, set it to a new, empty directory, \
                 here and for the worker. The backup has every file that it needs. Keep the old \
                 directory until --verify passes."
            ),
            Self::Beginning => write!(
                out,
                "MongoDB did not answer the first write. Run --check once it is back: if it names \
                 no unfinished restore, run this again."
            ),
            Self::Interrupted(cause) => {
                write!(
                    out,
                    "The restore stopped: {cause}. Correct that first. If it stops there again, \
                     use another backup.\n{}",
                    Self::Restoring
                )
            }
            Self::Opening => write!(
                out,
                "Everything was restored, but the answer to the last step was lost. Run --check: \
                 if it passes, the community is restored and open. If not, it says what to do."
            ),
            Self::TakenOver => write!(
                out,
                "Another run has taken over this restore or finished it, so this one stopped. Run \
                 --check to see how the community is now."
            ),
            Self::NotUnfinished => write!(
                out,
                "This community has no unfinished restore, so there is nothing to remove. If it \
                 does not exist, --restore can begin. If it does, --check says how it is."
            ),
            Self::OtherMark => write!(
                out,
                "Another version of Intercord began this restore. Use that version to remove it."
            ),
            Self::Removing(cause) => write!(
                out,
                "The removal stopped: {cause}. The community stays closed. Stop the gateway and \
                 every worker, correct the cause and run the same command again. If it then finds \
                 no unfinished restore, everything was removed, and --restore can begin."
            ),
        }
    }
}

impl From<Problem> for Refusal {
    fn from(problem: Problem) -> Self {
        match problem {
            Problem::Setting(name) => Self::Config(name),
            Problem::NoSocket(path) => Self::NoSocket(path),
            Problem::OtherUser => Self::OtherUser,
        }
    }
}

impl From<Error> for Refusal {
    fn from(error: Error) -> Self {
        if error.contains_label(UNKNOWN_TRANSACTION_COMMIT_RESULT) {
            return Self::Unknown;
        }
        if let Some(refusal) = error.get_custom::<Self>() {
            return refusal.clone();
        }
        match error.kind.as_ref() {
            ErrorKind::Command(command) if command.code == UNAUTHORIZED => Self::Unauthorized,
            ErrorKind::Authentication { .. } => Self::SignIn,
            _ => Self::Unavailable,
        }
    }
}

/// What the operator chooses. Everything else starts the same everywhere.
#[derive(Debug, PartialEq, Eq)]
struct Community {
    name: String,
    description: Option<String>,
    /// Whether people can join without an invite.
    direct: bool,
}

impl Community {
    fn parse(args: impl IntoIterator<Item = OsString>) -> Result<Self, Refusal> {
        let (mut name, mut description, mut join) = (None, None, None);
        let mut args = args.into_iter();
        while let Some(flag) = args.next() {
            let slot = match flag.to_str() {
                Some("--name") => &mut name,
                Some("--description") => &mut description,
                Some("--join") => &mut join,
                _ => return Err(Refusal::Usage("Unknown argument.")),
            };
            let value = args
                .next()
                .and_then(|value| value.into_string().ok())
                .ok_or(Refusal::Usage("An argument has no value."))?;
            if slot.replace(value).is_some() {
                return Err(Refusal::Usage("An argument is given twice."));
            }
        }
        let name = name
            .filter(|name| displayable(name, MAX_NAME))
            .ok_or(Refusal::Usage(
                "--name needs 1 to 100 visible characters, without spaces at either end.",
            ))?;
        if description
            .as_deref()
            .is_some_and(|text| !displayable(text, MAX_DESCRIPTION))
        {
            return Err(Refusal::Usage(
                "--description needs 1 to 160 visible characters, without spaces at either end.",
            ));
        }
        let direct = match join.as_deref() {
            Some("open") => true,
            Some("invite") => false,
            _ => return Err(Refusal::Usage("--join needs open or invite.")),
        };
        Ok(Self {
            name,
            description,
            direct,
        })
    }

    /// The first rows of a community. Members can see the one channel, read its
    /// history, post in it, attach files, show cards for links, start polls and
    /// threads, and mention everyone. They can talk and show a camera or screen in
    /// every voice channel that is added later.
    fn rows(&self, scope: Scope, invite: OwnerInvite) -> [(&'static str, Vec<Document>); 5] {
        let key = rows::key(scope);
        let config = Config {
            revision: 0,
            roles: vec![Role {
                id: "everyone".into(),
                name: "@everyone".into(),
                position: 0,
                color: None,
                hoist: false,
                permissions: roles::ADD_REACTIONS
                    | roles::VIEW_CHANNEL
                    | roles::SEND_MESSAGES
                    | roles::READ_MESSAGE_HISTORY
                    | roles::EMBED_LINKS
                    | roles::ATTACH_FILES
                    | roles::MENTION_EVERYONE
                    | roles::SEND_POLLS
                    | roles::CREATE_PUBLIC_THREADS
                    | roles::CREATE_PRIVATE_THREADS
                    | roles::SEND_MESSAGES_IN_THREADS
                    | roles::CONNECT
                    | roles::SPEAK
                    | roles::REQUEST_TO_SPEAK
                    | roles::STREAM,
            }],
            assignments: vec![],
            channels: vec![Channel {
                id: "general".into(),
                name: "general".into(),
                kind: "text".into(),
                parent_id: None,
                position: 0,
                topic: None,
                slowmode_seconds: 0,
                permissions_mode: "custom".into(),
                overwrites: vec![],
                forum: None,
            }],
        };
        [
            // First, because two runs for one community meet at this row.
            (
                "policies",
                vec![doc! { "_id": &key, "direct": self.direct, "joins": 0_i64,
                "owner_invite": rows::owner_invite_row(invite) }],
            ),
            (
                "community_settings",
                vec![doc! { "_id": &key, "name": &self.name,
                "description": self.description.clone().map_or(Bson::Null, Bson::String),
                "icon": null, "revision": 0_i64 }],
            ),
            ("chat_counters", vec![doc! { "_id": &key, "next": 0_i64 }]),
            ("role_config", vec![rows::role_config_row(scope, &config)]),
            // A new community starts with everything that later ones upgrade to.
            (upgrade::UPGRADES, upgrade::finished(scope)),
        ]
    }
}

/// The gateway serves only a lower-case UUID. The worker accepts more.
fn served(community: &str) -> bool {
    community.len() == 36
        && community.bytes().enumerate().all(|(at, byte)| match at {
            8 | 13 | 18 | 23 => byte == b'-',
            _ => matches!(byte, b'0'..=b'9' | b'a'..=b'f'),
        })
}

/// Rows of one community. A key holds its scope directly, or one level down in
/// the audit log.
pub(super) fn owned_by(scope: Scope) -> Document {
    let [first, last] = rows::key_bounds(scope);
    let nested = |field: &str| {
        doc! { "_id": {
            "$gte": { field: &first },
            "$lt": { field: &last, "": Bson::MaxKey },
        }}
    };
    doc! { "$or": [
        rows::of_community(scope),
        nested("scope"),
        nested("member"),
    ]}
}

impl Store<'_> {
    /// Create the collections and indexes that are missing, if this community has
    /// no data.
    pub(super) fn prepare(&self) -> Result<(), Refusal> {
        self.check_primary()?;
        let mut session = self.client.start_session().run()?;
        if self.restoring(&mut session)? {
            return Err(Refusal::Restoring);
        }
        // Look at everything first, so that a refusal changes nothing.
        let mut existing = HashMap::new();
        for entry in self
            .db
            .run_cursor_command(doc! { "listCollections": 1 })
            .run()?
        {
            let entry = entry?;
            // The worker reads through these, but not all of its writes would
            // work, and `--check` does not look for them.
            let problem = if entry.get_str("type") != Ok("collection") {
                Some(NOT_A_COLLECTION)
            } else if !entry.get_document("options").is_ok_and(Document::is_empty) {
                Some(HAS_OPTIONS)
            } else {
                None
            };
            let name = entry.get_str("name").map_err(|_| Refusal::Unavailable)?;
            existing.insert(name.to_owned(), problem);
        }
        let mut steps = Vec::new();
        for collection in collections() {
            let (create, indexes) = match existing.get(collection.name) {
                None => (true, collection.indexes.iter().collect()),
                Some(None) => (false, self.missing_indexes(collection)?),
                Some(Some(problem)) => return Err(Refusal::Unfit(collection.name, problem)),
            };
            steps.push((collection, create, indexes));
        }
        for collection in collections() {
            self.check_vacant(&mut session, collection)?;
        }

        for (collection, create, indexes) in steps {
            if create {
                self.create_collection(collection)?;
            }
            for index in indexes {
                self.create_index(collection, index)?;
            }
        }
        // Another process may have created something else in the meantime.
        if let Some(name) = self.unfit()? {
            return Err(Refusal::Unfit(name, WRONG_INDEX));
        }
        Ok(())
    }

    fn create_community(&self, community: &Community, invite: OwnerInvite) -> Result<(), Refusal> {
        self.prepare()?;
        let mut session = self.client.start_session().run()?;
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .and_run(|session| {
                // Look again: the first look was not part of this snapshot.
                for collection in collections() {
                    self.check_vacant(session, collection)?;
                }
                for (name, rows) in community.rows(self.scope, invite) {
                    self.db
                        .collection::<Document>(name)
                        .insert_many(rows)
                        .session(&mut *session)
                        .run()
                        .map_err(|error| match code(&error) {
                            Some(DUPLICATE_KEY) => Error::custom(Refusal::Exists(name)),
                            _ => error,
                        })?;
                }
                Ok(())
            })?;
        self.ready().map_err(|_| Refusal::Unchecked)?;
        Ok(())
    }

    /// Indexes to add to an existing collection. One that holds rows is in use
    /// by another community, so leave it alone or refuse it, as the worker does.
    fn missing_indexes(
        &self,
        collection: &'static Collection,
    ) -> Result<Vec<&'static Index>, Refusal> {
        let mut missing = Vec::new();
        for index in collection.indexes {
            match self.index_state(collection.name, index)? {
                IndexState::Accepted => {}
                IndexState::Missing => missing.push(index),
                IndexState::Wrong if index.required => {
                    return Err(Refusal::Unfit(collection.name, WRONG_INDEX))
                }
                IndexState::Wrong => {}
            }
        }
        if missing.is_empty() {
            return Ok(missing);
        }
        let used = self
            .db
            .collection::<Document>(collection.name)
            .find_one(doc! {})
            .run()?
            .is_some();
        match used {
            false => Ok(missing),
            true if missing.iter().any(|index| index.required) => {
                Err(Refusal::Unfit(collection.name, WRONG_INDEX))
            }
            true => Ok(Vec::new()),
        }
    }

    pub(super) fn check_vacant(
        &self,
        session: &mut ClientSession,
        collection: &Collection,
    ) -> MongoResult<()> {
        let row = self
            .db
            .collection::<Document>(collection.name)
            .find_one(owned_by(self.scope))
            .projection(doc! { "_id": 1 })
            .session(session)
            .run()?;
        match row {
            None => Ok(()),
            Some(_) => Err(Error::custom(Refusal::Exists(collection.name))),
        }
    }

    fn create_collection(&self, collection: &Collection) -> Result<(), Refusal> {
        match self.db.create_collection(collection.name).run() {
            // A second run at the same time was faster.
            Err(error) if code(&error) == Some(NAMESPACE_EXISTS) => Ok(()),
            result => Ok(result?),
        }
    }

    fn create_index(&self, collection: &Collection, index: &Index) -> Result<(), Refusal> {
        self.db
            .collection::<Document>(collection.name)
            .create_index(index.model())
            .run()
            .map(|_| ())
            .map_err(|error| match code(&error) {
                Some(INDEX_OPTIONS_CONFLICT | INDEX_KEY_SPECS_CONFLICT) => {
                    Refusal::Unfit(collection.name, WRONG_INDEX)
                }
                _ => error.into(),
            })
    }
}

pub(super) fn code(error: &Error) -> Option<i32> {
    use mongodb::error::WriteFailure;
    match error.kind.as_ref() {
        ErrorKind::Command(command) => Some(command.code),
        ErrorKind::Write(WriteFailure::WriteError(write)) => Some(write.code),
        _ => None,
    }
}

/// Explain which commands there are, after one that does not exist.
pub fn explain_usage(mut errors: impl Write) {
    let _ = writeln!(errors, "{}", Refusal::Usage("Unknown command."));
}

/// Entry point for the operator, never for the gateway. Uses the worker's own
/// configuration. Returns whether the community was created.
pub fn run_init(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write + IsTerminal,
    errors: impl Write,
) -> bool {
    let run = || {
        let community = Community::parse(args)?;
        needs_terminal(&output)?;
        let invite = Fresh::new()?;
        configured(|host| {
            if !served(host.store.scope.community_id) {
                return Err(Refusal::Config("INTERCORD_COMMUNITY_ID"));
            }
            if let Some(objects) = &host.attachment_objects {
                if objects.any().map_err(|_| Refusal::Unavailable)? {
                    return Err(Refusal::ObjectsExist);
                }
            }
            host.store.create_community(&community, invite.stored)
        })??;
        writeln!(output, "Created the community {}.\n", community.name)
            .map_err(|_| Refusal::NotShown)?;
        invite.show(&mut output)?;
        if !community.direct {
            // The invite is out, so a failure here is no reason for a new one.
            let _ = writeln!(
                output,
                "\nWith --join invite, people need an invite to join after the owner. The owner \
                 can create invites through the host. The desktop client has no screen for it \
                 yet."
            );
        }
        Ok(())
    };
    report(run(), errors)
}

pub(super) fn report(result: Result<(), Refusal>, mut errors: impl Write) -> bool {
    match result {
        Ok(()) => true,
        Err(refusal) => {
            let _ = writeln!(errors, "{refusal}");
            false
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        worker::verify::{survey::Survey, Verdict},
        Layout,
    };
    use intercord_storage::admission::InviteDigest;
    use mongodb::bson::RawDocumentBuf;

    const SCOPE: Scope = Scope {
        origin: "https://intercord.test",
        community_id: "one",
    };

    fn parse(args: &[&str]) -> Result<Community, Refusal> {
        Community::parse(args.iter().map(OsString::from))
    }

    #[test]
    fn arguments_are_strict() {
        assert_eq!(
            parse(&["--join", "open", "--name", "Retro Games"]).unwrap(),
            Community {
                name: "Retro Games".into(),
                description: None,
                direct: true
            }
        );
        let full = ["--name", "A", "--join", "invite", "--description", "B"];
        assert!(!parse(&full).unwrap().direct);
        assert_eq!(parse(&full).unwrap().description.as_deref(), Some("B"));
        for bad in [
            &["--name", "A"][..],
            &["--join", "open"],
            &["--name", "A", "--join"],
            &["--name", "A", "--join", "direct"],
            &["--name", "A", "--join", "Open"],
            &["--name", "A", "--join", "open", "--description", ""],
            &["--name", "A", "--name", "B", "--join", "open"],
            &["--name", "A", "--join", "open", "extra"],
            &["--name", "A", "--join", "open", "--icon", "x"],
            &["--name=A", "--join", "open"],
        ] {
            assert!(matches!(parse(bad), Err(Refusal::Usage(_))), "{bad:?}");
        }
    }

    #[test]
    fn names_that_a_client_or_reader_cannot_show_are_refused() {
        let exact = "é".repeat(100);
        assert!(displayable(&"🟢".repeat(50), MAX_NAME));
        for good in ["A", "Retro Games", "日本語", "👩‍🚀 crew ❤️", "a·b", &exact] {
            assert!(displayable(good, MAX_NAME), "{good:?}");
        }
        let long = "a".repeat(101);
        let emoji = "🟢".repeat(51);
        for bad in [
            "",
            " ",
            " a",
            "a ",
            "a\n",
            "a\u{0}b",
            "a\u{85}b",
            "a\u{202e}b",
            "a\u{2066}b",
            "a\u{200f}b",
            "a\u{61c}b",
            "a\u{2028}b",
            "a\u{2029}b",
            "\u{feff}",
            "a\u{feff}",
            "\u{200b}",
            "\u{3164}",
            "\u{200d}",
            "\u{2800}",
            "\u{fe0f}",
            "\u{17b4}",
            "\u{180b}\u{180e}",
            "\u{200d}\u{34f}\u{17b5}",
            "\u{1d173}",
            "a\u{1bca0}",
            "a\u{e0041}",
            &long,
            &emoji,
        ] {
            assert!(!displayable(bad, MAX_NAME), "{bad:?}");
        }
    }

    #[test]
    fn only_ids_that_the_gateway_serves_are_accepted() {
        assert!(served("0194ad36-298f-7b7a-aee5-a860e50fef23"));
        for bad in [
            "retro",
            "0194AD36-298f-7b7a-aee5-a860e50fef23",
            "0194ad36298f7b7aaee5a860e50fef23",
            "0194ad36-298f-7b7a-aee5-a860e50fef2",
            "0194ad36-298f-7b7a-aee5-a860e50fef2g",
            "0194ad36-298f-7b7a-aee5a-860e50fef23",
        ] {
            assert!(!served(bad), "{bad}");
        }
    }

    #[test]
    fn the_worker_accepts_the_first_rows() {
        let community = parse(&["--name", "A", "--join", "open", "--description", "B"]).unwrap();
        let invite = OwnerInvite {
            digest: InviteDigest([7; 32]),
            expires: 5,
        };
        let rows = community.rows(SCOPE, invite);
        assert_eq!(
            rows.each_ref().map(|(name, _)| *name),
            [
                "policies",
                "community_settings",
                "chat_counters",
                "role_config",
                "upgrades"
            ]
        );
        let [policies, settings, _, role_config, _] =
            rows.each_ref().map(|(_, rows)| rows[0].clone());
        let (policy, joins) = rows::policy(SCOPE, &policies).ok().unwrap();
        assert!(!policy.allow_direct && joins == 0);
        assert_eq!(policies.get_bool("direct"), Ok(true));
        assert!(rows::owner_invite(&policies).ok().unwrap() == Some(invite));
        let settings = rows::settings(SCOPE, &settings).ok().unwrap();
        assert_eq!(settings.name, "A");
        assert_eq!(settings.description.as_deref(), Some("B"));
        let config = rows::role_config(SCOPE, &role_config).ok().unwrap();
        assert_eq!(roles::validate(&config, |_| None), Ok(()));
        // Backups are checked like this, without a database.
        let mut survey = Survey::new(Layout { scope: SCOPE });
        for (name, rows) in &rows {
            let known = collections().into_iter().find(|known| known.name == *name);
            for row in rows {
                survey.read(known.unwrap(), &RawDocumentBuf::try_from(row).unwrap());
            }
        }
        survey.compare();
        assert_eq!(survey.verdict(), Verdict::Sound);
        // The upgrade has nothing left to grant.
        for permission in [roles::ATTACH_FILES, roles::EMBED_LINKS] {
            let (mut config, beside) = (config.clone(), roles::SEND_MESSAGES);
            assert!(!roles::grant_beside(&mut config, beside, permission));
        }
        let (mut config, more) = (config.clone(), roles::REQUEST_TO_SPEAK);
        assert!(!roles::grant_beside(&mut config, roles::CONNECT, more));
    }

    #[test]
    fn messages_name_no_driver_error() {
        let hidden = Error::custom("mongodb://intercord_app:secret@socket");
        assert_eq!(Refusal::from(hidden), Refusal::Unavailable);
        let kept = Error::custom(Refusal::Exists("policies"));
        assert_eq!(Refusal::from(kept), Refusal::Exists("policies"));
    }
}
