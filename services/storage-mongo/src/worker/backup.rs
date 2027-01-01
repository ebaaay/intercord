//! `intercord-mongo --backup`: save one community, with its attachment files,
//! into a new directory.
//!
//! All rows come from one snapshot, so the community can stay in use. The files
//! follow: each was durable before its row, and none ever changes, so a later
//! copy cannot miss one. Room for the community itself always stays free. A
//! backup gets its name only once it is complete and on
//! disk, so one that was interrupted can never look like a backup.
//!
//! ```text
//! intercord-<community>-<UTC time>/
//!     manifest.json, manifest.sha256
//!     rows/<collection>.bson      BSON documents, one after another
//!     files/<sha256>              attachment files
//! ```
mod accept;
mod keep;
pub(super) mod restore;
mod saved;

use keep::Cleared;
pub use restore::{run_remove_unfinished_restore, run_restore};
pub use saved::run_check_backup;
use saved::Saved;

use super::{
    attachment_objects::{create_staging, own, private_directory, AttachmentObjects},
    chat, configured,
    init::Refusal,
    schema::{collections, Collection},
    upgrade::{self, UPGRADES},
    verify::{survey::Survey, Verdict},
};
use crate::Store;
use mongodb::bson::{DateTime, RawDocument};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    ffi::OsString,
    fs::{self, DirBuilder, File, TryLockError},
    io::{self, BufWriter, Write},
    path::{Path, PathBuf},
};

/// The arrangement of a backup's files. A change that an older program would
/// misread needs a new number.
const FORMAT: u32 = 1;

/// After so many bytes of rows, the free space is looked at again.
const CHUNK: u64 = 16 << 20;

const PLAIN: &str = "It is not encrypted: whoever can read it can read all messages and files. It \
does not hold any password or key. Save the settings and keys of the gateway and of the sign-in \
service separately.";

/// `manifest.json`: what a backup holds, and the checksum of every file in it.
#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest {
    format: u32,
    /// The program that made it, and the number that `oldestWorker` in
    /// `upgrades` is compared with.
    program: String,
    worker: i32,
    /// The upgrade steps that the community has been through. It may lack some.
    upgrades: Vec<String>,
    origin: String,
    community: String,
    /// When the backup began, by the clock of this machine.
    taken_at: String,
    /// Whether the check found no problems.
    sound: bool,
    /// What it found, as it is printed, and how often. Without this, nobody can
    /// say later what a collection lacks that was lost as a whole.
    #[serde(default)]
    problems: BTreeMap<String, u64>,
    collections: Vec<Rows>,
    /// The size of each file, by its SHA-256.
    attachments: BTreeMap<String, usize>,
}

#[derive(Default, Deserialize, Serialize)]
struct Rows {
    name: String,
    rows: u64,
    bytes: usize,
    sha256: String,
}

impl From<io::Error> for Refusal {
    fn from(error: io::Error) -> Self {
        Self::Write(error.kind())
    }
}

/// 2026-12-26T21:30:00.125Z becomes 20261226T213000125Z, so names sort by time.
fn backup_name(community: &str, taken_at: &str) -> String {
    let time = taken_at.replace(['-', ':', '.'], "");
    format!("intercord-{community}-{time}")
}

/// Whether a name ends like that. The ID of another community can begin with
/// this one's.
fn is_time(time: &str) -> bool {
    let digits = |part: &str| part.bytes().all(|byte| byte.is_ascii_digit());
    time.len() == 19 && time.is_ascii() && {
        let (day, rest) = time.split_at(8);
        digits(day) && rest.starts_with('T') && rest.ends_with('Z') && digits(&rest[1..10])
    }
}

/// The content of `manifest.sha256`, as `sha256sum --check` reads it.
fn checksum(manifest: &[u8]) -> String {
    format!("{}  manifest.json\n", hex::encode(Sha256::digest(manifest)))
}

