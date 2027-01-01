//! `intercord-mongo --check-backup`: read a backup where it lies, without a
//! database and without settings.
//!
//! Nothing in it is trusted before its checksum. The manifest is proven first,
//! then the list of files and the content of each one with rows. Only if all of
//! them are as they were saved are the rows read and compared.
use super::{
    accept::{judge, words, Judged},
    Manifest, Rows, FORMAT,
};
use crate::{
    rows,
    worker::{
        attachment::digest_text,
        init::Refusal,
        schema::{collections, Collection},
        upgrade::{self, UPGRADES},
        valid_member,
        verify::{survey::Survey, Verdict},
        Member, Scope,
    },
    Layout,
};
use mongodb::bson::{RawBsonRef, RawDocument, RawDocumentBuf, Timestamp};
use serde::Deserialize;
use sha2::{Digest, Sha256};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    ffi::OsString,
    fs::{self, File},
    io::{self, BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
};

/// The largest BSON document that MongoDB stores, and some room.
const MAX_ROW: usize = 17 * 1024 * 1024;
/// MongoDB stores at most about 200 levels.
const MAX_DEPTH: usize = 255;
const MAX_MANIFEST: u64 = 1 << 30;
/// The checksum takes 80 bytes.
const MAX_CHECKSUM: u64 = 1 << 10;

const MISSING: &str = "files that are missing";
const CHANGED: &str = "files that are not as they were saved";
const EXTRA: &str = "files that the manifest does not name";
const LINK: &str = "links or directories in place of a file";
const UNREADABLE: &str = "files that cannot be opened or read";
/// Where the report puts what belongs to no collection.
const BACKUP: &str = "backup";

const INVALID: Refusal = Refusal::NotABackup("its manifest is not valid");

/// Collections that never lose a row, and a number in them that never falls.
/// Not `audit_log`, which expires, nor `message_search` and its row in `upgrades`,
/// which `--upgrade` makes again.
const LASTING: &[(&str, &str)] = &[
    ("attachments", ""),
    ("audit", ""),
    ("automod_rules", "revision"),
    ("channel_tombstones", ""),
    ("chat_counters", "next"),
    ("community_settings", "revision"),
    ("forum_messages", ""),
    ("forum_nonces", ""),
    ("forum_threads", "revision"),
    ("member_timeouts", ""),
    ("members", "generation"),
    ("message_changes", ""),
    ("messages", ""),
    ("nonces", ""),
    ("outbox", ""),
    ("ownership", "revision"),
    ("policies", "joins"),
    ("role_config", "revision"),
    ("thread_sources", ""),
];

/// A row that must also be in every later backup, by its key.
fn lasting(collection: &Collection, row: &RawDocument) -> Option<([u8; 32], i64)> {
    let (_, field) = LASTING.iter().find(|(name, _)| *name == collection.name)?;
    let mut key = Sha256::new_with_prefix(collection.name);
    key.update(row.get_document("_id").ok()?.as_bytes());
    Some((key.finalize().into(), row.get_i64(field).unwrap_or(0)))
}

pub(super) struct Saved {
    pub(super) root: PathBuf,
    pub(super) manifest: Manifest,
    /// The checksum of the manifest.
    sum: String,
}

fn unreadable(error: io::Error) -> Refusal {
    Refusal::Read(error.kind())
}

