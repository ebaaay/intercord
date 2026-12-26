use super::{attachment, Scope};
use mongodb::bson::oid::ObjectId;
use sha2::{Digest, Sha256};
use std::{
    fs::{self, File, OpenOptions},
    io::{self, Read, Write},
    path::{Path, PathBuf},
};

pub(super) struct AttachmentObjects {
    root: PathBuf,
    directory: File,
    scope: String,
}

impl AttachmentObjects {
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

    /// Remove every file of this community.
    pub(super) fn clear(&self) -> io::Result<()> {
        for file in fs::read_dir(&self.root)? {
            let file = file?;
            if file.file_name().to_string_lossy().starts_with(&self.scope) {
                fs::remove_file(file.path())?;
            }
        }
        self.directory.sync_all()
    }

    /// How many files of this community are not among `known` digests. An
    /// upload that failed after its file was written leaves one.
    pub(super) fn strays(&self, known: impl Fn(&str) -> bool) -> io::Result<u64> {
        let mut strays = 0;
        for file in fs::read_dir(&self.root)? {
            let name = file?.file_name();
            let digest = name
                .to_str()
                .and_then(|name| name.strip_prefix(&self.scope)?.strip_prefix('-'))
                .map(|rest| rest.strip_suffix(".blob").unwrap_or(rest));
            strays += u64::from(digest.is_some_and(|digest| !known(digest)));
        }
        Ok(strays)
    }

    /// Whether the file is there, private and of this size. The content is not
    /// read.
    pub(super) fn present(&self, digest: &str, size: usize) -> io::Result<()> {
        let meta = fs::symlink_metadata(self.path(digest)?)?;
        if private_file(&meta) && meta.len() == size as u64 {
            Ok(())
        } else {
            Err(invalid_object())
        }
    }

    pub(super) fn root(&self) -> &Path {
        &self.root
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

    pub(super) fn put(&self, digest: &str, bytes: &[u8]) -> io::Result<()> {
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
pub(super) fn private_directory(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.is_dir() && meta.mode() & 0o777 == 0o700
}

#[cfg(not(unix))]
pub(super) fn private_directory(_: &fs::Metadata) -> bool {
    false
}

#[cfg(unix)]
pub(super) fn private_file(meta: &fs::Metadata) -> bool {
    use std::os::unix::fs::MetadataExt;
    meta.is_file() && meta.mode() & 0o077 == 0
}

#[cfg(not(unix))]
pub(super) fn private_file(_: &fs::Metadata) -> bool {
    false
}

pub(super) fn create_staging(path: &Path) -> io::Result<File> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)
}
