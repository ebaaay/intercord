//! Sessions: sign-in with a proof, the grants it creates and the check that
//! every command makes against durable state. sign_ins.rs has the live ones.
use super::{
    access::AnyMember,
    denied,
    dispatch::{
        member, proof, renewal, sign_out, Context, Feature, MemberCommand, ProofCommand,
        SignOutCommand,
    },
    grants::Deadline,
    pairwise,
    profiles::Profile,
    rows,
    schema::{collection, indexed, Index, Kind, PROOFS},
    sign_ins::SignIns,
    verify::survey::read,
    wire::{optional_non_null, request, Digest},
    Failure, Reply, MAX_GENERATION, MAX_MEMBERS,
};
use crate::{valid_discord_id, Admission, State, Store};
use intercord_storage::admission::{InviteDigest, Member, Method, Request};
use mongodb::{
    bson::{doc, DateTime, Document},
    error::{ErrorKind, Result as MongoResult, WriteFailure},
    sync::ClientSession,
};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::json;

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
    #[serde(default, deserialize_with = "optional_non_null")]
    pub profile: Option<Profile>,
}

request!(
    Resume,
    "resume",
    optional: ["discord_id", "profile", "profile.username", "profile.global_name", "profile.avatar"],
    example: { "member": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "discord_id": "1", "proof": "a".repeat(64), "expires": 5, "session": "b".repeat(64),
        "profile": { "username": "ann", "global_name": "Ann", "avatar": "0".repeat(32) } }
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
    #[serde(default, deserialize_with = "optional_non_null")]
    pub profile: Option<Profile>,
}

request!(
    Join,
    "join",
    optional: ["discord_id", "invite", "profile", "profile.username", "profile.global_name", "profile.avatar"],
    example: { "member": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "discord_id": "1", "proof": "a".repeat(64), "expires": 5, "session": "b".repeat(64),
        "revision": 0, "invite": "c".repeat(64),
        "profile": { "username": "ann", "global_name": "Ann", "avatar": "0".repeat(32) } }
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Renew {
    pub session: Digest,
    /// The digest of the bearer that the client has made to replace this one.
    pub next: Digest,
}

request!(
    Renew,
    "renew",
    optional: [],
    example: { "session": "b".repeat(64), "next": "d".repeat(64) }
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
        renewal(),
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

/// A verified identity proof and what to do with it.
pub(super) struct Admit {
    member: String,
    discord_id: Option<String>,
    proof: Digest,
    expires: i64,
    session: Digest,
    /// The previous generation and the way in. Without it, only resume.
    join: Option<(i64, Method)>,
    profile: Option<Profile>,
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
            profile: self.profile,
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
            profile: self.profile,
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
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;
    const FOR_BOTS: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let mut answer = ctx.actor.identified();
        // A person who knows a bot's token can sign in with its digest. The
        // gateway must be able to tell that from the bot.
        if ctx.bot.is_some() {
            answer["bot"] = json!(true);
        }
        Ok(Ok(answer))
    }
}

/// Spend the proof, then resume or join the member and start the session.
pub(super) fn establish(store: &Store<'_>, sign_ins: &SignIns, request: Admit) -> Reply {
    let Admit {
        member: id,
        discord_id,
        proof,
        expires,
        session,
        join,
        profile,
    } = request;
    if !pairwise(&id)
        || discord_id
            .as_deref()
            .is_some_and(|discord_id| !valid_discord_id(discord_id))
        || join.is_some_and(|(revision, _)| !(0..MAX_GENERATION - 1).contains(&revision))
        || profile.as_ref().is_some_and(|profile| !profile.valid())
    {
        return Err(Failure::Invalid);
    }
    let member = Member {
        scope: store.scope,
        id: &id,
    };
    let deadline = Deadline::new(expires, MAX_PROOF_MS)?;
    store.consume(proof, &deadline)?;
    if !sign_ins.accepts(store, &session.0, &id)? {
        return Err(Failure::Denied);
    }
    let keep = |s: &mut ClientSession, generation| {
        store.keep_profile(s, member, generation, profile.as_ref())
    };
    let status = if let Some((previous_generation, method)) = join {
        let request = Request {
            member,
            previous_generation,
            method,
        };
        let within_limits = |s: &mut ClientSession, first| {
            if first && store.member_count(s)? > MAX_MEMBERS {
                return Err(denied());
            }
            if !deadline.live() {
                return Err(denied());
            }
            Ok(())
        };
        let result = store.admit_checked(request, discord_id.as_deref(), within_limits, keep)?;
        match result {
            Admission::Committed(revision) | Admission::Retry(revision) => State::Active(revision),
        }
    } else {
        store.recover_then(member, discord_id.as_deref(), keep)?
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
    // Another command may have taken the bearer or the last place meanwhile.
    let grant = sign_ins.insert(store, session.0, id, discord_id, revision)?;
    Ok(grant.response())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn scoped_identity() {
        assert!(pairwise(&format!("m_{}", "a".repeat(43))));
        for bad in ["guest", "m_a", &format!("m_{}", "a".repeat(44))] {
            assert!(!pairwise(bad));
        }
    }
}
