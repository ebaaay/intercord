//! `intercord-mongo --backup`: save one community, with its attachment files,
//! into a new directory. `--check-backup` checks one without a database.
//!
//! All rows come from one snapshot, so the community can stay in use. The files
//! follow: each was durable before its row, and none ever changes, so a later
//! copy cannot miss one. A backup gets its name only once it is complete and on
//! disk. Nothing is ever written over.
pub(super) mod files;
pub(super) mod manifest;

use super::{
    attachment_objects::AttachmentObjects,
    chat, configured,
    init::Refusal,
    schema::{collections, Collection},
    verify::{survey::Survey, Verdict},
    Layout,
};
use crate::Store;
use files::{Saved, Target};
use intercord_storage::admission::Scope;
use manifest::{Contents, Manifest, StoredFile, FORMAT};
use mongodb::bson::{doc, DateTime, RawDocument};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fmt,
    io::{self, Write},
    path::{Path, PathBuf},
};

const PLAIN: &str = "It holds messages, Discord IDs and files that anyone who can read it can \
open. Keep it private, and encrypt every copy that leaves this machine.\nIt does not hold the \
MongoDB password, the keys of the gateway or the keys of the sign-in service. Save those \
separately. Without the member-key of the sign-in service, no member can return.";

/// Why there is no backup, or nothing to say about one.
#[derive(Debug)]
pub(super) enum Stop {
    Refused(Refusal),
    Usage(&'static str),
    /// The directory for backups cannot be used, and why.
    Target(&'static str),
    Busy,
    Write(io::ErrorKind),
    /// What was named is not a complete backup, and why.
    NotABackup(&'static str),
    Newer,
    Read(io::ErrorKind),
    /// The settings name another community than the backup.
    OtherCommunity,
    /// A file in the backup is not what the manifest says.
    DamagedBackup,
    /// The backup is intact, but the community in it had problems.
    Problems,
    /// A restore began and did not end.
    Unfinished(Box<Stop>),
}

impl fmt::Display for Stop {
    fn fmt(&self, out: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Refused(refusal) => refusal.fmt(out),
            Self::Usage(usage) => write!(out, "Usage: intercord-mongo {usage}"),
            Self::Target(problem) => write!(out, "The directory for backups {problem}."),
            Self::Busy => write!(out, "The same command is already running."),
            Self::Write(kind) => write!(out, "The backup could not be written: {kind}."),
            Self::NotABackup(problem) => write!(out, "This is not a complete backup: {problem}."),
            Self::Newer => write!(
                out,
                "This backup was made by a newer version of Intercord. Use that version."
            ),
            Self::Read(kind) => write!(out, "The backup could not be read: {kind}."),
            Self::OtherCommunity => write!(
                out,
                "This backup belongs to another community or origin. INTERCORD_ORIGIN and \
                 INTERCORD_COMMUNITY_ID must be the ones that --check-backup names."
            ),
            Self::DamagedBackup => write!(out, "This backup is damaged. Use another one."),
            Self::Problems => write!(
                out,
                "The community already had these problems when the backup was made. Use an older \
                 backup, or restore this one with --accept-problems."
            ),
            Self::Unfinished(cause) => write!(
                out,
                "{cause}\nThe restore did not finish. Nobody can use what is there. Run the \
                 command again: it removes that and starts over."
            ),
        }
    }
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

impl From<io::Error> for Stop {
    fn from(error: io::Error) -> Self {
        Self::Write(error.kind())
    }
}

impl Store<'_> {
    fn back_up(
        &self,
        target: &Path,
        objects: Option<&AttachmentObjects>,
    ) -> Result<(Survey<'_>, PathBuf, Manifest), Stop> {
        let target = Target::open(target, objects, self.scope.community_id)?;
        let taken_at = chat::timestamp(DateTime::now()).map_err(Refusal::from)?;
        let mut partial = target.start(&taken_at)?;

        // An empty collection has a file too, so that a lost one is noticed.
        let mut files = BTreeMap::new();
        for collection in collections() {
            files.insert(collection.name, partial.rows(collection.name)?);
        }
        let mut upgrades = Vec::new();
        // A failed write stops the read, which has errors of its own kind only.
        let mut failed = None;
        let survey = self.survey(&mut self.snapshot()?, |collection, row| {
            if collection.name == "upgrades" {
                let step = row.get_document("_id").and_then(|id| id.get_str("upgrade"));
                upgrades.extend(step.map(str::to_owned));
            }
            let Some(file) = files.get_mut(collection.name) else {
                return Ok(());
            };
            file.add(row).map_err(|error| {
                failed = Some(error.kind());
                Refusal::Unavailable
            })
        });
        if let Some(kind) = failed {
            return Err(Stop::Write(kind));
        }
        let mut survey = survey?;
        if let Some(before) = target.older() {
            survey.compare_older(before);
        }
        let mut collections = Vec::new();
        for (name, file) in files {
            collections.push(file.finish(name)?);
        }

        let mut attachments = Vec::new();
        survey.read_files(|digest, size| {
            // Without the files, this would not be a backup.
            let Some(objects) = objects else {
                return Err(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR").into());
            };
            let bytes = partial.file(objects, digest, size)?;
            if bytes.is_ok() {
                attachments.push(StoredFile {
                    sha256: digest.to_owned(),
                    bytes: size as u64,
                });
            }
            Ok::<_, Stop>(bytes)
        })?;

        let server = self.db.run_command(doc! { "buildInfo": 1 }).run();
        let manifest = Manifest {
            format: FORMAT,
            program: env!("CARGO_PKG_VERSION").to_owned(),
            mongodb: server
                .ok()
                .and_then(|info| Some(info.get_str("version").ok()?.to_owned()))
                .unwrap_or_default(),
            origin: self.scope.origin.to_owned(),
            community: self.scope.community_id.to_owned(),
            taken_at,
            sound: survey.sound(),
            older: survey.older(),
            upgrades,
            contents: Contents {
                collections,
                attachments,
            },
        };
        let path = partial.finish(&manifest)?;
        Ok((survey, path, manifest))
    }
}

fn one_path(
    args: impl IntoIterator<Item = OsString>,
    usage: &'static str,
) -> Result<PathBuf, Stop> {
    let mut args = args.into_iter();
    match (args.next(), args.next()) {
        (Some(path), None) => Ok(path.into()),
        _ => Err(Stop::Usage(usage)),
    }
}

pub(super) fn answer(result: Result<Verdict, Stop>, end: &str, mut errors: impl Write) -> Verdict {
    result.unwrap_or_else(|stop| {
        let _ = writeln!(errors, "{stop}\n{end}");
        Verdict::Unchecked
    })
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_backup(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    errors: impl Write,
) -> Verdict {
    let run = || {
        let target = one_path(args, "--backup <directory>")?;
        configured(|worker| {
            let objects = worker.attachment_objects.as_ref();
            let (survey, path, manifest) = worker.store.back_up(&target, objects)?;
            // The backup is complete, whether or not anyone reads this.
            let _ = survey.report(&mut output);
            let _ = writeln!(
                output,
                "\nSaved {} ({} MB).\n{PLAIN}",
                path.display(),
                manifest.contents.bytes().div_ceil(1_000_000)
            );
            if !survey.sound() {
                let _ = writeln!(
                    output,
                    "The backup holds the community as it is, with the problems above. Do not \
                     delete older backups."
                );
            }
            Ok(survey.verdict())
        })
        .map_err(Refusal::from)?
    };
    answer(run(), "No backup was made.", errors)
}

/// Entry point for the operator. Needs no configuration and no database.
pub fn run_check_backup(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    errors: impl Write,
) -> Verdict {
    let run = || {
        let backup = Saved::open(&one_path(args, "--check-backup <backup>")?)?;
        let (survey, _) = backup.survey(|_, _| Ok(()))?;
        let manifest = &backup.manifest;
        writeln!(
            output,
            "A backup of community {} at {}, taken {}.",
            manifest.community, manifest.origin, manifest.taken_at
        )
        .and_then(|()| survey.report(&mut output))?;
        if backup.exposed() {
            let _ = writeln!(output, "Other users of this machine can read it.");
        }
        if !survey.sound() && !manifest.sound {
            let _ = writeln!(
                output,
                "The community already had problems when this backup was made."
            );
        }
        Ok(survey.verdict())
    };
    answer(run(), "The backup was not checked.", errors)
}

impl Saved {
    fn layout(&self) -> Layout<'_> {
        Layout {
            scope: Scope {
                origin: &self.manifest.origin,
                community_id: &self.manifest.community,
            },
        }
    }

    /// Check every file against the manifest, and the community as `--verify`
    /// does. `keep` gets each row, also of a file that turns out to be damaged.
    /// Also says whether the backup is intact, whatever the community was like.
    pub(super) fn survey(
        &self,
        mut keep: impl FnMut(&'static Collection, &RawDocument) -> Result<(), Stop>,
    ) -> Result<(Survey<'_>, bool), Stop> {
        const DAMAGED: &str = "the file in the backup is damaged";
        let mut damaged = false;
        let mut survey = Survey::new(self.layout());
        for entry in &self.manifest.contents.collections {
            let collection = collections()
                .into_iter()
                .find(|known| known.name == entry.name);
            let collection = collection.ok_or(Stop::Newer)?;
            let intact = self.rows(entry, |row| {
                survey.read(collection, row);
                keep(collection, row)
            })?;
            if !intact {
                damaged = true;
                survey.problem(collection.name, DAMAGED);
            }
        }
        survey.compare();
        survey.read_files(|digest, size| {
            let bytes = self.file(digest, size);
            damaged |= bytes.is_err() && self.lists(digest);
            Ok::<_, Stop>(bytes)
        })?;
        for _ in 0..self.unlisted()? {
            damaged = true;
            survey.problem("manifest", "files that it does not list, or lists in vain");
        }
        survey.compare_older(&self.manifest.older);
        // Some losses show only next to an earlier backup.
        if survey.sound() && !self.manifest.sound {
            survey.problem("manifest", "problems that only an earlier backup shows");
        }
        Ok((survey, !damaged))
    }

    fn lists(&self, digest: &str) -> bool {
        let files = &self.manifest.contents.attachments;
        files.iter().any(|file| file.sha256 == digest)
    }
}
