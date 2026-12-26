//! The files of a backup:
//!
//! ```text
//! intercord-<community>-<time>/
//!     manifest.json, manifest.sha256
//!     rows/<collection>.bson      BSON documents, one after another
//!     files/<sha256>              attachment files
//! ```
//!
//! Directories have mode 0700 and files 0600. Attachment files never change, so
//! a backup shares the ones it has in common with the one before it (hard
//! links), and each backup is still complete on its own.
use super::{
    manifest::{Manifest, Rows, StoredFile},
    Stop,
};
use crate::worker::{
    attachment_objects::{create_staging, private_directory, private_file, AttachmentObjects},
    verify::survey::Older,
};
use mongodb::bson::{RawDocument, RawDocumentBuf};
use sha2::{Digest, Sha256};
use std::{
    collections::{HashMap, HashSet},
    fs::{self, DirBuilder, File, TryLockError},
    io::{self, BufReader, BufWriter, Read, Write},
    path::{Path, PathBuf},
};

const MANIFEST: &str = "manifest.json";
const CHECKSUM: &str = "manifest.sha256";
/// The largest BSON document that MongoDB stores, and some room.
const MAX_ROW: usize = 17 * 1024 * 1024;
const MAX_MANIFEST: u64 = 1024 * 1024 * 1024;

fn create_directory(path: &Path) -> io::Result<()> {
    #[allow(unused_mut)]
    let mut builder = DirBuilder::new();
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        builder.mode(0o700);
    }
    builder.create(path)
}

fn sync(path: &Path) -> io::Result<()> {
    File::open(path)?.sync_all()
}

/// The directory that holds the backups of one or more communities.
pub(super) struct Target {
    root: PathBuf,
    /// What the names of this community's backups begin with.
    prefix: String,
    /// The newest complete backup.
    previous: Option<PathBuf>,
    /// What the newest backup without problems had of older data.
    older: Option<Older>,
    _lock: File,
}

impl Target {
    pub(super) fn open(
        root: &Path,
        objects: Option<&AttachmentObjects>,
        community: &str,
    ) -> Result<Self, Stop> {
        let meta = fs::symlink_metadata(root);
        if !root.is_absolute() {
            return Err(Stop::Target("needs an absolute path"));
        }
        let Ok(meta) = meta else {
            return Err(Stop::Target("does not exist or cannot be read"));
        };
        if !private_directory(&meta) {
            return Err(Stop::Target(
                "must be a directory with mode 0700, and not a link",
            ));
        }
        let root = fs::canonicalize(root)?;
        if objects
            .and_then(|objects| fs::canonicalize(objects.root()).ok())
            .is_some_and(|objects| root.starts_with(objects))
        {
            return Err(Stop::Target(
                "must not be in INTERCORD_ATTACHMENT_OBJECT_DIR",
            ));
        }
        let lock = root.join(format!(".intercord-{community}.lock"));
        let lock = match create_staging(&lock) {
            Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                File::options().write(true).open(&lock)?
            }
            lock => lock?,
        };
        match lock.try_lock() {
            Ok(()) => {}
            Err(TryLockError::WouldBlock) => return Err(Stop::Busy),
            Err(TryLockError::Error(error)) => return Err(error.into()),
        }
        let prefix = format!("intercord-{community}-");
        let mut found = Vec::new();
        for entry in fs::read_dir(&root)? {
            let path = entry?.path();
            let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
                continue;
            };
            if name.starts_with(&format!(".partial-{prefix}")) {
                // Only an earlier run that was stopped leaves one, because this
                // one holds the lock.
                fs::remove_dir_all(&path)?;
            } else if name.starts_with(&prefix) {
                found.push(path);
            }
        }
        found.sort();
        let good = |path: &PathBuf| {
            let manifest = Saved::open(path).ok()?.manifest;
            manifest.sound.then_some(manifest.older)
        };
        let older = found.iter().rev().find_map(good);
        let previous = found.pop();
        Ok(Self {
            root,
            prefix,
            previous,
            older,
            _lock: lock,
        })
    }

    pub(super) fn older(&self) -> Option<&Older> {
        self.older.as_ref()
    }

    pub(super) fn start(&self, taken_at: &str) -> io::Result<Partial<'_>> {
        // 2026-12-26T21:30:00.000Z becomes 20261226T213000Z.
        let time: String = taken_at.split('.').next().unwrap_or(taken_at).into();
        let name = format!("{}{}Z", self.prefix, time.replace(['-', ':'], ""));
        let partial = Partial {
            path: self.root.join(format!(".partial-{name}")),
            name,
            target: self,
            done: false,
        };
        create_directory(&partial.path)?;
        create_directory(&partial.path.join("rows"))?;
        create_directory(&partial.path.join("files"))?;
        Ok(partial)
    }
}

