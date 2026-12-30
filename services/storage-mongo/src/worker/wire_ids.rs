//! Discord-shaped identifiers shared by the member history and directory.
use super::{corrupt, profiles::Profile, DateTime, MongoResult, Scope};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(super) const DISCORD_EPOCH: i64 = 1_420_070_400_000;
pub(super) const SHIFT: u32 = 22;
const SEQ_STEP: i64 = 1 << SHIFT;

fn prefix(scope: Scope<'_>, kind: &str, local: &str) -> u64 {
    let key = json!([
        "intercord-id-v1",
        scope.origin,
        scope.community_id,
        kind,
        local
    ]);
    let digest = Sha256::digest(key.to_string().as_bytes());
    u64::from_be_bytes(digest[..8].try_into().expect("SHA-256 has 32 bytes"))
}

pub(super) fn scoped_id(scope: Scope<'_>, kind: &str, local: &str) -> String {
    let (kind, local) = if kind == "role" && local == "everyone" {
        ("community", scope.community_id)
    } else {
        (kind, local)
    };
    ((prefix(scope, kind, local) >> 4) + 1).to_string()
}

/// The names and picture are what the member's own sign-in told the community.
/// Without a user name the member key stands for it.
pub(super) fn person(
    scope: Scope<'_>,
    member: &str,
    discord_id: Option<String>,
    profile: Option<&Profile>,
) -> Value {
    let id = discord_id.unwrap_or_else(|| ((prefix(scope, "user", member) >> 11) + 1).to_string());
    let mut person = json!({"id":id, "username":member, "global_name":null, "avatar":null,
        "discriminator":"0", "intercord_id":member});
    if let Some(profile) = profile {
        profile.show(&mut person);
    }
    person
}

pub(super) struct MessageIds(i64);

impl MessageIds {
    pub(super) fn new(scope: Scope<'_>, channel: &str) -> Self {
        Self((prefix(scope, "message", channel) >> (64 - SHIFT)) as i64)
    }

    pub(super) fn id(&self, created: DateTime, seq: i64) -> MongoResult<u64> {
        let time = created
            .timestamp_millis()
            .checked_sub(DISCORD_EPOCH)
            .and_then(|ms| u64::try_from(ms).ok())
            .filter(|ms| *ms <= u64::MAX >> SHIFT)
            .ok_or_else(corrupt)?;
        let low = ((seq & (SEQ_STEP - 1)) + self.0) % SEQ_STEP;
        let id = (time << SHIFT) | low as u64;
        (id > 0).then_some(id).ok_or_else(corrupt)
    }

    pub(super) fn candidates(&self, id: u64, latest: i64) -> impl Iterator<Item = i64> {
        let low = ((id & (SEQ_STEP as u64 - 1)) as i64 - self.0).rem_euclid(SEQ_STEP);
        let first = if low == 0 { SEQ_STEP } else { low };
        (first..=latest).step_by(SEQ_STEP as usize)
    }
}

#[cfg(test)]
#[test]
fn message_ids_invert_on_both_sides_of_wraparound() {
    let ids = MessageIds(100);
    let at = DateTime::from_millis(DISCORD_EPOCH + 1);
    for seq in [
        1,
        SEQ_STEP - 101,
        SEQ_STEP - 100,
        SEQ_STEP - 99,
        SEQ_STEP,
        SEQ_STEP + 1,
    ] {
        let id = ids.id(at, seq).unwrap();
        assert_eq!(id & (SEQ_STEP as u64 - 1), ((seq + 100) % SEQ_STEP) as u64);
        assert_eq!(ids.candidates(id, seq).last(), Some(seq));
        assert!(!ids.candidates(id, seq).any(|n| n == 0));
    }
}
