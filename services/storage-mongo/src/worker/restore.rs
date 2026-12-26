//! `intercord-mongo --restore`: put a backup of one community into a database
//! that has nothing of it.
//!
//! The rows are too many for one transaction. So the first row written is a
//! policy that no worker accepts, and the real one takes its place at the very
//! end. Until then the community cannot be used, and a new run knows that all
//! of it came from a restore, removes it and starts over.
use super::{
    attachment_objects::AttachmentObjects,
    backup::{answer, files::Saved, Stop},
    config, configured,
    init::{owned_by, Refusal},
    now, rows,
    rows::OwnerInvite,
    schema::{collections, Collection},
    verify::Verdict,
};
use crate::{changed, Store};
use intercord_storage::admission::InviteDigest;
use mongodb::{
    bson::{doc, oid::ObjectId, Document, RawDocument, RawDocumentBuf},
    error::{Error, Result as MongoResult},
};
use std::{
    ffi::OsString,
    io::{self, Write},
    path::PathBuf,
};

const POLICIES: &str = "policies";
const RESTORING: &str = "restoring";
/// Upgrade steps that this version knows. It finishes the missing ones.
const STEPS: &[&str] = &[];
/// How much one insert sends. MongoDB accepts 48 MB and 100,000 rows.
const BATCH_BYTES: usize = 8 * 1024 * 1024;
const BATCH_ROWS: usize = 10_000;

/// What does not come back, because it may have been used or taken away after
/// the backup was made.
#[derive(Default)]
struct LeftOut {
    consents: u64,
    invites: u64,
    /// Nobody had joined yet.
    owner_invite: bool,
}

impl Store<'_> {
    fn restore(
        &self,
        backup: &Saved,
        objects: Option<&AttachmentObjects>,
    ) -> Result<LeftOut, Stop> {
        self.check_primary().map_err(Refusal::from)?;
        // Different in each run. The last write of a run that was killed can
        // still arrive, and must not open what this run is filling.
        let mark = doc! { "_id": rows::key(self.scope), RESTORING: ObjectId::new() };
        if let Some(old) = self.unfinished()? {
            self.replace_policy(old, &mark)?;
            self.remove_rows(objects)
                .and_then(|()| self.prepare(false))
                .map_err(unfinished)?;
        } else {
            self.prepare(true)?;
            if let Some(objects) = objects {
                if objects.any().map_err(Refusal::from)? {
                    return Err(Refusal::ObjectsExist.into());
                }
            }
            self.insert_first(&[(POLICIES, mark.clone())])?;
        }
        self.fill(backup, objects, mark).map_err(unfinished)
    }

    /// The mark of an earlier restore of this community that did not finish.
    fn unfinished(&self) -> Result<Option<Document>, Refusal> {
        let policies = self.db.collection::<Document>(POLICIES);
        let row = policies
            .find_one(doc! { "_id": rows::key(self.scope) })
            .run()?;
        Ok(row.filter(|row| row.len() == 2 && row.contains_key(RESTORING)))
    }

    fn replace_policy(&self, old: Document, new: &Document) -> Result<(), Refusal> {
        let policies = self.db.collection::<Document>(POLICIES);
        Ok(policies
            .replace_one(old, new.clone())
            .run()
            .and_then(changed)?)
    }

    /// Remove what an earlier restore left, except for its mark.
    fn remove_rows(&self, objects: Option<&AttachmentObjects>) -> Result<(), Refusal> {
        if let Some(objects) = objects {
            objects.clear()?;
        }
        let others = collections().into_iter().map(|collection| collection.name);
        for name in others.filter(|name| *name != POLICIES) {
            self.db
                .collection::<Document>(name)
                .delete_many(owned_by(self.scope))
                .run()?;
        }
        Ok(())
    }

    fn fill(
        &self,
        backup: &Saved,
        objects: Option<&AttachmentObjects>,
        mark: Document,
    ) -> Result<LeftOut, Stop> {
        let mut left_out = LeftOut::default();
        let mut policy = None;
        let mut batch = Batch::new(self);
        let (_, intact) = backup.survey(|collection, row| {
            match collection.name {
                POLICIES => policy = Some(read(row)?),
                "ownership_consents" => left_out.consents += 1,
                "invites" => {
                    let mut invite = read(row)?;
                    if usable(&invite) {
                        invite.insert("revoked", true);
                        left_out.invites += 1;
                    }
                    let invite = RawDocumentBuf::from_document(&invite);
                    batch.add(collection, invite.map_err(|_| Stop::DamagedBackup)?)?;
                }
                _ => batch.add(collection, row.to_raw_document_buf())?,
            }
            Ok(())
        })?;
        batch.send()?;
        // It was, a moment ago.
        let (true, Some(mut policy)) = (intact, policy) else {
            return Err(Stop::DamagedBackup);
        };
        for file in &backup.manifest.contents.attachments {
            let objects = objects.ok_or(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR"))?;
            let size = usize::try_from(file.bytes).unwrap_or(0);
            let bytes = backup.file(&file.sha256, size);
            let bytes = bytes.map_err(|error| Stop::Read(error.kind()))?;
            objects.put(&file.sha256, &bytes)?;
        }

        // Nobody has joined, so whoever joins first becomes the owner. Keep it
        // closed with an invite that no code matches and that has expired.
        if policy.get_i64("joins") == Ok(0) || policy.get_i32("joins") == Ok(0) {
            left_out.owner_invite = true;
            let closed = OwnerInvite {
                digest: InviteDigest([0; 32]),
                expires: 0,
            };
            policy.insert("owner_invite", rows::owner_invite_row(closed));
        }
        self.replace_policy(mark, &policy)?;
        Ok(left_out)
    }
}

