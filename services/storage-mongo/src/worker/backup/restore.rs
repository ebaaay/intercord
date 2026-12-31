//! `intercord-mongo --restore`: put a backup where nothing of its community
//! exists.
//!
//! The rows are too many for one transaction. So the first one written is a mark
//! in place of the join policy, which every worker reads and none accepts like
//! that. The policy itself takes its place as the very last step, once all that
//! was written has been read back and compared.
//!
//! A run that was killed or fell asleep can have a write on its way that arrives
//! at any time later. So every write is one transaction with a change of the run's
//! own mark, and fails once that mark is gone.
use super::saved::{check, Saved};
use crate::{
    changed, rows,
    worker::{
        attachment_objects::AttachmentObjects,
        configured,
        init::{code, Refusal, DUPLICATE_KEY},
        schema::{collections, Collection, Kind},
        verify::Verdict,
    },
    CompareMiss, Store,
};
use mongodb::{
    bson::{doc, oid::ObjectId, Document, RawDocument, RawDocumentBuf},
    error::{Error, ErrorKind, Result as MongoResult},
    sync::ClientSession,
};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    io::{self, Write},
};

pub(in crate::worker) const POLICIES: &str = "policies";
/// The field of the mark. No policy has it.
pub(in crate::worker) const RESTORING: &str = "restoring";
/// How much one insert sends. MongoDB accepts 48 MB and 100,000 rows.
const BATCH_BYTES: usize = 8 * 1024 * 1024;
const BATCH_ROWS: usize = 10_000;
/// Counts in the mark what its run has written, because only a real change keeps
/// other writers away.
const WRITES: &str = "writes";
/// The driver repeats a transaction for two minutes, also if the server is gone.
const TRIES: u32 = 5;

/// A checksum of the rows of each collection, in any order.
type Sums = BTreeMap<&'static str, [u8; 32]>;

fn add(sums: &mut Sums, collection: &Collection, row: &RawDocument) {
    // These rows go away by themselves, also while they are being restored.
    let expires = |index: &crate::worker::schema::Index| index.kind == Kind::Expiry;
    if !collection.indexes.iter().any(expires) {
        let sum = sums.entry(collection.name).or_default();
        for (sum, byte) in sum.iter_mut().zip(Sha256::digest(row.as_bytes())) {
            *sum ^= byte;
        }
    }
}

/// Rows of one collection on their way to MongoDB.
struct Batch<'a> {
    store: &'a Store<'a>,
    mark: &'a Document,
    collection: &'static str,
    rows: Vec<RawDocumentBuf>,
    bytes: usize,
}

impl Batch<'_> {
    fn add(&mut self, collection: &'static str, row: &RawDocument) -> MongoResult<()> {
        let size = row.as_bytes().len();
        if self.collection != collection
            || self.bytes + size > BATCH_BYTES
            || self.rows.len() == BATCH_ROWS
        {
            self.send()?;
            self.collection = collection;
        }
        self.bytes += size;
        self.rows.push(row.to_raw_document_buf());
        Ok(())
    }

    fn send(&mut self) -> MongoResult<()> {
        self.bytes = 0;
        let rows = std::mem::take(&mut self.rows);
        if rows.is_empty() {
            return Ok(());
        }
        let collection = self.store.db.collection::<RawDocumentBuf>(self.collection);
        self.store.fenced(self.mark, |session| {
            let sent = collection.insert_many(&rows).session(session).run();
            sent.map(|_| ()).map_err(|error| match error.kind.as_ref() {
                ErrorKind::InsertMany(many)
                    if (many.write_errors.iter().flatten())
                        .any(|row| row.code == DUPLICATE_KEY) =>
                {
                    Error::custom(Refusal::Interrupted(format!(
                        "something else has written to {}, or two rows of the backup exclude each \
                         other",
                        self.collection
                    )))
                }
                _ => error,
            })
        })
    }
}

/// Why a restore stopped after its first write.
fn stopped(refusal: Refusal) -> Refusal {
    Refusal::Interrupted(match refusal {
        Refusal::TakenOver => return refusal,
        Refusal::Interrupted(cause) => cause,
        Refusal::Read(_) | Refusal::NotABackup(_) => {
            "the backup could not be read, or changed meanwhile".into()
        }
        _ => "MongoDB is not available, has no space left or refused a request".into(),
    })
}