/// A backup without its final name. It is removed if it is not finished.
pub(super) struct Partial<'a> {
    path: PathBuf,
    name: String,
    target: &'a Target,
    done: bool,
}

impl Partial<'_> {
    pub(super) fn rows(&mut self, collection: &str) -> io::Result<RowFile> {
        let path = self.path.join("rows").join(format!("{collection}.bson"));
        Ok(RowFile {
            file: BufWriter::with_capacity(1 << 17, create_staging(&path)?),
            digest: Sha256::new(),
            rows: 0,
            bytes: 0,
        })
    }

    /// Save one attachment file and return its content. The outer error is a
    /// failure to write; the inner one says what is wrong with the original.
    pub(super) fn file(
        &mut self,
        objects: &AttachmentObjects,
        digest: &str,
        size: usize,
    ) -> io::Result<io::Result<Vec<u8>>> {
        let path = self.path.join("files").join(digest);
        // The copy of an earlier backup is as good, once its content is checked.
        if let Some(previous) = &self.target.previous {
            let old = previous.join("files").join(digest);
            if objects.present(digest, size).is_ok() {
                if let Ok(bytes) = read_file(&old, digest, size) {
                    if fs::hard_link(&old, &path).is_ok() {
                        return Ok(Ok(bytes));
                    }
                }
            }
        }
        let bytes = match objects.get(digest, size) {
            Ok(bytes) => bytes,
            Err(error) => return Ok(Err(error)),
        };
        let mut file = create_staging(&path)?;
        file.write_all(&bytes)?;
        file.sync_all()?;
        Ok(Ok(bytes))
    }

    /// Write the manifest, make everything durable and give the backup its name.
    pub(super) fn finish(mut self, manifest: &Manifest) -> io::Result<PathBuf> {
        let text = serde_json::to_vec_pretty(manifest)?;
        let sum = format!("{}  {MANIFEST}\n", hex::encode(Sha256::digest(&text)));
        for (name, content) in [(MANIFEST, &text[..]), (CHECKSUM, sum.as_bytes())] {
            let mut file = create_staging(&self.path.join(name))?;
            file.write_all(content)?;
            file.sync_all()?;
        }
        for directory in ["rows", "files", ""] {
            sync(&self.path.join(directory))?;
        }
        let path = self.target.root.join(&self.name);
        if fs::symlink_metadata(&path).is_ok() {
            return Err(io::ErrorKind::AlreadyExists.into());
        }
        fs::rename(&self.path, &path)?;
        self.done = true;
        sync(&self.target.root)?;
        Ok(path)
    }
}

impl Drop for Partial<'_> {
    fn drop(&mut self) {
        if !self.done {
            let _ = fs::remove_dir_all(&self.path);
        }
    }
}

pub(super) struct RowFile {
    file: BufWriter<File>,
    digest: Sha256,
    rows: u64,
    bytes: u64,
}

impl RowFile {
    pub(super) fn add(&mut self, row: &RawDocument) -> io::Result<()> {
        self.digest.update(row.as_bytes());
        self.rows += 1;
        self.bytes += row.as_bytes().len() as u64;
        self.file.write_all(row.as_bytes())
    }

    pub(super) fn finish(mut self, name: &str) -> io::Result<Rows> {
        self.file.flush()?;
        self.file.get_ref().sync_all()?;
        Ok(Rows {
            name: name.to_owned(),
            rows: self.rows,
            bytes: self.bytes,
            sha256: hex::encode(self.digest.finalize()),
        })
    }
}

fn read_file(path: &Path, digest: &str, size: usize) -> io::Result<Vec<u8>> {
    let meta = fs::symlink_metadata(path)?;
    if !meta.is_file() || meta.len() != size as u64 {
        return Err(io::ErrorKind::InvalidData.into());
    }
    let bytes = fs::read(path)?;
    if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != digest {
        return Err(io::ErrorKind::InvalidData.into());
    }
    Ok(bytes)
}

/// A complete backup, to be read.
pub(in crate::worker) struct Saved {
    root: PathBuf,
    pub(in crate::worker) manifest: Manifest,
}