impl Saved {
    pub(super) fn open(root: PathBuf) -> Result<Self, Refusal> {
        // A wrong path, or no right to open it, says nothing about the backup.
        if !fs::symlink_metadata(&root).map_err(unreadable)?.is_dir() {
            return Err(Refusal::NotABackup("it is not a directory"));
        }
        let read = |name, most| {
            let path = root.join(name);
            // A link or a pipe is not a file here.
            match fs::symlink_metadata(&path) {
                Ok(meta) if meta.is_file() && meta.len() <= most => {
                    fs::read(path).map_err(unreadable)
                }
                Err(error) if error.kind() != io::ErrorKind::NotFound => Err(unreadable(error)),
                _ => Err(Refusal::NotABackup("it has no manifest")),
            }
        };
        let text = read("manifest.json", MAX_MANIFEST)?;
        let sum = read("manifest.sha256", MAX_CHECKSUM)?;
        let real = super::checksum(&text);
        if sum != real.as_bytes() {
            return Err(Refusal::NotABackup("its manifest was changed or damaged"));
        }

        // Another format can have other fields, so look at that first.
        #[derive(Deserialize)]
        struct Format {
            format: u32,
        }
        match serde_json::from_slice(&text) {
            Ok(Format { format: FORMAT }) => {}
            Ok(Format { format }) if format > FORMAT => return Err(Refusal::NewerBackup),
            _ => return Err(INVALID),
        }
        let manifest: Manifest = serde_json::from_slice(&text).map_err(|_| INVALID)?;
        // These are printed, or become paths.
        let time = |byte| matches!(byte, b'0'..=b'9' | b'-' | b':' | b'.' | b'T' | b'Z');
        let saved = Self {
            root,
            manifest,
            sum: real,
        };
        let (scope, manifest) = (saved.layout().scope, &saved.manifest);
        let names: BTreeSet<_> = manifest.collections.iter().map(|rows| &rows.name).collect();
        if !valid_member(Member { scope, id: "check" })
            || !manifest.taken_at.bytes().all(time)
            || !manifest.problems.keys().all(|problem| words(problem))
            || !manifest.attachments.keys().all(|name| digest_text(name))
            || names.len() != manifest.collections.len()
        {
            return Err(INVALID);
        }
        Ok(saved)
    }