fn create_directory(path: &Path) -> io::Result<()> {
    #[allow(unused_mut)]
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    std::os::unix::fs::DirBuilderExt::mode(&mut builder, 0o700);
    builder.create(path)
}

fn write_file(path: &Path, content: &[u8]) -> io::Result<()> {
    let mut file = create_staging(path)?;
    file.write_all(content)?;
    file.sync_all()
}

fn sync(directory: &Path) -> io::Result<()> {
    File::open(directory)?.sync_all()
}

/// The operator's directory, if nobody else can open it, and the lock of the
/// only run that may save this community there now.
fn lock(root: &Path, community: &str) -> Result<File, Refusal> {
    if !root.is_absolute() {
        return Err(Refusal::Backups("needs an absolute path"));
    }
    let meta = fs::symlink_metadata(root)
        .map_err(|_| Refusal::Backups("does not exist or cannot be opened"))?;
    if !private_directory(&meta) {
        return Err(Refusal::Backups(
            "must be a directory with mode 0700, and not a link",
        ));
    }
    // An administrator can write here too, but then the owner could not read it.
    // Compared first, because a lock file of theirs would stop the owner's runs.
    if !own(&meta) {
        return Err(Refusal::Backups("belongs to another system user"));
    }
    let path = root.join(format!(".intercord-{community}.lock"));
    let lock = match create_staging(&path) {
        Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
            File::options().write(true).open(&path)?
        }
        lock => lock?,
    };
    match lock.try_lock() {
        Ok(()) => Ok(lock),
        Err(TryLockError::WouldBlock) => Err(Refusal::Busy),
        Err(TryLockError::Error(error)) => Err(error.into()),
    }
}

/// A backup without its final name. It is removed if it does not get one.
struct Partial {
    path: PathBuf,
    complete: PathBuf,
    /// What stopped runs left here and this one could not remove.
    stuck: Vec<PathBuf>,
    _lock: File,
}

impl Partial {
    fn start(root: &Path, community: &str, taken_at: &str) -> Result<Self, Refusal> {
        let lock = lock(root, community)?;
        let prefix = format!(".partial-{}", backup_name(community, ""));
        // What a run that was stopped left behind. None is running now. If it
        // cannot be removed, that is no reason to make no backup.
        let mut stuck = Vec::new();
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            let time = name.to_str().and_then(|name| name.strip_prefix(&prefix));
            if time.is_some_and(is_time) && keep::erase(&entry.path()).is_err() {
                stuck.push(entry.path());
            }
        }
        let name = backup_name(community, taken_at);
        let partial = Self {
            path: root.join(format!(".partial-{name}")),
            complete: root.join(name),
            stuck,
            _lock: lock,
        };
        for path in ["", "rows", "files"] {
            create_directory(&partial.path.join(path))?;
        }
        Ok(partial)
    }

    /// Write the manifest and make everything durable.
    fn write(&self, manifest: &Manifest) -> io::Result<()> {
        let text = serde_json::to_vec_pretty(manifest)?;
        write_file(&self.path.join("manifest.json"), &text)?;
        write_file(
            &self.path.join("manifest.sha256"),
            checksum(&text).as_bytes(),
        )?;
        for directory in ["rows", "files", ""] {
            sync(&self.path.join(directory))?;
        }
        Ok(())
    }

    /// Give the backup its name. The lock stays.
    fn finish(&self) -> io::Result<()> {
        // This never replaces another backup, because those are not empty.
        fs::rename(&self.path, &self.complete)?;
        let named = self.complete.parent().map_or(Ok(()), sync);
        if named.is_err() {
            // It is about to be called failed, so it must not keep its name.
            let _ = fs::rename(&self.complete, &self.path);
        }
        named
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        // Finds nothing once the backup has its name.
        let _ = keep::erase(&self.path);
    }
}

struct RowFile {
    file: BufWriter<File>,
    digest: Sha256,
    saved: Rows,
}

