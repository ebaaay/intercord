//! `manifest.json`: what a backup holds, and the checksum of every file in it.
use super::Stop;
use crate::worker::{attachment::digest_text, valid_member, verify::survey::Older, Member, Scope};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::HashSet;

/// The arrangement of a backup's files. A change that an older program would
/// misread needs a new number.
pub(super) const FORMAT: u32 = 1;

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::worker) struct Manifest {
    pub format: u32,
    /// The version of this program.
    pub program: String,
    pub mongodb: String,
    pub origin: String,
    pub community: String,
    /// When the backup began, by the clock of the machine.
    pub taken_at: String,
    /// Whether the community had no problems then.
    pub sound: bool,
    pub older: Older,
    /// The upgrade steps that its data has been through.
    pub upgrades: Vec<String>,
    #[serde(flatten)]
    pub contents: Contents,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::worker) struct Contents {
    pub collections: Vec<Rows>,
    pub attachments: Vec<StoredFile>,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::worker) struct Rows {
    pub name: String,
    pub rows: u64,
    pub bytes: u64,
    pub sha256: String,
}

#[derive(Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::worker) struct StoredFile {
    pub sha256: String,
    pub bytes: u64,
}

impl Contents {
    pub(in crate::worker) fn bytes(&self) -> u64 {
        let rows = self.collections.iter().map(|entry| entry.bytes);
        let files = self.attachments.iter().map(|entry| entry.bytes);
        rows.chain(files).fold(0, u64::saturating_add)
    }
}

impl Manifest {
    pub(super) fn parse(text: &[u8]) -> Result<Self, Stop> {
        const INVALID: Stop = Stop::NotABackup("its manifest is not valid");
        let value: Value = serde_json::from_slice(text).map_err(|_| INVALID)?;
        // Look at the format first, because another one can have other fields.
        match value.get("format").and_then(Value::as_u64) {
            Some(format) if format == u64::from(FORMAT) => {}
            Some(format) if format > u64::from(FORMAT) => return Err(Stop::Newer),
            _ => return Err(INVALID),
        }
        let manifest: Self = serde_json::from_value(value).map_err(|_| INVALID)?;
        let scope = Scope {
            origin: &manifest.origin,
            community_id: &manifest.community,
        };
        let Contents {
            collections,
            attachments,
        } = &manifest.contents;
        // Names become paths, so accept nothing but words and digests.
        let word = |name: &str| {
            !name.is_empty() && name.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
        };
        let names: HashSet<_> = collections.iter().map(|entry| &entry.name).collect();
        let digests: HashSet<_> = attachments.iter().map(|entry| &entry.sha256).collect();
        if !valid_member(Member { scope, id: "check" })
            || collections
                .iter()
                .any(|entry| !word(&entry.name) || !digest_text(&entry.sha256))
            || attachments.iter().any(|entry| !digest_text(&entry.sha256))
            || names.len() != collections.len()
            || digests.len() != attachments.len()
        {
            return Err(INVALID);
        }
        Ok(manifest)
    }
}
