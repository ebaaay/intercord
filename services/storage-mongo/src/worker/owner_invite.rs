//! The invite that names a community's first owner. `--init` closes a new
//! community until someone uses it, so that a stranger cannot become the owner
//! by joining first. Only its digest is stored, in the policy row that every
//! join updates, so at most one join can use it.
use super::{
    configured,
    init::{report, Refusal},
    now,
    rows::{self, OwnerInvite},
};
use crate::{changed, Store, StoreError};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use intercord_storage::admission::InviteDigest;
use mongodb::{
    bson::{doc, Document},
    error::Error,
    options::{ReadConcern, ReadPreference, SelectionCriteria, WriteConcern},
};
use sha2::{Digest, Sha256};
use std::{
    ffi::OsString,
    fs::File,
    io::{IsTerminal, Read, Write},
};
use zeroize::Zeroizing;

/// The admission planner refuses an invite with more than 24 hours left. Stay
/// below that, so that a clock set back a little does not refuse a new one.
const LIFETIME_MS: i64 = 86_400_000 - 300_000;

/// The code itself exists only here and on the operator's screen.
pub(super) struct Fresh {
    code: Zeroizing<String>,
    pub(super) stored: OwnerInvite,
}

impl Fresh {
    pub(super) fn new() -> Result<Self, Refusal> {
        let mut secret = Zeroizing::new([0; 32]);
        File::open("/dev/urandom")
            .and_then(|mut source| source.read_exact(&mut *secret))
            .map_err(|_| Refusal::Unavailable)?;
        Ok(Self::from_secret(&secret, now() + LIFETIME_MS))
    }

    // The gateway accepts 43 characters and sends the worker their digest.
    fn from_secret(secret: &[u8; 32], expires: i64) -> Self {
        let code = Zeroizing::new(URL_SAFE_NO_PAD.encode(secret));
        let digest = InviteDigest(Sha256::digest(code.as_bytes()).into());
        Self {
            code,
            stored: OwnerInvite { digest, expires },
        }
    }

    pub(super) fn show(&self, output: &mut impl Write) -> Result<(), Refusal> {
        writeln!(
            output,
            "Owner invite:\n\n    {}\n\n\
             It is shown only now, works once and expires in just under 24 hours. Whoever joins with it \
             becomes the owner. Until then, nobody else can join. For a new one, run \
             intercord-mongo --owner-invite.",
            self.code.as_str()
        )
        .and_then(|()| output.flush())
        .map_err(|_| Refusal::NotShown)
    }
}

/// Refuse to print a secret into a file, a pipe or the service journal.
pub(super) fn needs_terminal(output: &impl IsTerminal) -> Result<(), Refusal> {
    if output.is_terminal() {
        Ok(())
    } else {
        Err(Refusal::NoTerminal)
    }
}

impl Store<'_> {
    /// Set the invite of a community that nobody has joined yet. An earlier
    /// one stops working.
    fn replace_owner_invite(&self, stored: OwnerInvite) -> Result<(), Refusal> {
        self.check_primary()?;
        let mut session = self.client.start_session().run()?;
        session
            .start_transaction()
            .selection_criteria(SelectionCriteria::ReadPreference(ReadPreference::Primary))
            .read_concern(ReadConcern::snapshot())
            .write_concern(WriteConcern::majority())
            .and_run(|session| {
                let row = self
                    .read(session, "policies", rows::key(self.scope))?
                    .ok_or_else(|| Error::custom(Refusal::NoCommunity))?;
                let (_, joins) = rows::policy(self.scope, &row).map_err(Error::custom)?;
                let owner = self.read(session, "ownership", rows::key(self.scope))?;
                if joins != 0 || owner.is_some() {
                    return Err(Error::custom(Refusal::Joined));
                }
                changed(
                    self.db
                        .collection::<Document>("policies")
                        .update_one(
                            row,
                            doc! { "$set": { "owner_invite": rows::owner_invite_row(stored) } },
                        )
                        .session(session)
                        .run()?,
                )
            })
            .map_err(|error| match error.get_custom::<StoreError>() {
                Some(StoreError::Corrupt) => Refusal::Damaged,
                _ => match Refusal::from(error) {
                    Refusal::Unknown => Refusal::InviteUnknown,
                    other => other,
                },
            })
    }
}

/// Entry point for the operator: replace a lost or expired owner invite.
pub fn run_owner_invite(
    args: impl IntoIterator<Item = OsString>,
    mut output: impl Write + IsTerminal,
    errors: impl Write,
) -> bool {
    let run = || {
        if args.into_iter().next().is_some() {
            return Err(Refusal::Usage("--owner-invite takes no arguments."));
        }
        needs_terminal(&output)?;
        let invite = Fresh::new()?;
        configured(|worker| worker.store.replace_owner_invite(invite.stored))??;
        invite.show(&mut output)
    };
    report(run(), errors)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_code_is_what_the_gateway_accepts_and_hashes() {
        let invite = Fresh::from_secret(&[0xfb; 32], 5);
        assert_eq!(
            invite.code.as_str(),
            "-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_s"
        );
        assert_eq!(
            invite.stored.digest.0,
            <[u8; 32]>::from(Sha256::digest(
                b"-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_s"
            ))
        );
        assert_eq!(invite.stored.expires, 5);
        let mut shown = Vec::new();
        assert!(invite.show(&mut shown).is_ok());
        assert!(String::from_utf8(shown)
            .unwrap()
            .contains("\n    -_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_v7-_s\n"));
    }
}
