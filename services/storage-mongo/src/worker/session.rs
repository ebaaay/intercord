//! Sessions: sign-in with a proof, the grants it creates and the check that
//! every command makes against durable state. Grants live only in memory.
use super::{
    access::AnyMember,
    denied,
    dispatch::{
        member, proof, sign_out, Context, Feature, MemberCommand, ProofCommand, SignOutCommand,
    },
    now, pairwise, rows,
    schema::{collection, indexed, Index, Kind, PROOFS},
    verify::survey::read,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION, MAX_MEMBERS,
};
use crate::{valid_discord_id, Admission, State, Store};
use intercord_storage::admission::{InviteDigest, Member, Method, Request};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{ErrorKind, Result as MongoResult, WriteFailure},
};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

const MAX_SESSIONS: usize = 4096;
const SESSION_MS: i64 = 900_000;
const MAX_PROOF_MS: i64 = 120_000;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Resume {
    pub member: String,
    #[serde(default, deserialize_with = "optional_canonical_discord_id")]
    pub discord_id: Option<String>,
    pub proof: Digest,
    pub expires: i64,
    pub session: Digest,
}

request!(
    Resume,
    "resume",
    optional: ["discord_id"],
    example: { "member": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "discord_id": "1", "proof": "a".repeat(64), "expires": 5, "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Join {
    pub member: String,
    #[serde(default, deserialize_with = "optional_canonical_discord_id")]
    pub discord_id: Option<String>,
    pub proof: Digest,
    pub expires: i64,
    pub session: Digest,
    pub revision: i64,
    #[serde(default = "direct", deserialize_with = "invite")]
    pub invite: Method,
}

request!(
    Join,
    "join",
    optional: ["discord_id", "invite"],
    example: { "member": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "discord_id": "1", "proof": "a".repeat(64), "expires": 5, "session": "b".repeat(64),
        "revision": 0, "invite": "c".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Auth {
    pub session: Digest,
}

request!(
    Auth,
    "auth",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Revoke {
    pub session: Digest,
}

request!(
    Revoke,
    "revoke",
    optional: [],
    example: { "session": "b".repeat(64) }
);

// Absence requests direct admission. In particular, null is not direct.
fn direct() -> Method {
    Method::Direct
}

fn invite<'de, D: Deserializer<'de>>(input: D) -> Result<Method, D::Error> {
    Ok(Method::Invite(InviteDigest(Digest::deserialize(input)?.0)))
}

// Missing means a legacy v1 command and retains legacy admission semantics.
// A present value (including explicit null) must be a canonical Discord ID.
fn optional_canonical_discord_id<'de, D: Deserializer<'de>>(
    input: D,
) -> Result<Option<String>, D::Error> {
    let raw = String::deserialize(input)?;
    if valid_discord_id(&raw) {
        Ok(Some(raw))
    } else {
        Err(D::Error::custom("invalid canonical discord id"))
    }
}

#[derive(Clone)]
pub(super) struct Deadline {
    pub(super) expires: i64,
    until: Instant,
}

impl Deadline {
    pub(super) fn new(expires: i64, max_ms: i64) -> Result<Self, Failure> {
        let start = Instant::now();
        let ms = expires.checked_sub(now()).ok_or(Failure::Denied)?;
        if !(1..=max_ms).contains(&ms) {
            return Err(Failure::Denied);
        }
        Ok(Self {
            expires,
            until: start + Duration::from_millis(ms as u64),
        })
    }

    pub(super) fn live(&self) -> bool {
        Instant::now() < self.until && now() < self.expires
    }
}

#[derive(Clone)]
pub(super) struct Grant {
    pub(super) member: String,
    pub(super) discord_id: Option<String>,
    pub(super) revision: i64,
    pub(super) deadline: Deadline,
}

impl Grant {
    fn response(&self) -> Value {
        json!({"ok":true, "member":self.member, "active":true,
            "revision":self.revision, "expires":self.deadline.expires})
    }
}

impl Store<'_> {
    // Deliberately independent of the admission transaction. A valid proof
    // is spent even on denial or a lost response. A fresh proof can recover
    // or retry the original intent without duplicating membership writes.
    fn consume(&self, proof: Digest, deadline: &Deadline) -> Result<(), Failure> {
        self.still_wanted().map_err(|_| Failure::Unavailable)?;
        self.check_ledger().map_err(|_| Failure::Unavailable)?;
        if !deadline.live() {
            return Err(Failure::Denied);
        }
        let mut key = rows::key(self.scope);
        key.insert("proof", hex::encode(proof.0));
        self.db.collection::<Document>("proofs")
            .insert_one(doc! {"_id":key, "expires":DateTime::from_millis(deadline.expires)})
            .run().map_err(|e| {
                if matches!(e.kind.as_ref(), ErrorKind::Write(WriteFailure::WriteError(write)) if write.code == 11000) {
                    Failure::Denied
                } else {
                    Failure::Unavailable
                }
            })?;
        Ok(())
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<Auth>(),
        proof::<Join>(),
        proof::<Resume>(),
        sign_out::<Revoke>(),
    ],
    collections: &[
        // The forum write limits read this index on every forum write.
        indexed(
            "audit",
            read::audit,
            &[Index {
                keys: &[
                    ("_id.origin", 1),
                    ("_id.community", 1),
                    ("channel", 1),
                    ("actor", 1),
                    ("event", 1),
                    ("createdAt", -1),
                ],
                kind: Kind::Plain,
                required: true,
            }],
        ),
        // One Discord account maps to one member in each community.
        indexed(
            "members",
            read::members,
            &[Index {
                keys: &[("_id.origin", 1), ("_id.community", 1), ("discord_id", 1)],
                kind: Kind::UniqueString("discord_id"),
                required: true,
            }],
        ),
        collection("policies", read::policies),
        // Spent sign-in proofs are kept until they expire.
        indexed(
            PROOFS,
            read::proofs,
            &[Index {
                keys: &[("expires", 1)],
                kind: Kind::Expiry,
                required: true,
            }],
        ),
    ],
};

pub(super) type Grants = HashMap<[u8; 32], Grant>;

/// A verified identity proof and what to do with it.
pub(super) struct Admit {
    member: String,
    discord_id: Option<String>,
    proof: Digest,
    expires: i64,
    session: Digest,
    /// The previous generation and the way in. Without it, only resume.
    join: Option<(i64, Method)>,
}

impl Admit {
    pub(super) fn session(&self) -> Digest {
        self.session
    }
}

impl ProofCommand for Resume {
    fn admit(self) -> Admit {
        Admit {
            member: self.member,
            discord_id: self.discord_id,
            proof: self.proof,
            expires: self.expires,
            session: self.session,
            join: None,
        }
    }
}

impl ProofCommand for Join {
    fn admit(self) -> Admit {
        Admit {
            member: self.member,
            discord_id: self.discord_id,
            proof: self.proof,
            expires: self.expires,
            session: self.session,
            join: Some((self.revision, self.invite)),
        }
    }
}

impl SignOutCommand for Revoke {
    fn session(self) -> Digest {
        self.session
    }
}

impl MemberCommand for Auth {
    type Input = Self;
    type Policy = AnyMember;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        Ok(Ok(ctx.actor.response()))
    }
}

/// Spend the proof, then resume or join the member and start the session.
pub(super) fn establish(store: &Store<'_>, grants: &Mutex<Grants>, request: Admit) -> Reply {
    let Admit {
        member: id,
        discord_id,
        proof,
        expires,
        session,
        join,
    } = request;
    if !pairwise(&id)
        || discord_id
            .as_deref()
            .is_some_and(|discord_id| !valid_discord_id(discord_id))
        || join.is_some_and(|(revision, _)| !(0..MAX_GENERATION - 1).contains(&revision))
    {
        return Err(Failure::Invalid);
    }
    let member = Member {
        scope: store.scope,
        id: &id,
    };
    let deadline = Deadline::new(expires, MAX_PROOF_MS)?;
    store.consume(proof, &deadline)?;
    {
        let mut grants = grants.lock().unwrap();
        grants.retain(|_, grant| grant.deadline.live());
        if grants.contains_key(&session.0) || grants.len() >= MAX_SESSIONS {
            return Err(Failure::Denied);
        }
    }
    let status = if let Some((previous_generation, method)) = join {
        let request = Request {
            member,
            previous_generation,
            method,
        };
        let result = store.admit_checked(request, discord_id.as_deref(), |s, first| {
            if first && store.member_count(s)? > MAX_MEMBERS {
                return Err(denied());
            }
            if !deadline.live() {
                return Err(denied());
            }
            Ok(())
        })?;
        match result {
            Admission::Committed(revision) | Admission::Retry(revision) => State::Active(revision),
        }
    } else {
        match discord_id.as_deref() {
            Some(discord_id) => store.recover_bound(member, discord_id)?,
            None => store.recover(member)?,
        }
    };
    if !deadline.live() {
        return Err(Failure::Denied);
    }
    let revision = match status {
        State::Inactive(revision) if revision <= MAX_GENERATION => {
            return Ok(json!({"ok":true, "active":false, "member":id, "revision":revision}));
        }
        State::Active(revision) if revision < MAX_GENERATION => revision,
        _ => return Err(Failure::Unavailable),
    };
    let grant = Grant {
        member: id,
        discord_id,
        revision,
        deadline: Deadline::new(now() + SESSION_MS, SESSION_MS)?,
    };
    let reply = grant.response();
    grants.lock().unwrap().insert(session.0, grant);
    Ok(reply)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_identity_and_proof_bounds() {
        assert!(pairwise(&format!("m_{}", "a".repeat(43))));
        for bad in ["guest", "m_a", &format!("m_{}", "a".repeat(44))] {
            assert!(!pairwise(bad));
        }
        for bad in [now() - 1, now() + MAX_PROOF_MS + 10_000, i64::MIN, i64::MAX] {
            assert!(Deadline::new(bad, MAX_PROOF_MS).is_err());
        }
        assert!(!Deadline {
            expires: now() + 1000,
            until: Instant::now()
        }
        .live());
        assert!(!Deadline {
            expires: now() - 1,
            until: Instant::now() + Duration::from_secs(1)
        }
        .live());
    }
}