    fn layout(&self) -> Layout<'_> {
        Layout {
            scope: Scope {
                origin: &self.manifest.origin,
                community_id: &self.manifest.community,
            },
        }
    }

    /// Compare a directory with what the manifest says about it.
    fn list(
        &self,
        survey: &mut Survey<'_>,
        directory: &str,
        mut expected: HashMap<String, (&'static str, usize)>,
    ) -> Result<(), Refusal> {
        for entry in fs::read_dir(self.root.join(directory)).map_err(unreadable)? {
            let entry = entry.map_err(unreadable)?;
            let known = expected.remove(&*entry.file_name().to_string_lossy());
            let Some((place, bytes)) = known else {
                survey.problem(BACKUP, EXTRA);
                continue;
            };
            // Of a link itself, not of what it names.
            let meta = entry.metadata().map_err(unreadable)?;
            if !meta.is_file() {
                survey.problem(place, LINK);
            } else if meta.len() != bytes as u64 {
                survey.problem(place, CHANGED);
            }
        }
        for (place, _) in expected.into_values() {
            survey.problem(place, MISSING);
        }
        Ok(())
    }

    /// Whether the files have the names and sizes that the manifest names, and
    /// what each file with rows holds. No content is read.
    #[allow(clippy::type_complexity)]
    pub(super) fn files(&self) -> Result<(Survey<'_>, Vec<(&'static Collection, &Rows)>), Refusal> {
        let mut survey = Survey::new(self.layout());
        let known = |name: &str| collections().into_iter().find(|known| known.name == name);
        let known = |name: &str| known(name).filter(|known| known.saved);
        let mut saved = Vec::new();
        for rows in &self.manifest.collections {
            saved.push((known(&rows.name).ok_or(Refusal::NewerBackup)?, rows));
        }
        for name in ["rows", "files"] {
            let meta = fs::symlink_metadata(self.root.join(name));
            if !meta.is_ok_and(|meta| meta.is_dir()) {
                return Err(Refusal::NotABackup("a directory in it is missing"));
            }
        }
        let top = fs::read_dir(&self.root).map_err(unreadable)?.count();
        for _ in 4..top {
            survey.problem(BACKUP, EXTRA);
        }
        let files = saved.iter().map(|(known, rows)| {
            let name = format!("{}.bson", known.name);
            (name, (known.name, rows.bytes))
        });
        self.list(&mut survey, "rows", files.collect())?;
        let files = self.manifest.attachments.iter();
        let files = files.map(|(name, bytes)| (name.clone(), ("attachments", *bytes)));
        self.list(&mut survey, "files", files.collect())?;
        Ok((survey, saved))
    }

    /// Prove the files, then read and compare the rows. `keep` gets each row, and
    /// all of them were as they were saved only if this returns without an error.
    /// If a file is not as it was saved, the survey holds nothing but that.
    pub(super) fn survey(
        &self,
        mut keep: impl FnMut(&'static Collection, &RawDocument) -> Result<(), Refusal>,
    ) -> Result<Survey<'_>, Refusal> {
        let (mut survey, mut saved) = self.files()?;
        let file = |name: &str| self.root.join(format!("rows/{name}.bson"));
        if survey.sound() {
            for (known, rows) in &saved {
                match digest(&file(known.name)) {
                    Ok(sha256) if sha256 == rows.sha256 => {}
                    Ok(_) => survey.problem(known.name, CHANGED),
                    Err(_) => survey.problem(known.name, UNREADABLE),
                }
            }
        }
        if !survey.sound() {
            return Ok(survey);
        }

        // First, because rows of a newer version would all look like damage.
        saved.sort_by_key(|(known, _)| known.name != UPGRADES);
        for (known, rows) in saved {
            let file = File::open(file(known.name)).map_err(unreadable)?;
            let mut file = BufReader::with_capacity(1 << 20, file);
            let (mut digest, mut keys) = (Sha256::new(), HashSet::new());
            let mut discord_ids = HashSet::new();
            for _ in 0..rows.rows {
                let row = next_row(&mut file).map_err(unreadable)?;
                digest.update(row.as_bytes());
                if !rows::owns(self.layout().scope, &row) {
                    return Err(Refusal::NotABackup("a row in it is not of its community"));
                }
                // MongoDB holds each key once, and a restore would stop there.
                let key = row.get_document("_id").map(RawDocument::as_bytes);
                let key = key.map(|key| <[u8; 32]>::from(Sha256::digest(key)));
                if !key.is_ok_and(|key| keys.insert(key)) {
                    return Err(Refusal::NotABackup("a row in it is there twice"));
                }
                // The same for this one, and MongoDB replaces an empty timestamp.
                let discord_id = row.get_str("discord_id");
                if known.name == "members"
                    && !discord_id.map_or(true, |id| discord_ids.insert(id.to_owned()))
                {
                    survey.problem(known.name, "members with the Discord ID of another one");
                }
                const EMPTY: Timestamp = Timestamp {
                    time: 0,
                    increment: 0,
                };
                if (row.iter().flatten()).any(|(_, value)| value == RawBsonRef::Timestamp(EMPTY)) {
                    survey.problem(known.name, "rows with an empty timestamp");
                }
                if known.name == UPGRADES {
                    let step = row.as_ref().try_into().ok();
                    let step = step.and_then(|row| upgrade::finished_step(&row).ok());
                    if step.is_some_and(|(_, oldest)| oldest > upgrade::WORKER) {
                        return Err(Refusal::NewerBackup);
                    }
                }
                survey.read(known, &row);
                keep(known, &row)?;
            }
            if !file.fill_buf().map_err(unreadable)?.is_empty() {
                return Err(INVALID);
            }
            // The file can have changed since it was proven.
            if hex::encode(digest.finalize()) != rows.sha256 {
                return Err(unreadable(invalid()));
            }
        }
        if survey.rows() == 0 {
            return Err(INVALID);
        }
        survey.compare();
        Ok(survey)
    }

    /// Compare the attachment files with their checksums and with the rows. `keep`
    /// gets each one that is right. Returns whether all are as they were saved.
    pub(super) fn read_files(
        &self,
        survey: &mut Survey<'_>,
        mut keep: impl FnMut(&str, &[u8]) -> Result<(), Refusal>,
    ) -> Result<bool, Refusal> {
        let mut unread: BTreeSet<_> = self.manifest.attachments.keys().collect();
        let mut intact = true;
        survey.read_files(|sha256, size| {
            // The community may have lacked it already.
            let Some((name, bytes)) = self.manifest.attachments.get_key_value(sha256) else {
                return Ok(Err(io::ErrorKind::NotFound.into()));
            };
            unread.remove(name);
            // A row's size has a limit, the manifest's has none. If the community
            // had problems then, its row can have been the wrong one.
            if *bytes != size {
                intact &= !self.manifest.sound;
                return Ok(Err(invalid()));
            }
            let content = fs::read(self.root.join("files").join(name)).and_then(|content| {
                let right = hex::encode(Sha256::digest(&content)) == *sha256;
                right.then_some(content).ok_or_else(invalid)
            });
            match &content {
                Ok(content) => keep(sha256, content)?,
                Err(_) => intact = false,
            }
            Ok(content)
        })?;
        for _ in unread {
            survey.problem("attachments", "files that no message or upload names");
        }
        Ok(intact)
    }
}

