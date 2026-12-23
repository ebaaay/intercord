use super::*;
use intercord_storage::admission::InviteDigest;
use intercord_storage::ownership::Consent;
use mongodb::bson::{spec::BinarySubtype, Binary, Bson};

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
fn canonical_discord_ids_are_positive_uint64_decimal_strings() {
    for valid in [
        "1",
        "810000000000000001",
        "18446744073709551615",
        "10000000000000000000",
    ] {
        assert!(valid_discord_id(valid), "rejected {valid}");
    }
    for invalid in [
        "",
        "0",
        "00",
        "01",
        "-1",
        "+1",
        " 1",
        "1 ",
        "1a",
        "0x1",
        "100000000000000000000",
        "18446744073709551616",
        "999999999999999999999",
    ] {
        assert!(!valid_discord_id(invalid), "accepted {invalid}");
    }
}

#[test]
fn canonical_member_rows_round_trip_and_reject_malformed_values() {
    let receipt = Request {
        member: ALICE,
        previous_generation: 2,
        method: Method::Direct,
    };
    for discord_id in ["1", "810000000000000001", "18446744073709551615"] {
        let active = rows::active_bound(receipt, 3, discord_id);
        assert_eq!(
            rows::discord_id(&active).unwrap().as_deref(),
            Some(discord_id)
        );
        assert!(
            rows::membership(ALICE, Some(&active)).unwrap()
                == Membership::Active {
                    receipt,
                    generation: 3,
                }
        );
        let inactive = rows::inactive_bound(ALICE, 3, discord_id);
        assert_eq!(
            rows::discord_id(&inactive).unwrap().as_deref(),
            Some(discord_id)
        );
        assert!(
            rows::membership(ALICE, Some(&inactive)).unwrap()
                == Membership::Inactive {
                    member: ALICE,
                    generation: 3
                }
        );
    }

    let legacy_active = rows::active(receipt, 3);
    assert_eq!(rows::discord_id(&legacy_active).unwrap(), None);
    let legacy_inactive = rows::inactive(ALICE, 3);
    assert_eq!(rows::discord_id(&legacy_inactive).unwrap(), None);

    for bad in [
        Bson::Null,
        Bson::Boolean(true),
        Bson::Int32(1),
        Bson::Int64(1),
        Bson::Double(1.0),
        Bson::String(String::new()),
        Bson::String("0".into()),
        Bson::String("01".into()),
        Bson::String("-1".into()),
        Bson::String("+1".into()),
        Bson::String(" 1".into()),
        Bson::String("1 ".into()),
        Bson::String("1a".into()),
        Bson::String("100000000000000000000".into()),
        Bson::String("18446744073709551616".into()),
        Bson::Document(doc! {}),
        Bson::Array(vec![]),
    ] {
        for mut row in [legacy_active.clone(), legacy_inactive.clone()] {
            row.insert("discord_id", bad.clone());
            assert!(matches!(rows::discord_id(&row), Err(StoreError::Corrupt)));
            assert!(matches!(
                rows::membership(ALICE, Some(&row)),
                Err(StoreError::Corrupt)
            ));
        }
    }

    let mut extra = rows::inactive_bound(ALICE, 3, "1");
    extra.insert("extra", true);
    assert!(matches!(
        rows::membership(ALICE, Some(&extra)),
        Err(StoreError::Corrupt)
    ));
}

#[test]
fn legacy_general_channel_rows_are_read_with_durable_defaults() {
    let row = doc! {
        "_id": rows::key(ALICE.scope),
        "revision": 0_i64,
        "roles": [],
        "assignments": [],
        "channels": [{"id": "general", "overwrites": []}]
    };

    let config = rows::role_config(ALICE.scope, &row).unwrap();
    assert_eq!(config.channels.len(), 1);
    assert_eq!(config.channels[0].id, "general");
    assert_eq!(config.channels[0].kind, "text");
    assert_eq!(config.channels[0].position, 0);
    assert_eq!(config.channels[0].permissions_mode, "custom");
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
fn community_settings_rows_are_scoped_and_strict() {
    let scope = ALICE.scope;
    let row = doc! {
        "_id": rows::key(scope),
        "name": "Retro Games",
        "description": "  Classic games  ",
        "icon": "https://intercord.test/icon.png",
        "revision": 0_i64
    };
    let settings = rows::settings(scope, &row).unwrap();
    assert_eq!(settings.name, "Retro Games");
    assert_eq!(settings.description.as_deref(), Some("Classic games"));
    assert_eq!(
        settings.icon.as_deref(),
        Some("https://intercord.test/icon.png")
    );

    for malformed in [
        doc! { "_id": rows::key(scope), "name": "   ", "description": null, "icon": null, "revision": 0_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": 1, "icon": null, "revision": 0_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": "   ", "icon": null, "revision": 0_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": null, "icon": "https://user:pass@intercord.test/icon.png", "revision": 0_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": null, "icon": "https://intercord.test/icon.png#fragment", "revision": 0_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": null, "icon": null, "revision": -1_i64 },
        doc! { "_id": rows::key(scope), "name": "Retro", "description": null, "icon": null, "revision": 0_i64, "extra": true },
        doc! { "_id": rows::key(Scope { community_id: "arcade", ..scope }), "name": "Retro", "description": null, "icon": null, "revision": 0_i64 },
    ] {
        assert!(matches!(
            rows::settings(scope, &malformed),
            Err(StoreError::Corrupt)
        ));
    }
}

#[test]
fn role_config_rows_round_trip_and_reject_extra_fields() {
    use intercord_storage::roles::{Channel, Config, Role};
    let scope = ALICE.scope;
    let config = Config {
        revision: 2,
        roles: vec![Role {
            id: "everyone".into(),
            name: "@everyone".into(),
            position: 0,
            color: None,
            hoist: false,
            permissions: 66560,
        }],
        assignments: vec![],
        channels: vec![Channel {
            id: "general".into(),
            name: "general".into(),
            kind: "text".into(),
            parent_id: None,
            position: 0,
            topic: None,
            slowmode_seconds: 0,
            permissions_mode: "custom".into(),
            overwrites: vec![],
        }],
    };
    let row = rows::role_config_row(scope, &config);
    assert_eq!(rows::role_config(scope, &row).unwrap(), config);
    let mut malformed = row;
    malformed.insert("extra", true);
    assert!(matches!(
        rows::role_config(scope, &malformed),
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