impl Saved {
    pub(in crate::worker) fn open(root: &Path) -> Result<Self, Stop> {
        const ABSENT: Stop = Stop::NotABackup("it has no manifest");
        let read = |name| {
            let file = File::open(root.join(name)).map_err(|error| match error.kind() {
                io::ErrorKind::NotFound | io::ErrorKind::NotADirectory => ABSENT,
                kind => Stop::Read(kind),
            })?;
            let mut text = Vec::new();
            file.take(MAX_MANIFEST)
                .read_to_end(&mut text)
                .map_err(|error| Stop::Read(error.kind()))?;
            Ok::<_, Stop>(text)
        };
        let (text, sum) = (read(MANIFEST)?, read(CHECKSUM)?);
        let expected = format!("{}  {MANIFEST}\n", hex::encode(Sha256::digest(&text)));
        if sum != expected.as_bytes() {
            return Err(Stop::NotABackup("its manifest was changed or damaged"));
        }
        Ok(Self {
            root: root.to_owned(),
            manifest: Manifest::parse(&text)?,
        })
    }

    /// Hand over the rows of one collection. Returns whether the file is what
    /// the manifest says.
    pub(in crate::worker) fn rows(
        &self,
        entry: &Rows,
        mut row: impl FnMut(&RawDocument) -> Result<(), Stop>,
    ) -> Result<bool, Stop> {
        let path = self.root.join("rows").join(format!("{}.bson", entry.name));
        let file = match File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(false),
            Err(error) => return Err(Stop::Read(error.kind())),
        };
        let mut input = BufReader::with_capacity(1 << 20, file.take(entry.bytes + 1));
        let mut digest = Sha256::new();
        let (mut rows, mut bytes) = (0, 0);
        while let Some(next) = next_row(&mut input).map_err(|error| Stop::Read(error.kind()))? {
            let Ok(next) = next else { return Ok(false) };
            digest.update(next.as_bytes());
            rows += 1;
            bytes += next.as_bytes().len() as u64;
            row(&next)?;
        }
        let sha256 = hex::encode(digest.finalize());
        Ok((rows, bytes, &sha256) == (entry.rows, entry.bytes, &entry.sha256))
    }

    pub(in crate::worker) fn file(&self, digest: &str, size: usize) -> io::Result<Vec<u8>> {
        read_file(&self.root.join("files").join(digest), digest, size)
    }

    /// Files that the manifest does not name, and named ones that are missing
    /// or have another size. The content of the others is checked elsewhere.
    pub(in crate::worker) fn unlisted(&self) -> Result<u64, Stop> {
        let contents = &self.manifest.contents;
        let rows = contents.collections.iter();
        let rows = rows.map(|entry| (format!("rows/{}.bson", entry.name), entry.bytes));
        let files = contents.attachments.iter();
        let files = files.map(|StoredFile { sha256, bytes }| (format!("files/{sha256}"), *bytes));
        let mut expected: HashMap<_, _> = rows.chain(files).collect();
        let top: HashSet<_> = [MANIFEST, CHECKSUM, "rows", "files"].into();
        let mut unlisted = 0;
        let mut look = || {
            for entry in fs::read_dir(&self.root)? {
                let name = entry?.file_name();
                unlisted += u64::from(!name.to_str().is_some_and(|name| top.contains(name)));
            }
            for directory in ["rows", "files"] {
                for entry in fs::read_dir(self.root.join(directory))? {
                    let entry = entry?;
                    let name = format!("{directory}/{}", entry.file_name().to_string_lossy());
                    let size = expected.remove(&name);
                    unlisted += u64::from(size != Some(entry.metadata()?.len()));
                }
            }
            Ok::<_, io::Error>(())
        };
        look().map_err(|error| Stop::Read(error.kind()))?;
        Ok(unlisted + expected.len() as u64)
    }

    /// Whether other users of this machine can read the backup.
    pub(in crate::worker) fn exposed(&self) -> bool {
        fs::symlink_metadata(&self.root).is_ok_and(|meta| !private_directory(&meta))
            || fs::symlink_metadata(self.root.join(MANIFEST)).is_ok_and(|meta| !private_file(&meta))
    }
}

/// The next document, `Err` for one that is cut off or not BSON, or `None` at
/// the end.
fn next_row(input: &mut impl Read) -> io::Result<Option<Result<RawDocumentBuf, ()>>> {
    let mut length = [0; 4];
    match input.read(&mut length[..1])? {
        0 => return Ok(None),
        _ => match input.read_exact(&mut length[1..]) {
            Err(error) if error.kind() == io::ErrorKind::UnexpectedEof => return Ok(Some(Err(()))),
            read => read?,
        },
    }
    let size = usize::try_from(i32::from_le_bytes(length)).unwrap_or(0);
    if !(5..=MAX_ROW).contains(&size) {
        return Ok(Some(Err(())));
    }
    let mut bytes = length.to_vec();
    let read = input.take(size as u64 - 4).read_to_end(&mut bytes)?;
    if read != size - 4 {
        return Ok(Some(Err(())));
    }
    Ok(Some(RawDocumentBuf::from_bytes(bytes).map_err(|_| ())))
}