impl RowFile {
    fn create(partial: &Path, name: &str) -> io::Result<Self> {
        let file = create_staging(&partial.join(format!("rows/{name}.bson")))?;
        Ok(Self {
            file: BufWriter::with_capacity(1 << 17, file),
            digest: Sha256::new(),
            saved: Rows {
                name: name.to_owned(),
                ..Rows::default()
            },
        })
    }

    fn add(&mut self, row: &RawDocument) -> io::Result<()> {
        self.digest.update(row.as_bytes());
        self.saved.rows += 1;
        self.saved.bytes += row.as_bytes().len();
        self.file.write_all(row.as_bytes())
    }

    fn finish(mut self) -> io::Result<Rows> {
        self.file.flush()?;
        self.file.get_ref().sync_all()?;
        self.saved.sha256 = hex::encode(self.digest.finalize());
        Ok(self.saved)
    }
}

struct Made<'a> {
    survey: Survey<'a>,
    path: PathBuf,
    stuck: Vec<PathBuf>,
    /// With `--keep`, and only if the community has no problems.
    cleared: Option<io::Result<Cleared>>,
}

impl Store<'_> {
    fn back_up(
        &self,
        target: &Path,
        objects: Option<&AttachmentObjects>,
        keep: Option<usize>,
    ) -> Result<Made<'_>, Refusal> {
        if objects.is_some_and(|objects| objects.holds(target)) {
            return Err(Refusal::Backups(
                "must not be inside INTERCORD_ATTACHMENT_OBJECT_DIR",
            ));
        }
        let taken_at = chat::timestamp(DateTime::now())?;
        let partial = Partial::start(target, self.scope.community_id, &taken_at)?;
        // The database can lie on the same disk, so its room is never used.
        // The rows take about as much as last time, and are counted meanwhile.
        let earlier = || keep::Earlier::find(target, self.scope, &partial.complete);
        // One file for each collection, and two for the manifest.
        let few = collections().len() as u64 + 2;
        keep::room(target, earlier()?.rows(), few)?;
        let mut unwatched = 0;

        // An empty collection has a file too, so that a lost one is noticed.
        let mut files = BTreeMap::new();
        for collection in collections().into_iter().filter(|known| known.saved) {
            let file = RowFile::create(&partial.path, collection.name)?;
            files.insert(collection.name, file);
        }
        let mut upgrades = Vec::new();
        let saved = |known: &Collection| known.saved;
        let mut survey = self.survey(None, saved, |collection, row| {
            if collection.name == UPGRADES {
                let row = row.try_into().ok();
                upgrades.extend(row.and_then(|row| Some(upgrade::finished_step(&row).ok()?.0)));
            }
            unwatched += row.as_bytes().len() as u64;
            if unwatched >= CHUNK {
                keep::room(target, CHUNK, few)?;
                unwatched = 0;
            }
            let file = files.get_mut(collection.name);
            Ok(file.map_or(Ok(()), |file| file.add(row))?)
        })?;
        if survey.incomplete() {
            return Err(Refusal::UnknownData);
        }
        let collections = files.into_values().map(RowFile::finish);
        let collections = collections.collect::<io::Result<_>>()?;

        // Only files that a row still needs, so none of a deleted message.
        let (bytes, count) = survey.files_on_disk();
        keep::room(target, bytes, count + 2)?;
        let mut attachments = BTreeMap::new();
        survey.read_files(|digest, size| {
            // Without the files, this would not be a backup.
            let objects = objects.ok_or(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR"))?;
            let content = objects.get(digest, size);
            if let Ok(bytes) = &content {
                keep::room(target, size as u64, 1)?;
                write_file(&partial.path.join("files").join(digest), bytes)?;
                attachments.insert(digest.to_owned(), size);
            }
            Ok(content)
        })?;

        partial.write(&Manifest {
            format: FORMAT,
            program: env!("CARGO_PKG_VERSION").to_owned(),
            worker: upgrade::WORKER,
            upgrades,
            origin: self.scope.origin.to_owned(),
            community: self.scope.community_id.to_owned(),
            taken_at,
            sound: survey.sound(),
            problems: accept::by_name(survey.problems()),
            collections,
            attachments,
        })?;
        // Older ones may go only for one that can be read again as it was saved.
        let keep = keep.filter(|_| survey.sound());
        let written = keep
            .map(|_| Saved::open(partial.path.clone()))
            .transpose()?;
        let proven = written.as_ref().map(Saved::prove).transpose()?;
        partial.finish()?;
        // From here on there is a backup, whatever happens to the older ones.
        let cleared = keep.zip(proven);
        let cleared = cleared.map(|(keep, new)| Ok(earlier()?.remove(&new, self.scope, keep)));
        Ok(Made {
            survey,
            path: partial.complete.clone(),
            stuck: partial.stuck.clone(),
            cleared,
        })
    }
}

