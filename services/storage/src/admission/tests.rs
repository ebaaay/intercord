use super::*;

const SCOPE: Scope = Scope {
    origin: "https://chat.example",
    community_id: "retro",
};
const OTHER: Scope = Scope {
    origin: "https://other.example",
    ..SCOPE
};
const ARCADE: Scope = Scope {
    community_id: "arcade",
    ..SCOPE
};
const OPEN: Policy = Policy {
    scope: SCOPE,
    allow_direct: true,
};
const CLOSED: Policy = Policy {
    allow_direct: false,
    ..OPEN
};
const ALICE: Member = Member {
    scope: SCOPE,
    id: "alice",
};
const BOB: Member = Member { id: "bob", ..ALICE };
const FIRST: Membership = Membership::Inactive {
    member: ALICE,
    generation: 0,
};
const INVITE: Invite = Invite {
    scope: SCOPE,
    digest: InviteDigest([1; 32]),
    remaining: 1,
    expires_at_unix_ms: 1000,
};
const JOIN: Request = Request {
    member: ALICE,
    previous_generation: 0,
    method: Method::Invite(INVITE.digest),
};
const DIRECT: Request = Request {
    method: Method::Direct,
    ..JOIN
};

#[test]
fn direct_and_invited_proposals_carry_the_exact_write_conditions() {
    assert!(plan(CLOSED, DIRECT, FIRST, None, 999).is_none());
    assert!(plan(OPEN, DIRECT, FIRST, Some(INVITE), 999).is_none());
    for (policy, request, invite) in [
        (OPEN, DIRECT, None),
        (CLOSED, JOIN, Some(INVITE)),
        (OPEN, JOIN, Some(INVITE)),
    ] {
        assert!(
            plan(policy, request, FIRST, invite, 999)
                == Some(Plan::Commit {
                    policy,
                    receipt: request,
                    generation: 1,
                    spend: invite,
                })
        );
    }
}

#[test]
fn explicit_invite_never_falls_back_to_direct() {
    assert!(plan(OPEN, JOIN, FIRST, Some(INVITE), -1).is_none());
    for invite in [
        None,
        Some(Invite {
            scope: ARCADE,
            ..INVITE
        }),
        Some(Invite {
            scope: OTHER,
            ..INVITE
        }),
        Some(Invite {
            digest: InviteDigest([2; 32]),
            ..INVITE
        }),
        Some(Invite {
            remaining: 0,
            ..INVITE
        }),
        Some(Invite {
            remaining: 1001,
            ..INVITE
        }),
        Some(Invite {
            expires_at_unix_ms: 999,
            ..INVITE
        }),
        Some(Invite {
            expires_at_unix_ms: 998,
            ..INVITE
        }),
        Some(Invite {
            expires_at_unix_ms: 999 + MAX_INVITE_LEFT_MS + 1,
            ..INVITE
        }),
    ] {
        assert!(plan(OPEN, JOIN, FIRST, invite, 999).is_none());
    }
    let limit = Invite {
        remaining: 1000,
        expires_at_unix_ms: 999 + MAX_INVITE_LEFT_MS,
        ..INVITE
    };
    assert!(plan(CLOSED, JOIN, FIRST, Some(limit), 999).is_some());
}

#[test]
fn a_retry_requires_the_exact_receipt_but_no_longer_needs_an_invite() {
    let active = Membership::Active {
        receipt: JOIN,
        generation: 1,
    };
    let expected = Some(Plan::Retry {
        member: ALICE,
        generation: 1,
    });
    assert!(plan(CLOSED, JOIN, active, None, 1000) == expected);
    assert!(plan(CLOSED, JOIN, active, Some(INVITE), 1000) == expected);
    let direct = Membership::Active {
        receipt: DIRECT,
        generation: 1,
    };
    assert!(plan(OPEN, DIRECT, direct, None, 1000) == expected);

    let spare = Invite {
        digest: InviteDigest([2; 32]),
        ..INVITE
    };
    let other_invite = Request {
        method: Method::Invite(spare.digest),
        ..JOIN
    };
    assert!(plan(CLOSED, other_invite, active, Some(spare), 999).is_none());
    assert!(plan(OPEN, DIRECT, active, None, 999).is_none());
    assert!(plan(OPEN, JOIN, direct, Some(INVITE), 999).is_none());
    let refreshed = Request {
        previous_generation: 1,
        ..JOIN
    };
    assert!(plan(CLOSED, refreshed, active, Some(INVITE), 999).is_none());
    let inconsistent = Membership::Active {
        receipt: JOIN,
        generation: 3,
    };
    assert!(plan(CLOSED, JOIN, inconsistent, None, 999).is_none());
}

