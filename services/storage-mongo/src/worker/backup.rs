//! `intercord-mongo --backup`: save one community, with its attachment files,
//! into a new directory.
//!
//! All rows come from one snapshot, so the community can stay in use. The files
//! follow: each was durable before its row, and none ever changes, so a later
//! copy cannot miss one. A backup gets its name only once it is complete and on
//! disk, so one that was interrupted can never look like a backup.
//!
//! ```text
//! intercord-<community>-<UTC time>/
//!     manifest.json, manifest.sha256
//!     rows/<collection>.bson      BSON documents, one after another
//!     files/<sha256>              attachment files
//! ```
mod accept;
pub(super) mod restore;
mod saved;

pub use restore::{run_remove_unfinished_restore, run_restore};
pub use saved::run_check_backup;

use super::{
    attachment_objects::{create_staging, own, private_directory, AttachmentObjects},
    chat, configured,
    init::Refusal,
    schema::collections,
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
    _lock: File,
}

impl Partial {
    fn start(root: &Path, community: &str, taken_at: &str) -> Result<Self, Refusal> {
        let lock = lock(root, community)?;
        let prefix = format!("intercord-{community}-");
        // What a run that was stopped left behind. None is running now.
        for entry in fs::read_dir(root)? {
            let entry = entry?;
            let name = entry.file_name();
            let time = (name.to_str())
                .and_then(|name| name.strip_prefix(".partial-")?.strip_prefix(&prefix));
            // The ID of another community can begin with this one's.
            let is_time = |time: &str| time.bytes().all(|b| matches!(b, b'0'..=b'9' | b'T' | b'Z'));
            if time.is_some_and(is_time) {
                fs::remove_dir_all(entry.path())?;
            }
        }
        // 2026-12-26T21:30:00.125Z becomes 20261226T213000125Z.
        let name = format!("{prefix}{}", taken_at.replace(['-', ':', '.'], ""));
        let partial = Self {
            path: root.join(format!(".partial-{name}")),
            complete: root.join(name),
            _lock: lock,
        };
        for path in ["", "rows", "files"] {
            create_directory(&partial.path.join(path))?;
        }
        Ok(partial)
    }

    /// Write the manifest, make everything durable and give the backup its name.
    fn finish(self, manifest: &Manifest) -> io::Result<PathBuf> {
        let text = serde_json::to_vec_pretty(manifest)?;
        write_file(&self.path.join("manifest.json"), &text)?;
        write_file(
            &self.path.join("manifest.sha256"),
            checksum(&text).as_bytes(),
        )?;
        for directory in ["rows", "files", ""] {
            sync(&self.path.join(directory))?;
        }
        // This never replaces another backup, because those are not empty.
        fs::rename(&self.path, &self.complete)?;
        let named = self.complete.parent().map_or(Ok(()), sync);
        if named.is_err() {
            // It is about to be called failed, so it must not keep its name.
            let _ = fs::rename(&self.complete, &self.path);
        }
        named.map(|()| self.complete.clone())
    }
}

impl Drop for Partial {
    fn drop(&mut self) {
        // Finds nothing once the backup has its name.
        let _ = fs::remove_dir_all(&self.path);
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

impl Store<'_> {
    fn back_up(
        &self,
        target: &Path,
        objects: Option<&AttachmentObjects>,
    ) -> Result<(Survey<'_>, PathBuf), Refusal> {
        if objects.is_some_and(|objects| objects.holds(target)) {
            return Err(Refusal::Backups(
                "must not be inside INTERCORD_ATTACHMENT_OBJECT_DIR",
            ));
        }
        let taken_at = chat::timestamp(DateTime::now())?;
        let partial = Partial::start(target, self.scope.community_id, &taken_at)?;

        // An empty collection has a file too, so that a lost one is noticed.
        let mut files = BTreeMap::new();
        for collection in collections() {
            let file = RowFile::create(&partial.path, collection.name)?;
            files.insert(collection.name, file);
        }
        let mut upgrades = Vec::new();
        let mut survey = self.survey(None, |collection, row| {
            if collection.name == UPGRADES {
                let row = row.try_into().ok();
                upgrades.extend(row.and_then(|row| Some(upgrade::finished_step(&row).ok()?.0)));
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
        let mut attachments = BTreeMap::new();
        survey.read_files(|digest, size| {
            // Without the files, this would not be a backup.
            let objects = objects.ok_or(Refusal::Config("INTERCORD_ATTACHMENT_OBJECT_DIR"))?;
            let content = objects.get(digest, size);
            if let Ok(bytes) = &content {
                write_file(&partial.path.join("files").join(digest), bytes)?;
                attachments.insert(digest.to_owned(), size);
            }
            Ok(content)
        })?;

        let path = partial.finish(&Manifest {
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
        Ok((survey, path))
    }
}

/// Entry point for the operator. Uses the worker's own configuration.
pub fn run_backup(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> Verdict {
    let run = || {
        let mut args = args.into_iter();
        let (Some(target), None) = (args.next(), args.next()) else {
            return Err(Refusal::Usage("--backup needs one directory."));
        };
        configured(|worker| {
            let objects = worker.attachment_objects.as_ref();
            let (survey, path) = worker.store.back_up(target.as_ref(), objects)?;
            // The backup is complete, whether or not anyone reads this.
            let _ = survey.report(&mut output);
            let _ = writeln!(output, "\nSaved {}.\n{PLAIN}", path.display());
            // A community that still needs --upgrade is whole as it is.
            if survey.sound() {
                return Ok(Verdict::Sound);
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