/// A backup that was read again and is right, and what must be in every later one.
pub(super) struct Proven<'a> {
    survey: Survey<'a>,
    rows: HashMap<[u8; 32], i64>,
}

impl Saved {
    pub(super) fn prove(&self) -> Result<Proven<'_>, Refusal> {
        let mut rows = HashMap::new();
        let mut survey = self.survey(|collection, row| {
            rows.extend(lasting(collection, row));
            Ok(())
        })?;
        let read = survey.rows() > 0 && self.read_files(&mut survey, |_, _| Ok(()))?;
        if !read || !survey.sound() {
            return Err(Refusal::NotAsSaved);
        }
        Ok(Proven { survey, rows })
    }
}

impl Proven<'_> {
    /// Whether an earlier backup can be read and has nothing that this one lacks.
    /// The same comparison as in `check`, for many backups in a row.
    pub(super) fn covers(&self, earlier: &Saved) -> bool {
        let then = earlier.survey(|collection, row| {
            let kept = lasting(collection, row)
                .is_none_or(|(key, then)| self.rows.get(&key).is_some_and(|now| *now >= then));
            // The rest need not be read.
            kept.then_some(()).ok_or(Refusal::Problems)
        });
        then.is_ok_and(|then| then.rows() > 0 && self.survey.more_older(&then).is_empty())
    }
}

fn digest(path: &Path) -> io::Result<String> {
    let (mut file, mut digest) = (File::open(path)?, Sha256::new());
    let mut buffer = vec![0; 1 << 20];
    loop {
        match file.read(&mut buffer)? {
            0 => return Ok(hex::encode(digest.finalize())),
            read => digest.update(&buffer[..read]),
        }
    }
}

fn invalid() -> io::Error {
    io::ErrorKind::InvalidData.into()
}

fn next_row(input: &mut impl Read) -> io::Result<RawDocumentBuf> {
    let mut length = [0; 4];
    input.read_exact(&mut length)?;
    let size = usize::try_from(i32::from_le_bytes(length)).unwrap_or(0);
    if !(5..=MAX_ROW).contains(&size) {
        return Err(invalid());
    }
    let mut row = vec![0; size];
    row[..4].copy_from_slice(&length);
    input.read_exact(&mut row[4..])?;
    let row = RawDocumentBuf::from_bytes(row).map_err(|_| invalid())?;
    // Parsing a row takes stack for each level.
    shallow(&row, MAX_DEPTH).then_some(row).ok_or_else(invalid)
}

/// Whether nothing in this document lies deeper than so many levels.
fn shallow(row: &RawDocument, levels: usize) -> bool {
    levels > 0
        && row.iter().flatten().all(|(_, value)| match value {
            RawBsonRef::Document(inner) => shallow(inner, levels - 1),
            RawBsonRef::Array(inner) => RawDocument::from_bytes(inner.as_bytes())
                .is_ok_and(|inner| shallow(inner, levels - 1)),
            RawBsonRef::JavaScriptCodeWithScope(code) => shallow(code.scope, levels - 1),
            _ => true,
        })
}