fn unfinished(cause: impl Into<Stop>) -> Stop {
    Stop::Unfinished(Box::new(cause.into()))
}

/// Whether someone could still join with it.
fn usable(invite: &Document) -> bool {
    invite.get_bool("revoked") != Ok(true)
        && invite.get_i32("remaining") != Ok(0)
        && invite.get_i64("expires").is_ok_and(|at| at > now())
}

fn read(row: &RawDocument) -> Result<Document, Stop> {
    Document::try_from(row).map_err(|_| Stop::DamagedBackup)
}

/// Rows of one collection on their way to MongoDB.
struct Batch<'a> {
    store: &'a Store<'a>,
    collection: Option<&'static str>,
    rows: Vec<RawDocumentBuf>,
    bytes: usize,
}

impl<'a> Batch<'a> {
    fn new(store: &'a Store<'a>) -> Self {
        Self {
            store,
            collection: None,
            rows: Vec::new(),
            bytes: 0,
        }
    }

    fn add(&mut self, collection: &'static Collection, row: RawDocumentBuf) -> Result<(), Stop> {
        if self.collection != Some(collection.name)
            || self.bytes + row.as_bytes().len() > BATCH_BYTES
            || self.rows.len() == BATCH_ROWS
        {
            self.send()?;
            self.collection = Some(collection.name);
        }
        self.bytes += row.as_bytes().len();
        self.rows.push(row);
        Ok(())
    }

    fn send(&mut self) -> Result<(), Stop> {
        self.bytes = 0;
        let rows = std::mem::take(&mut self.rows);
        let Some(collection) = self.collection.filter(|_| !rows.is_empty()) else {
            return Ok(());
        };
        let collection = self.store.db.collection::<RawDocumentBuf>(collection);
        let insert: MongoResult<_> = collection.insert_many(rows).ordered(false).run();
        insert.map_err(|error: Error| Refusal::from(error))?;
        Ok(())
    }
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_restore(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    errors: impl Write,
) -> Verdict {
    let run = || {
        let (path, accept) = arguments(args)?;
        configured(|worker| {
            let store = &worker.store;
            let objects = worker.attachment_objects.as_ref();
            let backup = Saved::open(&path)?;
            let manifest = &backup.manifest;
            if (manifest.origin.as_str(), manifest.community.as_str())
                != (store.scope.origin, store.scope.community_id)
            {
                return Err(Stop::OtherCommunity);
            }
            if manifest
                .upgrades
                .iter()
                .any(|step| !STEPS.contains(&step.as_str()))
            {
                return Err(Stop::Newer);
            }
            if objects.is_none() && !manifest.contents.attachments.is_empty() {
                return Err(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR").into());
            }
            // Look at all of it before the first write.
            let (survey, intact) = backup.survey(|_, _| Ok(()))?;
            if !survey.sound() {
                survey.report(&mut output)?;
            }
            if !intact {
                return Err(Stop::DamagedBackup);
            }
            if !survey.sound() && !accept {
                return Err(Stop::Problems);
            }
            drop(survey);
            // Two restores at once would remove each other's rows.
            let lock = config::lock().ok_or(Stop::Busy)?;
            let left_out = store.restore(&backup, objects)?;
            drop(lock);
            let mut survey = store.verify(objects)?;
            survey.compare_older(&manifest.older);
            survey.report(&mut output)?;
            let _ = left_out.explain(&manifest.taken_at, &mut output);
            Ok(survey.verdict())
        })
        .map_err(Refusal::from)?
    };
    answer(run(), "No community was restored.", errors)
}

fn arguments(args: impl IntoIterator<Item = OsString>) -> Result<(PathBuf, bool), Stop> {
    let args: Vec<_> = args.into_iter().collect();
    match &args[..] {
        [path] if path != "--accept-problems" => Ok((path.into(), false)),
        [flag, path] if flag == "--accept-problems" => Ok((path.into(), true)),
        _ => Err(Stop::Usage("--restore [--accept-problems] <backup>")),
    }
}

impl LeftOut {
    /// What the operator has to do now.
    fn explain(&self, taken_at: &str, out: &mut impl Write) -> io::Result<()> {
        writeln!(
            out,
            "\nRestored the community as it was at {taken_at}. Before you start the gateway:\n\n\
             - Make sure that the old host is off for good. Two copies would drift apart.\n\
             - The ID service must use the same member-key as before. With another one, no member \
             can return.\n\
             - If the gateway has a new admission key, the voice server needs the public key that \
             belongs to it.\n\nThen:\n\n\
             - Everything after that time is lost. Repeat the kicks, bans, timeouts and role \
             changes made since. Timeouts end when they would have ended.\n\
             - Everyone signs in again. Nobody has to join again."
        )?;
        if self.owner_invite {
            writeln!(
                out,
                "- Nobody had joined yet. The old owner invite no longer works. Run \
                 intercord-mongo --owner-invite for a new one."
            )?;
        }
        if self.invites > 0 {
            writeln!(
                out,
                "- {} unused invites were revoked, because they may have been used or revoked \
                 since. Make new ones.",
                self.invites
            )?;
        }
        if self.consents > 0 {
            writeln!(
                out,
                "- {} pending consents to own the community were dropped. Ask for them again.",
                self.consents
            )?;
        }
        out.flush()
    }
}