impl Store<'_> {
    /// Whether a restore of this community has begun and not finished.
    pub(in crate::worker) fn restoring(&self, session: &mut ClientSession) -> MongoResult<bool> {
        let row = self.read(session, POLICIES, rows::key(self.scope))?;
        Ok(row.is_some_and(|row| row.contains_key(RESTORING)))
    }

    /// Different in each run, so that a run can only open what it wrote itself.
    fn new_mark(&self) -> Document {
        doc! { "_id": rows::key(self.scope), RESTORING: ObjectId::new() }
    }

    /// Do this in one transaction, and only while the mark of this run is there.
    fn fenced<T>(
        &self,
        mark: &Document,
        mut act: impl FnMut(&mut ClientSession) -> MongoResult<T>,
    ) -> MongoResult<T> {
        let policies = self.db.collection::<Document>(POLICIES);
        let mut tries = 0;
        let mut session = self.client.start_session().run()?;
        self.in_transaction(&mut session, |session| {
            tries += 1;
            let more = policies.update_one(mark.clone(), doc! { "$inc": { WRITES: 1_i64 } });
            let done = match more.session(&mut *session).run() {
                Ok(found) if found.matched_count == 0 => Err(Error::custom(Refusal::TakenOver)),
                Ok(_) => act(session),
                Err(error) => Err(error),
            };
            done.map_err(|error| match tries {
                ..TRIES => error,
                _ => Error::custom(Refusal::from(error)),
            })
        })
    }

    /// The same for `--check`, which knows already that something is wrong.
    pub(in crate::worker) fn unfinished(&self) -> bool {
        let session = self.client.start_session().run();
        session.is_ok_and(|mut session| self.restoring(&mut session).unwrap_or(false))
    }

    /// Refuse a place that has anything of this community. Changes nothing.
    fn check_empty(&self, objects: Option<&AttachmentObjects>) -> Result<(), Refusal> {
        self.check_primary()?;
        let mut session = self.client.start_session().run()?;
        if self.restoring(&mut session)? {
            return Err(Refusal::Restoring);
        }
        for collection in collections() {
            self.check_vacant(&mut session, collection)?;
        }
        if self.unknown_collections(&mut session)? > 0 {
            return Err(Refusal::UnknownData);
        }
        match objects.map(AttachmentObjects::any) {
            None | Some(Ok(false)) => Ok(()),
            Some(Ok(true)) => Err(Refusal::FilesLeft),
            Some(Err(_)) => Err(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR")),
        }
    }

    fn restore(
        &self,
        backup: &Saved,
        objects: Option<&AttachmentObjects>,
        out: &mut impl Write,
    ) -> Result<(), Refusal> {
        self.prepare()?;
        let mark = self.new_mark();
        let policies = self.db.collection::<Document>(POLICIES);
        // Finds nothing, but fails without the right that the last step needs.
        policies.replace_one(mark.clone(), &mark).run()?;
        if let Err(error) = policies.insert_one(&mark).run() {
            // Another run, or --init, was faster.
            return Err(match code(&error) {
                Some(DUPLICATE_KEY) => Refusal::Exists(POLICIES),
                // The write can have arrived all the same.
                _ => match self.client.start_session().run() {
                    Ok(mut session) => match self.restoring(&mut session) {
                        Ok(true) => stopped(error.into()),
                        Ok(false) => error.into(),
                        Err(_) => Refusal::Beginning,
                    },
                    Err(_) => Refusal::Beginning,
                },
            });
        }
        let policy = self.fill(&mark, backup, objects, out);
        // Rows that are missing can have been removed by another run.
        let policy = policy.map_err(|refusal| match self.fenced(&mark, |_| Ok(())) {
            Err(error) if Refusal::from(error.clone()) == Refusal::TakenOver => Refusal::TakenOver,
            _ => stopped(refusal),
        })?;
        let policies = self.db.collection::<RawDocumentBuf>(POLICIES);
        let opened = policies.replace_one(mark, policy).run().and_then(changed);
        opened.map_err(|error| match error.get_custom::<CompareMiss>() {
            Some(_) => Refusal::TakenOver,
            None => Refusal::Opening,
        })
    }

    /// Write everything except the policy, compare it with the backup and return
    /// the policy.
    fn fill(
        &self,
        mark: &Document,
        backup: &Saved,
        objects: Option<&AttachmentObjects>,
        out: &mut impl Write,
    ) -> Result<RawDocumentBuf, Refusal> {
        let (mut policy, mut sent, mut stored) = (None, Sums::new(), Sums::new());
        let mut batch = Batch {
            store: self,
            mark,
            collection: POLICIES,
            rows: Vec::new(),
            bytes: 0,
        };
        // It was proven a moment ago, and is proven again while it is used.
        let mut survey = backup.survey(|collection, row| {
            add(&mut sent, collection, row);
            if collection.name == POLICIES {
                policy = Some(row.to_raw_document_buf());
                return Ok(());
            }
            Ok(batch.add(collection.name, row)?)
        })?;
        batch.send()?;
        let intact = backup.read_files(&mut survey, |sha256, content| {
            let objects = objects.ok_or(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR"))?;
            self.fenced(mark, |_| Ok(()))?;
            let kept = objects.put(sha256, content).map_err(|error| error.kind());
            kept.map_err(|kind| {
                Refusal::Interrupted(format!("an attachment file could not be written: {kind}"))
            })
        })?;
        let sound = intact && survey.sound();
        drop(survey);
        let other = || Refusal::Read(io::ErrorKind::InvalidData);
        let policy = policy.filter(|_| sound).ok_or_else(other)?;

        let survey = self.verify(objects, Some(&policy), |collection, row| {
            add(&mut stored, collection, row);
            Ok(())
        })?;
        let names = collections().into_iter().map(|collection| collection.name);
        let differ: Vec<_> = names
            .filter(|name| stored.get(name) != sent.get(name))
            .collect();
        if !differ.is_empty() {
            return Err(Refusal::Interrupted(format!(
                "MongoDB does not hold what the backup holds in {}",
                differ.join(", ")
            )));
        }
        if !survey.sound() {
            let _ = survey.report(out);
            let problems = "what was written has the problems above";
            return Err(Refusal::Interrupted(problems.into()));
        }
        // Before the community opens, but nobody has to read it.
        let _ = writeln!(out, "\nWrote everything and read it back.");
        let _ = survey.report(out);
        Ok(policy)
    }
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_restore(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> Verdict {
    let run = || {
        let mut args = args.into_iter();
        let (Some(backup), None) = (args.next(), args.next()) else {
            return Err(Refusal::Usage("--restore needs one backup."));
        };
        let backup = Saved::open(backup.into())?;
        configured(|worker| {
            let (store, objects) = (&worker.store, worker.attachment_objects.as_ref());
            let saved = &backup.manifest;
            if (&*saved.origin, &*saved.community) != (store.scope.origin, store.scope.community_id)
            {
                let which = format!("community {} at {}", saved.community, saved.origin);
                return Err(Refusal::OtherBackup(which));
            }
            if objects.is_none() && !saved.attachments.is_empty() {
                return Err(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR"));
            }
            if objects.is_some_and(|objects| !objects.own()) {
                return Err(Refusal::OtherOwner);
            }
            store.check_empty(objects)?;
            // All of it, before the first write.
            if check(&backup, None, &mut output)? != Verdict::Sound {
                return Err(Refusal::Problems);
            }
            store.restore(&backup, objects, &mut output)?;
            // The community is open, whether or not anyone reads this.
            let _ = writeln!(
                output,
                "\nRestored the community as it was at {}. Before you start the gateway, run \
                 --check, which says if anything is left to do, and then --verify, both with the \
                 worker's settings. Only --verify notices if the worker uses another directory \
                 for attachment files. The keys and passwords of the gateway and of the sign-in \
                 service were not in the backup.",
                saved.taken_at
            );
            Ok(())
        })?
    };
    let Err(refusal) = run() else {
        return Verdict::Sound;
    };
    let _ = writeln!(errors, "{refusal}");
    if !matches!(
        refusal,
        Refusal::Interrupted(_) | Refusal::Opening | Refusal::TakenOver
    ) {
        let _ = writeln!(errors, "Nothing was restored.");
    }
    Verdict::Unchecked
}
