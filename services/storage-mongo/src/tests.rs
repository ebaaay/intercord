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

const OWNER_INVITE: rows::OwnerInvite = rows::OwnerInvite {
    digest: InviteDigest([9; 32]),
    expires: 5,
};

#[test]
fn an_unused_owner_invite_closes_the_community() {
    let id = rows::key(ALICE.scope);
    let mut row = doc! { "_id": &id, "direct": true, "joins": 0_i64 };
    let (policy, _) = rows::policy(ALICE.scope, &row).ok().unwrap();
    assert!(policy.allow_direct && rows::owner_invite(&row) == Ok(None));
    row.insert("owner_invite", rows::owner_invite_row(OWNER_INVITE));
    let (policy, _) = rows::policy(ALICE.scope, &row).ok().unwrap();
    assert!(!policy.allow_direct);
    assert!(rows::owner_invite(&row) == Ok(Some(OWNER_INVITE)));
}

#[test]
fn invalid_policy_and_invite_fields_fail_closed() {
    let scope = ALICE.scope;
    let id = rows::key(scope);
    for policy in [
        doc! { "_id": &id, "direct": true, "joins": -1 },
        doc! { "_id": &id, "direct": true, "joins": 0.0 },
        doc! { "_id": &id, "direct": 1, "joins": 0 },
        doc! { "_id": &id, "direct": true, "joins": 0, "owner_invite": null },
        doc! { "_id": &id, "direct": true, "joins": 0, "extra": 1 },
        doc! { "_id": &id, "direct": true, "joins": 0,
        "owner_invite": { "digest": "ab", "expires": 1_i64 } },
        // Nobody can have joined before the owner.
        doc! { "_id": &id, "direct": true, "joins": 1,
        "owner_invite": rows::owner_invite_row(OWNER_INVITE) },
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
    let mut made = offer.clone();
    made.extend(doc! {
        "id": format!("inv-{}", "a".repeat(32)), "inviter": format!("m_{}", "b".repeat(43)),
        "createdAt": DateTime::from_millis(1), "maxUses": 1
    });
    assert!(rows::invite(scope, digest, &made).unwrap().is_some());
    for (field, value) in doc! {
        "id": "inv-1", "inviter": "alice", "createdAt": 1_i64, "maxUses": 0,
        // More than its creator allowed.
        "remaining": 2
    } {
        let mut invalid = made.clone();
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
    assert!(settings.sound);
    assert_eq!(settings.name, "Retro Games");
    assert_eq!(settings.description.as_deref(), Some("Classic games"));
    assert_eq!(
        settings.icon.as_deref(),
        Some("https://intercord.test/icon.png")
    );

    for malformed in [
        doc! { "_id": rows::key(scope), "name": "Retro", "description": 1, "icon": null, "revision": 0_i64 },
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
fn a_bad_value_from_an_operator_is_left_out_instead_of_closing_the_community() {
    let scope = ALICE.scope;
    let long = "a".repeat(161);
    let good = doc! {
        "_id": rows::key(scope), "name": "Retro", "description": "Games",
        "icon": "https://intercord.test/icon.png", "revision": 3_i64
    };
    for (field, bad) in [
        ("name", Bson::from("Re\u{202e}tro")),
        ("name", "".into()),
        ("description", "   ".into()),
        ("description", "a\nb".into()),
        ("description", long.into()),
        ("icon", "http://intercord.test/icon.png".into()),
        ("icon", "https://user:pass@intercord.test/icon.png".into()),
        ("icon", "https://intercord.test:99999/icon.png".into()),
        ("icon", "https://xn--a.test/icon.png".into()),
        ("icon", "https://Intercord.test/icon.png".into()),
        ("revision", 3_i32.into()),
    ] {
        let mut row = good.clone();
        row.insert(field, bad);
        let settings = rows::settings(scope, &row).unwrap();
        assert!(!settings.sound, "{field}");
        assert_eq!(settings.revision, 3);
        assert_eq!(settings.name == "Retro", field != "name");
        assert_eq!(settings.description.is_some(), field != "description");
        assert_eq!(settings.icon.is_some(), field != "icon");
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
            forum: None,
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
fn forum_channel_rows_round_trip_and_reject_malformed_metadata() {
    use intercord_storage::roles::{Channel, Config, ForumConfig, ForumTag, Role};
    let scope = ALICE.scope;
    let forum = ForumConfig {
        guidelines: "Read the rules before posting.".into(),
        tags: vec![ForumTag {
            id: "bug".into(),
            name: "Bug".into(),
            required: true,
            restricted: false,
        }],
    };
    let config = Config {
        revision: 3,
        roles: vec![Role {
            id: "everyone".into(),
            name: "@everyone".into(),
            position: 0,
            color: None,
            hoist: false,
            permissions: 66560,
        }],
        assignments: vec![],
        channels: vec![
            Channel {
                id: "general".into(),
                name: "general".into(),
                kind: "text".into(),
                parent_id: None,
                position: 0,
                topic: None,
                slowmode_seconds: 0,
                permissions_mode: "custom".into(),
                overwrites: vec![],
                forum: None,
            },
            Channel {
                id: "help".into(),
                name: "Help".into(),
                kind: "forum".into(),
                parent_id: None,
                position: 1,
                topic: Some("Questions".into()),
                slowmode_seconds: 0,
                permissions_mode: "custom".into(),
                overwrites: vec![],
                forum: Some(forum),
            },
        ],
    };
    let row = rows::role_config_row(scope, &config);
    assert_eq!(rows::role_config(scope, &row).unwrap(), config);

    let mut wrong_type = row.clone();
    let channels = wrong_type.get_array_mut("channels").unwrap();
    let forum = channels[1].as_document_mut().unwrap();
    forum.insert("forum", 1);
    assert!(matches!(
        rows::role_config(scope, &wrong_type),
        Err(StoreError::Corrupt)
    ));

    let mut invalid_shape = row.clone();
    let channels = invalid_shape.get_array_mut("channels").unwrap();
    let forum = channels[1]
        .as_document_mut()
        .unwrap()
        .get_document_mut("forum")
        .unwrap();
    forum
        .get_array_mut("tags")
        .unwrap()
        .push(Bson::Document(doc! {
            "id": "bug", "name": "Duplicate", "required": false, "restricted": false
        }));
    assert!(matches!(
        rows::role_config(scope, &invalid_shape),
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

#[test]
fn member_timeout_rows_round_trip_and_reject_malformed_state() {
    let scope = ALICE.scope;
    let member = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let record = rows::TimeoutRecord {
        member: member.into(),
        generation: 3,
        until: 1_800_000_000_000,
        revision: 2,
        request_id: "req-1".into(),
    };
    let row = rows::timeout_row(scope, &record);
    assert_eq!(rows::timeout(scope, member, &row).unwrap(), record);
    assert_eq!(rows::timeout_from_row(scope, &row).unwrap(), record);

    let reversed = doc! {
        "_id": {"community": scope.community_id, "origin": scope.origin, "member": member},
        "generation": 3_i64, "until": 1_800_000_000_000_i64,
        "revision": 2_i64, "requestId": "req-1"
    };
    let missing = doc! {
        "_id": rows::timeout_key(scope, member),
        "generation": 3_i64, "until": 1_800_000_000_000_i64,
        "revision": 2_i64
    };
    let mut malformed = vec![
        reversed,
        missing,
        doc! {"_id": rows::timeout_key(scope, "m_short"), "generation": 1_i64, "until": 1_i64, "revision": 0_i64, "requestId": "req"},
    ];
    for mutation in [
        ("generation", Bson::Int32(3)),
        ("generation", Bson::Int64(0)),
        ("until", Bson::Double(1.8e12)),
        ("until", Bson::Int64(0)),
        ("revision", Bson::Int32(2)),
        ("revision", Bson::Int64(-1)),
        ("revision", Bson::Int64(rows::MAX_MEMBER_VALUE + 1)),
        ("requestId", Bson::String(String::new())),
        ("requestId", Bson::String("x".repeat(129))),
        ("requestId", Bson::String("bad id".into())),
    ] {
        let mut bad = row.clone();
        bad.insert(mutation.0, mutation.1);
        malformed.push(bad);
    }
    let mut extra = row.clone();
    extra.insert("extra", true);
    malformed.push(extra);
    for bad in [Bson::Null, Bson::Int32(1), Bson::String("a\nb".into())] {
        let mut doc = row.clone();
        doc.insert("reason", bad);
        malformed.push(doc);
    }
    let mut wrong_member = row.clone();
    wrong_member.insert(
        "_id",
        rows::timeout_key(scope, "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"),
    );
    malformed.push(wrong_member);
    for bad in malformed {
        assert!(matches!(
            rows::timeout(scope, member, &bad),
            Err(StoreError::Corrupt)
        ));
    }
}

#[test]
fn timeout_receipts_round_trip_and_reject_malformed_state() {
    let scope = ALICE.scope;
    let actor = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let target = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let receipt = rows::TimeoutReceipt {
        actor: actor.into(),
        actor_generation: 3,
        target: target.into(),
        target_generation: 4,
        duration_seconds: 60,
        until: 1_800_000_000_000,
        revision: 0,
        reason: None,
        request_id: "req-1".into(),
    };
    let row = rows::timeout_receipt_row(scope, &receipt);
    assert_eq!(row.len(), 9);
    let explained = rows::TimeoutReceipt {
        reason: Some("spam".into()),
        ..receipt.clone()
    };
    let explained_row = rows::timeout_receipt_row(scope, &explained);
    assert_eq!(explained_row.len(), 10);
    assert_eq!(
        rows::timeout_receipt(scope, "req-1", &explained_row).unwrap(),
        explained
    );
    assert_eq!(
        rows::timeout_receipt(scope, "req-1", &row).unwrap(),
        receipt
    );

    let reversed = doc! {
        "_id": {
            "community": scope.community_id, "origin": scope.origin,
            "event": "timeout_applied", "request": "req-1"
        },
        "event": "timeout_applied", "actor": actor,
        "actorGeneration": 3_i64, "target": target,
        "targetGeneration": 4_i64, "durationSeconds": 60_i64,
        "until": 1_800_000_000_000_i64, "revision": 0_i64
    };
    let mut malformed = vec![reversed];
    for (field, bad) in [
        ("event", Bson::String("other".into())),
        ("actor", Bson::String("bad".into())),
        ("target", Bson::String("bad".into())),
        ("actor", Bson::String(target.into())),
        ("actorGeneration", Bson::Int32(3)),
        ("actorGeneration", Bson::Int64(0)),
        ("targetGeneration", Bson::Int64(rows::MAX_MEMBER_VALUE + 1)),
        ("durationSeconds", Bson::Int32(60)),
        ("durationSeconds", Bson::Int64(0)),
        (
            "durationSeconds",
            Bson::Int64(rows::MAX_TIMEOUT_SECONDS + 1),
        ),
        ("until", Bson::Int32(1)),
        ("until", Bson::Int64(0)),
        ("revision", Bson::Int32(0)),
        ("revision", Bson::Int64(-1)),
    ] {
        let mut doc = row.clone();
        doc.insert(field, bad);
        malformed.push(doc);
    }
    let mut extra = row.clone();
    extra.insert("extra", true);
    malformed.push(extra);
    for bad in [Bson::Null, Bson::Int32(1), Bson::String("a\nb".into())] {
        let mut doc = row.clone();
        doc.insert("reason", bad);
        malformed.push(doc);
    }
    let mut missing = row.clone();
    missing.remove("revision");
    malformed.push(missing);
    for (index, bad) in malformed.into_iter().enumerate() {
        assert!(
            matches!(
                rows::timeout_receipt(scope, "req-1", &bad),
                Err(StoreError::Corrupt)
            ),
            "accepted malformed receipt case {index}"
        );
    }
    assert!(matches!(
        rows::timeout_receipt(scope, "req-2", &row),
        Err(StoreError::Corrupt)
    ));
}

#[test]
fn only_a_ban_names_a_discord_account() {
    let scope = ALICE.scope;
    let receipt = |event, target: &str, generation| rows::ActionReceipt {
        event,
        actor: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
        actor_generation: 1,
        target: target.into(),
        target_generation: generation,
        revision: generation,
        reason: None,
        at: Some(DateTime::from_millis(1_800_000_000_000)),
        request_id: "req-1".into(),
    };
    let read = |receipt: &rows::ActionReceipt| {
        let row = rows::action_receipt_row(scope, receipt);
        rows::action_receipt(scope, receipt.event, "req-1", &row)
    };
    use rows::ActionEvent::{Banned, Kicked, Unbanned};
    for event in [Banned, Unbanned] {
        let good = receipt(event, "d_42", 0);
        assert_eq!(read(&good).unwrap(), good);
        for (target, generation) in [("d_42", 1), ("d_0", 0), ("d_", 0), ("42", 0)] {
            assert!(read(&receipt(event, target, generation)).is_err());
        }
    }
    let mut kicked = receipt(Kicked, "d_42", 0);
    kicked.at = None;
    assert!(read(&kicked).is_err());
    // Only bans and their removals hold a time.
    let mut kicked = receipt(Kicked, "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb", 1);
    kicked.revision = 2;
    assert!(read(&kicked).is_err());
    kicked.at = None;
    assert!(read(&kicked).is_ok());

    let ban = |member: &str, discord_id: Option<&str>| rows::Ban {
        member: member.into(),
        discord_id: discord_id.map(str::to_owned),
        actor: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
        created_at: 1,
        reason: None,
    };
    let kept = |ban: &rows::Ban| rows::ban(scope, &rows::ban_row(scope, ban));
    assert!(kept(&ban("d_42", Some("42"))).is_ok());
    for other in [None, Some("43")] {
        assert!(kept(&ban("d_42", other)).is_err());
    }
}

#[test]
fn kick_receipts_round_trip_and_reject_malformed_state() {
    let scope = ALICE.scope;
    let actor = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let target = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let kicked = rows::ActionEvent::Kicked;
    let receipt = rows::ActionReceipt {
        event: kicked,
        actor: actor.into(),
        actor_generation: 3,
        target: target.into(),
        target_generation: 4,
        revision: 5,
        reason: None,
        at: None,
        request_id: "req-1".into(),
    };
    let row = rows::action_receipt_row(scope, &receipt);
    assert_eq!(row.len(), 7);
    let explained = rows::ActionReceipt {
        reason: Some("spam".into()),
        ..receipt.clone()
    };
    // A removed timeout has the same shape, but its revision counts changes
    // of the timeout and it never stands in for a kick.
    let removed = rows::ActionReceipt {
        event: rows::ActionEvent::TimeoutRemoved,
        revision: 1,
        ..receipt.clone()
    };
    for receipt in [&receipt, &explained, &removed] {
        let row = rows::action_receipt_row(scope, receipt);
        assert_eq!(
            &rows::action_receipt(scope, receipt.event, "req-1", &row).unwrap(),
            receipt
        );
    }
    let mut unchanged = rows::action_receipt_row(scope, &removed);
    unchanged.insert("revision", 0_i64);
    assert!(rows::action_receipt(scope, removed.event, "req-1", &unchanged).is_err());

    let mut reversed = row.clone();
    reversed.insert(
        "_id",
        doc! {
            "community": scope.community_id, "origin": scope.origin,
            "event": "member_kicked", "request": "req-1"
        },
    );
    let mut timeout_key = row.clone();
    timeout_key.insert("_id", rows::timeout_receipt_key(scope, "req-1"));
    let mut malformed = vec![
        reversed,
        timeout_key,
        rows::action_receipt_row(scope, &removed),
    ];
    for (field, bad) in [
        ("event", Bson::String("timeout_applied".into())),
        ("actor", Bson::String("bad".into())),
        ("target", Bson::String("bad".into())),
        ("actor", Bson::String(target.into())),
        ("actorGeneration", Bson::Int32(3)),
        ("actorGeneration", Bson::Int64(0)),
        ("targetGeneration", Bson::Int32(4)),
        ("targetGeneration", Bson::Int64(0)),
        ("targetGeneration", Bson::Int64(i64::MAX)),
        ("revision", Bson::Int32(5)),
        ("revision", Bson::Int64(4)),
        ("revision", Bson::Int64(6)),
    ] {
        let mut doc = row.clone();
        doc.insert(field, bad);
        malformed.push(doc);
    }
    let mut extra = row.clone();
    extra.insert("extra", true);
    malformed.push(extra);
    for bad in [Bson::Null, Bson::Int32(1), Bson::String("a\nb".into())] {
        let mut doc = row.clone();
        doc.insert("reason", bad);
        malformed.push(doc);
    }
    let mut missing = row.clone();
    missing.remove("revision");
    malformed.push(missing);
    for (index, bad) in malformed.into_iter().enumerate() {
        assert!(
            matches!(
                rows::action_receipt(scope, kicked, "req-1", &bad),
                Err(StoreError::Corrupt)
            ),
            "accepted malformed kick receipt case {index}"
        );
    }
    assert!(matches!(
        rows::action_receipt(scope, kicked, "req-2", &row),
        Err(StoreError::Corrupt)
    ));
}

#[test]
fn bans_round_trip_and_reject_malformed_state() {
    let scope = ALICE.scope;
    let member = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    let actor = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    let full = rows::Ban {
        member: member.into(),
        discord_id: Some("175928847299117063".into()),
        actor: actor.into(),
        created_at: 1_800_000_000_000,
        reason: Some("spam".into()),
    };
    let bare = rows::Ban {
        discord_id: None,
        reason: None,
        ..full.clone()
    };
    for (ban, fields) in [(&full, 5), (&bare, 3)] {
        let row = rows::ban_row(scope, ban);
        assert_eq!(row.len(), fields);
        assert_eq!(&rows::ban(scope, &row).unwrap(), ban);
    }
    let row = rows::ban_row(scope, &full);
    for (field, bad) in [
        ("_id", Bson::String("x".into())),
        ("actor", Bson::String(member.into())),
        ("actor", Bson::String("guest".into())),
        ("createdAt", Bson::Int32(1)),
        ("createdAt", Bson::Int64(0)),
        ("discord_id", Bson::Null),
        ("discord_id", Bson::String("0".into())),
        ("discord_id", Bson::Int64(5)),
        ("reason", Bson::Null),
        ("reason", Bson::String("a\nb".into())),
        ("extra", Bson::Boolean(true)),
    ] {
        let mut doc = row.clone();
        doc.insert(field, bad);
        assert!(rows::ban(scope, &doc).is_err(), "accepted a bad {field}");
    }
    for field in ["actor", "createdAt"] {
        let mut doc = row.clone();
        doc.remove(field);
        assert!(rows::ban(scope, &doc).is_err(), "accepted no {field}");
    }
}
