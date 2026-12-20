//! Private BSON layout. Read selectors are scoped and typed. Never interpret
//! a malformed document as an absent one or default an unknown method to direct.

use super::StoreError::{self, Corrupt};
use intercord_storage::admission::{
    Invite, InviteDigest, Member, Membership, Method, Policy, Request, Scope,
};
use intercord_storage::ownership::{Consent, Owner};
use mongodb::bson::{doc, spec::BinarySubtype, Binary, Bson, Document};

fn binary(digest: InviteDigest) -> Binary {
    Binary {
        subtype: BinarySubtype::Generic,
        bytes: digest.0.to_vec(),
    }
}

pub(super) fn key(scope: Scope) -> Document {
    doc! { "origin": scope.origin, "community": scope.community_id }
}

pub(super) fn member_key(member: Member) -> Document {
    let mut id = key(member.scope);
    id.insert("member", member.id);
    id
}

pub(super) fn ownership<'a>(scope: Scope<'a>, row: &'a Document) -> Result<Owner<'a>, StoreError> {
    let scoped = key(scope);
    if row.len() != 4 || !row.get_document("_id").is_ok_and(|id| id == &scoped) {
        return Err(Corrupt);
    }
    let id = row.get_str("member").map_err(|_| Corrupt)?;
    let generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    let member = Member { scope, id };
    if !intercord_storage::admission::valid_member(member) || generation <= 0 || revision < 0 {
        return Err(Corrupt);
    }
    Ok(Owner {
        member,
        generation,
        revision,
    })
}

pub(super) fn member_from_row(scope: Scope, row: &Document) -> Result<(String, i64), StoreError> {
    let key = row.get_document("_id").map_err(|_| Corrupt)?;
    let id = key.get_str("member").map_err(|_| Corrupt)?;
    let member = Member { scope, id };
    if !intercord_storage::admission::valid_member(member) || key != &member_key(member) {
        return Err(Corrupt);
    }
    let generation = match membership(member, Some(row))? {
        Membership::Active { generation, .. } => generation,
        Membership::Inactive { .. } => return Err(Corrupt),
    };
    Ok((id.to_owned(), generation))
}

pub(super) fn owner(owner: Owner<'_>) -> Document {
    doc! { "_id": key(owner.member.scope), "member": owner.member.id,
    "generation": owner.generation, "revision": owner.revision }
}

pub(super) fn consent_key(scope: Scope, target: Member) -> Document {
    member_key(Member {
        scope,
        id: target.id,
    })
}

pub(super) fn consent<'a>(
    scope: Scope<'a>,
    target: Member<'a>,
    row: &'a Document,
) -> Result<Consent<'a>, StoreError> {
    if row.len() != 3
        || !row
            .get_document("_id")
            .is_ok_and(|id| id == &consent_key(scope, target))
    {
        return Err(Corrupt);
    }
    let target_generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    let revision = row.get_i64("revision").map_err(|_| Corrupt)?;
    if target_generation <= 0 || revision < 0 {
        return Err(Corrupt);
    }
    Ok(Consent {
        target,
        target_generation,
        revision,
    })
}

pub(super) fn consent_row(consent: Consent<'_>) -> Document {
    doc! {
        "_id": consent_key(consent.target.scope, consent.target),
        "generation": consent.target_generation,
        "revision": consent.revision
    }
}

pub(super) fn invite_key(scope: Scope, digest: InviteDigest) -> Document {
    let mut id = key(scope);
    id.insert("digest", binary(digest));
    id
}

pub(super) fn policy<'a>(
    scope: Scope<'a>,
    row: &Document,
) -> Result<(Policy<'a>, i64), StoreError> {
    let joins = match row.get("joins") {
        Some(Bson::Int32(n)) => i64::from(*n),
        Some(Bson::Int64(n)) => *n,
        _ => return Err(Corrupt),
    };
    if row.len() != 3 || joins < 0 {
        return Err(Corrupt);
    }
    Ok((
        Policy {
            scope,
            allow_direct: row.get_bool("direct").map_err(|_| Corrupt)?,
        },
        joins,
    ))
}

pub(super) fn membership<'a>(
    member: Member<'a>,
    row: Option<&Document>,
) -> Result<Membership<'a>, StoreError> {
    let Some(row) = row else {
        return Ok(Membership::Inactive {
            member,
            generation: 0,
        });
    };
    let generation = row.get_i64("generation").map_err(|_| Corrupt)?;
    if !row.get_bool("active").map_err(|_| Corrupt)? {
        if row.len() != 3 || generation < 0 {
            return Err(Corrupt);
        }
        return Ok(Membership::Inactive { member, generation });
    }

    // The verified key selects the member. Both other fields of the original
    // request come exclusively from the persisted receipt, never the retry.
    let receipt = row.get_document("receipt").map_err(|_| Corrupt)?;
    let previous_generation = receipt.get_i64("previous").map_err(|_| Corrupt)?;
    if row.len() != 4
        || receipt.len() != 2
        || !(1..i64::MAX).contains(&generation)
        || previous_generation != generation - 1
    {
        return Err(Corrupt);
    }
    let method = if receipt.get_bool("direct") == Ok(true) {
        Method::Direct
    } else {
        let bytes = receipt.get_binary_generic("digest").map_err(|_| Corrupt)?;
        Method::Invite(InviteDigest(
            bytes.as_slice().try_into().map_err(|_| Corrupt)?,
        ))
    };
    Ok(Membership::Active {
        generation,
        receipt: Request {
            member,
            previous_generation,
            method,
        },
    })
}

pub(super) fn active(receipt: Request, generation: i64) -> Document {
    let mut saved = doc! { "previous": receipt.previous_generation };
    match receipt.method {
        Method::Direct => saved.insert("direct", true),
        Method::Invite(digest) => saved.insert("digest", binary(digest)),
    };
    doc! {
        "_id": member_key(receipt.member), "active": true, "generation": generation,
        "receipt": saved
    }
}

pub(super) fn invite<'a>(
    scope: Scope<'a>,
    digest: InviteDigest,
    row: &Document,
) -> Result<Option<Invite<'a>>, StoreError> {
    let remaining = row.get_i32("remaining").map_err(|_| Corrupt)?;
    let expires_at_unix_ms = row.get_i64("expires").map_err(|_| Corrupt)?;
    if row.len() != 4 || !(0..=1000).contains(&remaining) || expires_at_unix_ms < 0 {
        return Err(Corrupt);
    }
    if row.get_bool("revoked").map_err(|_| Corrupt)? {
        return Ok(None);
    }
    Ok(Some(Invite {
        scope,
        digest,
        remaining: remaining as u16,
        expires_at_unix_ms,
    }))
}
