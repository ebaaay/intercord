//! What `--backup` leaves on the disk: enough room for the community to go on
//! writing, and with `--keep` no more than so many backups.
//!
//! Deleting is the only thing here that cannot be repeated. So everything that
//! is not surely an unchanged backup of this community stays, and so does each
//! backup with data that the new one lacks.
use super::{
    backup_name, is_time,
    saved::{Proven, Saved},
    sync,
};
use crate::worker::{
    attachment::digest_text,
    attachment_objects::own,
    init::{Refusal, RESERVE, RESERVE_FILES},
};
use intercord_storage::admission::Scope;
use std::{
    fs, io,
    path::{Path, PathBuf},
};

/// Whether so many bytes and files fit, with the reserve left over. The database
/// often lies on the same disk, and stops when it cannot write.
#[cfg(unix)]
pub(super) fn room(directory: &Path, needed: u64, files: u64) -> Result<(), Refusal> {
    let disk = rustix::fs::statvfs(directory).map_err(io::Error::from)?;
    let free = disk.f_bavail.saturating_mul(disk.f_frsize);
    if free < needed.saturating_add(RESERVE) {
        return Err(Refusal::NoRoom { needed, free });
    }
    // Some file systems have no limit, and say 0.
    if disk.f_files > 0 && disk.f_favail < files.saturating_add(RESERVE_FILES) {
        let free = disk.f_favail;
        return Err(Refusal::NoFiles {
            needed: files,
            free,
        });
    }
    Ok(())
}

#[cfg(not(unix))]
pub(super) fn room(_: &Path, _: u64, _: u64) -> Result<(), Refusal> {
    Ok(())
}

/// The mount that something lies in, not of what a link names. None if it cannot
/// be deleted, because of `chattr +i` or `+a`.
#[cfg(target_os = "linux")]
fn mount(path: &Path) -> Option<(u32, u32, u64)> {
    use rustix::fs::{statx, AtFlags, StatxAttributes, StatxFlags, CWD};
    let wanted = StatxFlags::BASIC_STATS | StatxFlags::MNT_ID;
    let found = statx(CWD, path, AtFlags::SYMLINK_NOFOLLOW, wanted).ok()?;
    let fixed = StatxAttributes::IMMUTABLE | StatxAttributes::APPEND;
    if found.stx_attributes.intersects(fixed) {
        return None;
    }
    // Linux before 5.8 does not know the last one.
    let id = found.stx_mask & StatxFlags::MNT_ID.bits();
    let id = if id == 0 { 0 } else { found.stx_mnt_id };
    Some((found.stx_dev_major, found.stx_dev_minor, id))
}

#[cfg(not(target_os = "linux"))]
fn mount(_: &Path) -> Option<(u32, u32, u64)> {
    None
}

/// Whether files can be removed from this directory.
#[cfg(unix)]
fn writable(directory: &Path) -> bool {
    use rustix::fs::{access, Access};
    access(
        directory,
        Access::READ_OK | Access::WRITE_OK | Access::EXEC_OK,
    )
    .is_ok()
}

#[cfg(not(unix))]
fn writable(_: &Path) -> bool {
    false
}

fn inside(directory: &Path) -> io::Result<Vec<PathBuf>> {
    let entries = fs::read_dir(directory)?;
    entries.map(|entry| Ok(entry?.path())).collect()
}

/// Whether nothing holds this backup or a part of it: no write protection, and
/// no other mount in its place or inside.
fn removable(backup: &Path) -> bool {
    let parent = backup.parent().and_then(mount);
    let same = |path: &PathBuf| parent.is_some() && mount(path) == parent;
    let directories = [backup.to_owned(), backup.join("rows"), backup.join("files")];
    directories.iter().all(|directory| {
        same(directory)
            && writable(directory)
            && inside(directory).is_ok_and(|entries| entries.iter().all(same))
    })
}

/// Remove a backup without its name, whole or not. Only files that have a name
/// from `--backup` go, so whatever else is in it stays, and also the directory
/// then. Nothing behind a link or in another mount is touched.
pub(super) fn erase(partial: &Path) -> io::Result<()> {
    let parent = partial.parent().and_then(mount);
    let here = |path: &Path| {
        let meta = fs::symlink_metadata(path);
        meta.ok()
            .filter(|_| parent.is_some() && mount(path) == parent)
    };
    if !here(partial).is_some_and(|meta| meta.is_dir()) {
        // A link, a mount or a file is not ours.
        return match fs::symlink_metadata(partial) {
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
            _ => Err(io::ErrorKind::ResourceBusy.into()),
        };
    }
    let empty = |directory: PathBuf, ours: fn(&str) -> bool| -> io::Result<()> {
        if !here(&directory).is_some_and(|meta| meta.is_dir()) {
            return Ok(());
        }
        for path in inside(&directory)? {
            let name = path.file_name().and_then(|name| name.to_str());
            if name.is_some_and(ours) && here(&path).is_some_and(|meta| meta.is_file()) {
                fs::remove_file(path)?;
            }
        }
        fs::remove_dir(directory)
    };
    // One that cannot go does not keep the messages in the others.
    let rows = empty(partial.join("rows"), |name| name.ends_with(".bson"));
    let files = empty(partial.join("files"), digest_text);
    let rest = empty(partial.to_owned(), |name| {
        matches!(name, "manifest.json" | "manifest.sha256")
    });
    rows.and(files).and(rest)
}