fn lines(paths: &[PathBuf]) -> String {
    let lines = paths.iter().map(|path| format!("\n    {}", path.display()));
    lines.collect()
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_backup(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> Verdict {
    let run = || {
        let args: Vec<_> = args.into_iter().collect();
        let (target, keep) = match &args[..] {
            [target] if target != "--keep" => (target, None),
            [flag, number, target] if flag == "--keep" => {
                let number = number.to_str().and_then(|number| number.parse().ok());
                let number = number.filter(|number| (1..=1_000).contains(number));
                let wrong = Refusal::Usage("--keep needs a number from 1 to 1000.");
                (target, Some(number.ok_or(wrong)?))
            }
            _ => return Err(Refusal::Usage("--backup needs one directory.")),
        };
        configured(|worker| {
            let objects = worker.attachment_objects.as_ref();
            let made = worker.store.back_up(target.as_ref(), objects, keep)?;
            let Made { survey, path, .. } = made;
            let mut verdict = Verdict::Sound;
            // The backup is complete, whether or not anyone reads this.
            let _ = survey.report(&mut output);
            let _ = writeln!(output, "\nSaved {}.\n{PLAIN}", path.display());
            if !made.stuck.is_empty() {
                let _ = writeln!(
                    errors,
                    "Unfinished backups of earlier runs could not be removed, and take space:{}",
                    lines(&made.stuck)
                );
                // Without --keep, nobody asked for less.
                if keep.is_some() {
                    verdict = Verdict::Damaged;
                }
            }
            if let Some(cleared) = made.cleared {
                let cleared = cleared.unwrap_or_else(|error| Cleared {
                    failed: Some(error.kind()),
                    ..Cleared::default()
                });
                let _ = writeln!(
                    output,
                    "It was read again and is right. Older backups removed: {}.",
                    cleared.removed
                );
                if cleared.alone > 0 {
                    let _ = writeln!(
                        output,
                        "Left alone, because they are not backups as this command made them, \
                         have a later time or are protected: {}.",
                        cleared.alone
                    );
                }
                if !cleared.needed.is_empty() {
                    let _ = writeln!(
                        errors,
                        "Older backups were kept, because they have data that the new one lacks, \
                         or cannot be read:{}\nThe community lost it since, or somebody made it \
                         again or restored an older state. Find out which. Then move away or \
                         delete these backups by hand.",
                        lines(&cleared.needed)
                    );
                    verdict = Verdict::Damaged;
                }
                if let Some(kind) = cleared.failed {
                    let _ = writeln!(
                        errors,
                        "This backup is complete, but an older one could not be removed: {kind}. \
                         The disk may fill up."
                    );
                    verdict = Verdict::Damaged;
                }
            }
            // A community that still needs --upgrade is whole as it is.
            if survey.sound() {
                return Ok(verdict);
            }
            let _ = writeln!(
                output,
                "It holds the community with the problems above. Do not delete older backups."
            );
            Ok(Verdict::Damaged)
        })?
    };
    run().unwrap_or_else(|refusal: Refusal| {
        let _ = writeln!(errors, "{refusal}\nNo backup was made.");
        Verdict::Unchecked
    })
}
