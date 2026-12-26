use super::{attachment, Scope};
use mongodb::bson::oid::ObjectId;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions, TryLockError},
    io::{self, Read, Write},
    path::{Path, PathBuf},
    thread,
    time::Duration,
};

pub(super) struct AttachmentObjects {
    root: PathBuf,
    directory: File,
    scope: String,
}

/// The directory, held with other users of its files or alone. Dropping it, or
/// the end of the process, lets go.
pub(super) struct Held {
    _directory: File,
    alone: bool,
}

/// How long a writer waits for a clean-up to let go of the directory.
const HOLD_ATTEMPTS: u32 = 40;
const HOLD_PAUSE: Duration = Duration::from_millis(50);

impl AttachmentObjects {
    /// No file goes away while this is held. An upload holds it from before it
    /// looks for the file until its transaction has ended. A backup must hold it
    /// from before it reads the rows until it has copied the last file.
    pub(super) fn hold(&self) -> io::Result<Held> {
        // A second handle, because locks belong to the open file.
        let directory = File::open(&self.root)?;
        for _ in 0..HOLD_ATTEMPTS {
            match directory.try_lock_shared() {
                Ok(()) => {
                    return Ok(Held {
                        _directory: directory,
                        alone: false,
                    })
                }
                Err(TryLockError::WouldBlock) => thread::sleep(HOLD_PAUSE),
                Err(TryLockError::Error(error)) => return Err(error),
            }
        }
        Err(io::ErrorKind::WouldBlock.into())
    }

    /// Without anyone else, or nothing if someone holds it now.
    pub(super) fn hold_alone(&self) -> io::Result<Option<Held>> {
        let directory = File::open(&self.root)?;
        match directory.try_lock() {
            Ok(()) => Ok(Some(Held {
                _directory: directory,
                alone: true,
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error),
        }
    }

    /// Delete one file. That it is gone already is fine.
    pub(super) fn remove(&self, held: &Held, digest: &str) -> io::Result<()> {
        if !held.alone {
            return Err(invalid_object());
        }
        match fs::remove_file(self.path(digest)?) {
            Ok(()) => self.directory.sync_all(),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error),
        }
    }

    pub(super) fn open(root: PathBuf, scope: Scope<'_>) -> io::Result<Self> {
        if !root.is_absolute() || !private_directory(&fs::symlink_metadata(&root)?) {
            return Err(invalid_object());
        }
        let directory = File::open(&root)?;
        let mut scoped = Sha256::new();
        scoped.update(scope.origin.as_bytes());
        scoped.update([0]);
        scoped.update(scope.community_id.as_bytes());
        Ok(Self {
            root,
            directory,
            scope: hex::encode(scoped.finalize()),
        })
    }

    fn path(&self, digest: &str) -> io::Result<PathBuf> {
        if !attachment::digest_text(digest) {
            return Err(invalid_object());
        }
        Ok(self.root.join(format!("{}-{digest}.blob", self.scope)))
    }

    /// Whether the directory holds any file of this community.
    pub(super) fn any(&self) -> io::Result<bool> {
        for file in fs::read_dir(&self.root)? {
            if file?.file_name().to_string_lossy().starts_with(&self.scope) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    pub(super) fn get(&self, digest: &str, size: usize) -> io::Result<Vec<u8>> {
        if !(1..=attachment::MAX_BYTES).contains(&size) {
            return Err(invalid_object());
        }
        let path = self.path(digest)?;
        let meta = fs::symlink_metadata(&path)?;
        if !private_file(&meta) || meta.len() != size as u64 {
            return Err(invalid_object());
        }
        let mut bytes = Vec::with_capacity(size);
        File::open(path)?
            .take(size as u64 + 1)
            .read_to_end(&mut bytes)?;
        if bytes.len() != size || hex::encode(Sha256::digest(&bytes)) != digest {
            return Err(invalid_object());
        }
        Ok(bytes)
    }

    /// The caller holds the directory until its row is committed. Otherwise a
    /// clean-up could remove the file that this found in place.
    pub(super) fn put(&self, _: &Held, digest: &str, bytes: &[u8]) -> io::Result<()> {
        let path = self.path(digest)?;
        match self.get(digest, bytes.len()) {
            Ok(existing) if existing == bytes => return self.directory.sync_all(),
            Ok(_) => return Err(invalid_object()),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }

        // Each staged object is private and on the same filesystem as its
        // immutable destination. A competing writer can only win with the same bytes.
        let staging = self.root.join(format!(".upload-{}", ObjectId::new()));
        let mut file = create_staging(&staging)?;
        let result = (|| {
            file.write_all(bytes)?;
            file.sync_all()?;
            match fs::hard_link(&staging, path) {
                Ok(()) => Ok(()),
                Err(error) if error.kind() == io::ErrorKind::AlreadyExists => {
                    if self.get(digest, bytes.len())? == bytes {
                        Ok(())
                    } else {
                        Err(invalid_object())
                    }
                }
                Err(error) => Err(error),
            }
        })();
        drop(file);
        let cleanup = fs::remove_file(staging);
        result?;
        cleanup?;
        // Make the final link durable before MongoDB can commit its reference.
        self.directory.sync_all()
    }
}

fn invalid_object() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid attachment object")
}

#[cfg(unix)]
fn private_directory(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.is_dir() && meta.mode() & 0o777 == 0o700
}

#[cfg(not(unix))]
fn private_directory(_: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
fn private_file(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.is_file() && meta.mode() & 0o077 == 0
}

#[cfg(not(unix))]
fn private_file(_: &fs::Metadata) -> bool {
    false
}

fn create_staging(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}