#[test]
fn neither_the_scope_nor_the_member_can_change_at_the_same_generation() {
    for scope in [OTHER, ARCADE] {
        let wrong_policy = Policy { scope, ..OPEN };
        assert!(plan(wrong_policy, DIRECT, FIRST, None, 999).is_none());
    }
    for member in [
        BOB,
        Member {
            scope: OTHER,
            ..ALICE
        },
        Member {
            scope: ARCADE,
            ..ALICE
        },
    ] {
        let inactive = Membership::Inactive {
            member,
            generation: 0,
        };
        let receipt = Request { member, ..JOIN };
        let active = Membership::Active {
            receipt,
            generation: 1,
        };
        assert!(plan(CLOSED, JOIN, inactive, Some(INVITE), 999).is_none());
        assert!(plan(CLOSED, JOIN, active, Some(INVITE), 999).is_none());
    }
}

#[test]
fn a_proposal_does_not_reserve_the_last_use() {
    let bob = Request {
        member: BOB,
        ..JOIN
    };
    let idle = Membership::Inactive {
        member: BOB,
        generation: 0,
    };
    // Both readers can propose. The adapter must compare again at the write.
    for (request, row) in [(JOIN, FIRST), (bob, idle)] {
        assert!(matches!(
            plan(CLOSED, request, row, Some(INVITE), 999),
            Some(Plan::Commit { .. })
        ));
    }
    assert!(plan(CLOSED, bob, idle, None, 999).is_none());
    assert!(plan(CLOSED, bob, idle, Some(INVITE), 1000).is_none());
}

#[test]
fn leave_fences_the_original_request_even_with_one_use_left() {
    let departed = Membership::Inactive {
        member: ALICE,
        generation: 2,
    };
    assert!(plan(CLOSED, JOIN, departed, Some(INVITE), 999).is_none());
    let rejoin = Request {
        previous_generation: 2,
        ..JOIN
    };
    assert!(
        plan(CLOSED, rejoin, departed, Some(INVITE), 999)
            == Some(Plan::Commit {
                policy: CLOSED,
                receipt: rejoin,
                generation: 3,
                spend: Some(INVITE),
            })
    );
    let active = Membership::Active {
        receipt: rejoin,
        generation: 3,
    };
    assert!(plan(CLOSED, JOIN, active, None, 999).is_none());
}

#[test]
fn generation_cannot_wrap_or_leave_the_member_unable_to_depart() {
    for prior in [-1, i64::MAX - 1, i64::MAX] {
        let request = Request {
            previous_generation: prior,
            ..DIRECT
        };
        let current = Membership::Inactive {
            member: ALICE,
            generation: prior,
        };
        assert!(plan(OPEN, request, current, None, 999).is_none());
    }
    let request = Request {
        previous_generation: i64::MAX - 2,
        ..DIRECT
    };
    let current = Membership::Inactive {
        member: ALICE,
        generation: i64::MAX - 2,
    };
    assert!(
        plan(OPEN, request, current, None, 999)
            == Some(Plan::Commit {
                policy: OPEN,
                receipt: request,
                generation: i64::MAX - 1,
                spend: None,
            })
    );
}

#[test]
fn invalid_scope_or_member_is_denied_even_when_all_rows_agree() {
    fn allowed(origin: &str, community_id: &str, id: &str) -> bool {
        let scope = Scope {
            origin,
            community_id,
        };
        let member = Member { scope, id };
        let policy = Policy { scope, ..OPEN };
        let request = Request { member, ..DIRECT };
        let current = Membership::Inactive {
            member,
            generation: 0,
        };
        plan(policy, request, current, None, 999).is_some()
    }
    assert!(allowed("https://a-1.chat.example", "Retro_1", "member-2"));
    for bad in [
        "http://chat.example",
        "https://CHAT.example",
        "https://chat.example/",
        "https://chat.example:443",
        "https://127.0.0.1",
        "https://a..example",
        "https://-a.example",
        "https://a-.example",
        "https://localhost",
        &format!("https://{}.example", "a".repeat(64)),
        &format!("https://{}test", "abc.".repeat(63)),
    ] {
        assert!(!allowed(bad, "retro", "alice"));
    }
    assert!(!allowed(SCOPE.origin, "retro", "guest"));
    for bad in ["", "a b", "retro/", "\u{00DC}", &"a".repeat(129)] {
        assert!(!allowed(SCOPE.origin, bad, "alice"));
        assert!(!allowed(SCOPE.origin, "retro", bad));
    }
}