/// What happened to the older backups.
#[derive(Default)]
pub(super) struct Cleared {
    pub(super) removed: usize,
    /// Entries with the name of a backup that are none, are from later, or that
    /// somebody has protected.
    pub(super) alone: usize,
    /// These have data that the new backup lacks, or cannot be read.
    pub(super) needed: Vec<PathBuf>,
    pub(super) failed: Option<io::ErrorKind>,
}

/// The earlier backups in a directory, and how many entries with such a name are
/// something else: links, files, copies under another time, backups that somebody
/// changed or that a newer version made, and all that claim to be from later.
pub(super) struct Earlier {
    /// The newest first.
    backups: Vec<Saved>,
    strange: usize,
}

impl Earlier {
    pub(super) fn find(root: &Path, scope: Scope<'_>, latest: &Path) -> io::Result<Self> {
        let prefix = backup_name(scope.community_id, "");
        let (mut found, mut strange) = (Vec::new(), 0);
        for path in inside(root)? {
            let name = path.file_name().and_then(|name| name.to_str());
            let Some(name) = name.map(ToOwned::to_owned) else {
                continue;
            };
            if !name.strip_prefix(&prefix).is_some_and(is_time) || path == latest {
                continue;
            }
            let past = path.as_path() < latest;
            match whole(path, &name, scope) {
                Some(saved) if past => found.push((name, saved)),
                _ => strange += 1,
            }
        }
        found.sort_by(|(a, _), (b, _)| b.cmp(a));
        let backups = found.into_iter().map(|(_, saved)| saved).collect();
        Ok(Self { backups, strange })
    }

    /// The size of the rows in the newest one.
    pub(super) fn rows(&self) -> u64 {
        let rows = self
            .backups
            .first()
            .map(|saved| &saved.manifest.collections);
        rows.into_iter()
            .flatten()
            .map(|rows| rows.bytes as u64)
            .sum()
    }

    /// Remove what is older than the newest `keep` without problems, if the new
    /// backup has all of it. That one has no problems and is the first of these.
    /// One with problems does not count, so it never takes the place of a better
    /// one. Each is looked at alone, so one that stays does not keep the others.
    pub(super) fn remove(self, new: &Proven<'_>, scope: Scope<'_>, keep: usize) -> Cleared {
        let mut cleared = Cleared {
            alone: self.strange,
            ..Cleared::default()
        };
        let mut sound = 1;
        let mut old = Vec::new();
        for saved in self.backups {
            if sound >= keep {
                old.push(saved);
            } else {
                sound += usize::from(saved.manifest.sound);
            }
        }
        // The oldest first.
        for saved in old.into_iter().rev() {
            if !removable(&saved.root) {
                cleared.alone += 1;
            } else if !new.covers(&saved) {
                // Somebody may have added something to it only now.
                let name = saved.root.file_name().unwrap_or_default();
                match whole(saved.root.clone(), &name.to_string_lossy(), scope) {
                    Some(_) => cleared.needed.push(saved.root),
                    None => cleared.alone += 1,
                }
            } else {
                match remove(&saved.root, scope) {
                    Ok(true) => cleared.removed += 1,
                    Ok(false) => cleared.alone += 1,
                    Err(error) => cleared.failed = Some(error.kind()),
                }
            }
        }
        cleared
    }
}

/// Whether this backup is gone. It loses its name before any file of it, so that
/// no half of one looks like a backup. Somebody may have changed it since it was
/// looked at, so that happens again when nobody can find it by its name.
fn remove(backup: &Path, scope: Scope<'_>) -> io::Result<bool> {
    let (Some(root), Some(name)) = (backup.parent(), backup.file_name()) else {
        return Ok(false);
    };
    let name = name.to_string_lossy();
    let partial = root.join(format!(".partial-{name}"));
    fs::rename(backup, &partial)?;
    if whole(partial.clone(), &name, scope).is_none() || !removable(&partial) {
        fs::rename(&partial, backup)?;
        return Ok(false);
    }
    sync(root)?;
    erase(&partial)?;
    Ok(true)
}

/// This backup, if it is one of this community from the time in its name, has
/// exactly the files that `--backup` wrote and belongs to this user.
fn whole(path: PathBuf, name: &str, scope: Scope<'_>) -> Option<Saved> {
    if !own(&fs::symlink_metadata(&path).ok()?) {
        return None;
    }
    let saved = Saved::open(path).ok()?;
    let manifest = &saved.manifest;
    let same = manifest.origin == scope.origin
        && manifest.community == scope.community_id
        && backup_name(&manifest.community, &manifest.taken_at) == name;
    (same && saved.files().is_ok_and(|(survey, _)| survey.sound())).then_some(saved)
}