pub(super) fn check(
    backup: &Saved,
    earlier: Option<OsString>,
    out: &mut impl Write,
) -> Result<(Verdict, Judged), Refusal> {
    let unusable = |refusal| Refusal::Earlier(Box::new(refusal));
    let earlier = earlier.map(|path| Saved::open(path.into()));
    let earlier = earlier.transpose().map_err(unusable)?;
    let manifest = &backup.manifest;
    let mut before = HashMap::new();
    let mut looked_older = None;
    if let Some(earlier) = &earlier {
        let then = &earlier.manifest;
        if (&then.origin, &then.community) != (&manifest.origin, &manifest.community)
            || then.taken_at >= manifest.taken_at
        {
            return Err(Refusal::Usage(
                "The second backup must be an earlier one of the same community.",
            ));
        }
        let survey = earlier.survey(|collection, row| {
            let row = lasting(collection, row);
            before.extend(row.map(|(key, number)| (key, (collection.name, number))));
            Ok(())
        });
        let survey = survey.map_err(unusable)?;
        if survey.rows() == 0 {
            let damaged = Refusal::NotABackup("files in it are missing, changed or extra");
            return Err(unusable(damaged));
        }
        looked_older = Some(survey);
    }
    let mut older = Vec::new();
    let mut survey = backup.survey(|collection, row| {
        if let Some((key, number)) = lasting(collection, row) {
            let known = before.remove(&key);
            older.extend(known.filter(|(_, then)| number < *then));
        }
        Ok(())
    })?;
    let mut intact = survey.rows() > 0;
    let (mut fits, mut lost) = (true, false);
    // A restore does not look at the earlier backup.
    let mut judged = Judged::Refused(Vec::new());
    if intact {
        intact = backup.read_files(&mut survey, |_, _| Ok(()))?;
        fits = survey.sound();
        judged = match (manifest.sound, fits) {
            _ if !intact => judged,
            (true, true) => Judged::Sound,
            // The backup does not name these problems.
            (true, false) => judged,
            (false, _) => judge(
                &backup.sum,
                &manifest.problems,
                survey.problems(),
                survey.holes(),
            ),
        };
        lost = !before.is_empty() || !older.is_empty();
        for (place, _) in before.into_values() {
            survey.problem(place, "rows that only the earlier backup has");
        }
        for (place, _) in older {
            survey.problem(place, "rows that are older than in the earlier backup");
        }
        if let Some(earlier) = &looked_older {
            lost |= survey.compare_older(earlier);
        }
        if !manifest.sound {
            survey.problem(BACKUP, "made with problems, which --backup named");
        }
    }

    let mut print = || {
        writeln!(
            out,
            "A backup of community {} at {}, taken {}.",
            manifest.community, manifest.origin, manifest.taken_at
        )?;
        survey.report(out)?;
        let own = if !intact {
            "This backup is damaged or cannot be read. Use another copy or an earlier one."
        } else if !manifest.sound {
            "Every file is as it was saved, but the community had problems then, or not all of \
             its attachment files could be read. Keep the earlier backups."
        } else if !fits {
            "Every file is as it was saved, and the community had no problems then. So a newer \
             version of Intercord probably made this backup. Check it with that version."
        } else {
            ""
        };
        let since = if lost {
            "This backup lacks data that the earlier one has and that never goes away in normal \
             use. So the community itself lost it in between. Keep the earlier backup, delete no \
             older one, and find the cause before you make more changes."
        } else {
            ""
        };
        for line in [own, since].into_iter().filter(|line| !line.is_empty()) {
            writeln!(out, "{line}")?;
        }
        match &judged {
            Judged::Accept(..) => writeln!(
                out,
                "If no better backup is left, --restore can take it with --accept-problems."
            )?,
            Judged::Refused(problems) if !problems.is_empty() => {
                writeln!(out, "--restore cannot take it, because of:")?;
                for problem in problems {
                    writeln!(out, "    {problem}")?;
                }
            }
            _ => {}
        }
        Ok(())
    };
    print().map_err(|_: io::Error| Refusal::NoOutput)?;
    let verdict = match survey.sound() {
        true => Verdict::Sound,
        false => Verdict::Damaged,
    };
    Ok((verdict, judged))
}

/// Entry point for the operator. Needs no configuration and no database.
pub fn run_check_backup(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write,
    mut errors: impl Write,
) -> Verdict {
    let mut args = args.into_iter();
    let mut two = false;
    let done = match (args.next(), args.next(), args.next()) {
        (Some(backup), earlier, None) => {
            two = earlier.is_some();
            Saved::open(backup.into())
                .and_then(|backup| check(&backup, earlier, &mut output))
                .map(|(verdict, _)| verdict)
        }
        _ => Err(Refusal::Usage("--check-backup needs one or two backups.")),
    };
    done.unwrap_or_else(|refusal| {
        let what = match refusal {
            Refusal::Usage(_) | Refusal::NoOutput => "The backup was not checked.",
            Refusal::Earlier(_) => {
                "The newer one was not checked either. That works without an earlier one."
            }
            _ if two => "This is about the newer backup, the first of the two. It was not checked.",
            _ => "The backup was not checked.",
        };
        let _ = writeln!(errors, "{refusal}\n{what}");
        Verdict::Unchecked
    })
}
