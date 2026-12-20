use super::*;
use intercord_storage::admission::InviteDigest;
use intercord_storage::ownership::Consent;
use mongodb::bson::{spec::BinarySubtype, Binary};

const ALICE: Member = Member {
    scope: Scope {
        origin: "https://chat.example",
        community_id: "retro",
    },
    id: "alice",
};

fn stored(receipt: Document) -> Document {
    doc! {
        "_id": rows::member_key(ALICE), "active": true, "generation": 3_i64, "receipt": receipt
    }
}

#[test]
fn receipt_round_trip_preserves_the_original_join_method_and_generation() {
    for method in [Method::Direct, Method::Invite(InviteDigest([7; 32]))] {
        let receipt = Request {
            member: ALICE,
            previous_generation: 2,
            method,
        };
        let row = rows::active(receipt, 3);
        assert!(
            rows::membership(ALICE, Some(&row)).unwrap()
                == Membership::Active {
                    receipt,
                    generation: 3,
                }
        );
    }
}

#[test]
fn malformed_rows_are_not_new_members_or_retry_receipts() {
    let id = rows::member_key(ALICE);
    let short = Binary {
        subtype: BinarySubtype::Generic,
        bytes: vec![7; 31],
    };
    let wrong_type = Binary {
        subtype: BinarySubtype::UserDefined(128),
        bytes: vec![7; 32],
    };
    for row in [
        doc! { "_id": &id, "generation": 0_i64 },
        doc! { "_id": &id, "active": false, "generation": 0_i32 },
        doc! { "_id": &id, "active": false, "generation": -1_i64 },
        doc! { "_id": &id, "active": false, "generation": 0_i64, "receipt": null },
        doc! { "_id": &id, "active": true, "generation": 1_i64 },
        stored(doc! { "previous": 1_i64, "direct": true }),
        stored(doc! { "previous": i64::MAX, "direct": true }),
        stored(doc! { "previous": 2_i32, "direct": true }),
        stored(doc! { "previous": 2_i64, "direct": false }),
        stored(doc! { "previous": 2_i64, "digest": &short }),
        stored(doc! { "previous": 2_i64, "digest": wrong_type }),
        stored(doc! { "previous": 2_i64, "direct": true, "digest": short }),
        doc! { "_id": &id, "active": true, "generation": i64::MAX,
        "receipt": { "previous": i64::MAX - 1, "direct": true } },
    ] {
        assert!(matches!(
            rows::membership(ALICE, Some(&row)),
            Err(StoreError::Corrupt)
        ));
    }
}

#[test]
fn only_confirmed_absence_starts_at_zero_and_departure_keeps_its_fence() {
    assert!(
        rows::membership(ALICE, None).unwrap()
            == Membership::Inactive {
                member: ALICE,
                generation: 0
            }
    );
    let row = doc! { "_id": rows::member_key(ALICE), "active": false, "generation": i64::MAX };
    assert!(
        rows::membership(ALICE, Some(&row)).unwrap()
            == Membership::Inactive {
                member: ALICE,
                generation: i64::MAX
            }
    );
}

#[test]
fn invalid_policy_and_invite_fields_fail_closed() {
    let scope = ALICE.scope;
    let id = rows::key(scope);
    for policy in [
        doc! { "_id": &id, "direct": true, "joins": -1 },
        doc! { "_id": &id, "direct": true, "joins": 0.0 },
        doc! { "_id": &id, "direct": 1, "joins": 0 },
    ] {
        assert!(matches!(
            rows::policy(scope, &policy),
            Err(StoreError::Corrupt)
        ));
    }
    let digest = InviteDigest([7; 32]);
    let mut offer = doc! {
        "_id": rows::invite_key(scope, digest), "revoked": false,
        "expires": 100_i64, "remaining": 1
    };
    for (field, value) in doc! { "revoked": 0, "expires": 100_i32, "remaining": 1001 } {
        let mut invalid = offer.clone();
        invalid.insert(field, value);
        assert!(matches!(
            rows::invite(scope, digest, &invalid),
            Err(StoreError::Corrupt)
        ));
    }
    offer.insert("revoked", true);
    assert!(rows::invite(scope, digest, &offer).unwrap().is_none());
}

#[test]
fn ownership_consent_rows_are_scoped_and_exact() {
    let scope = ALICE.scope;
    let target = Member { id: "bob", ..ALICE };
    let consent = Consent {
        target,
        target_generation: 4,
        revision: 2,
    };
    let row = rows::consent_row(consent);
    assert!(rows::consent(scope, target, &row).unwrap() == consent);
    for malformed in [
        doc! { "_id": rows::consent_key(scope, target), "generation": 0_i64, "revision": 2_i64 },
        doc! { "_id": rows::consent_key(scope, target), "generation": 4_i32, "revision": 2_i64 },
        doc! { "_id": rows::consent_key(scope, target), "generation": 4_i64, "revision": -1_i64 },
        doc! { "_id": rows::consent_key(scope, target), "generation": 4_i64, "revision": 2_i64, "extra": true },
        doc! { "_id": rows::consent_key(scope, ALICE), "generation": 4_i64, "revision": 2_i64 },
    ] {
        assert!(matches!(
            rows::consent(scope, target, &malformed),
            Err(StoreError::Corrupt)
        ));
    }
    assert!(matches!(
        rows::consent(
            Scope {
                community_id: "arcade",
                ..scope
            },
            target,
            &row
        ),
        Err(StoreError::Corrupt)
    ));
}

#[test]
fn uncertain_commit_is_not_an_ordinary_failure_or_a_denial() {
    use mongodb::error::{ErrorKind, WriteFailure};
    // Exercise the driver's actual error labels, not a message substring.
    for (labels, expected) in [
        (
            vec![UNKNOWN_TRANSACTION_COMMIT_RESULT],
            StoreError::CommitUnknown,
        ),
        (vec![], StoreError::Unavailable),
    ] {
        let concern = mongodb::bson::from_document(doc! {
            "code": 64, "errmsg": UNKNOWN_TRANSACTION_COMMIT_RESULT, "errorLabels": labels
        })
        .unwrap();
        let error = ErrorKind::Write(WriteFailure::WriteConcernError(concern));
        assert_eq!(classify(error.into()), expected);
    }
}
