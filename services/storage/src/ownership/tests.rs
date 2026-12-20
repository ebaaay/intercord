use super::*;
use crate::admission::{InviteDigest, Method, Request as Join, Scope};

const RETRO: Scope = Scope {
    origin: "https://chat.example",
    community_id: "retro",
};
const ARCADE: Scope = Scope {
    community_id: "arcade",
    ..RETRO
};
const OTHER: Scope = Scope {
    origin: "https://other.example",
    ..RETRO
};

const fn member(scope: Scope<'static>, id: &'static str) -> Member<'static> {
    Member { scope, id }
}

const fn owner(member: Member, generation: i64, revision: i64) -> Owner {
    Owner {
        member,
        generation,
        revision,
    }
}

const ALICE: Member = member(RETRO, "alice");
const BOB: Member = member(RETRO, "bob");
const CAROL: Member = member(RETRO, "carol");
const INITIAL: Owner = owner(ALICE, 1, 7);

fn give<'a>(original: Owner<'a>, target: Member<'a>, generation: i64) -> Request<'a> {
    Request {
        actor: original.member,
        actor_generation: original.generation,
        expected_revision: original.revision,
        target,
        target_generation: generation,
    }
}

fn active(member: Member, generation: i64) -> Membership {
    Membership::Active {
        receipt: Join {
            member,
            previous_generation: generation.saturating_sub(1),
            method: Method::Direct,
        },
        generation,
    }
}

fn consent(request: Request) -> Consent {
    Consent {
        target: request.target,
        target_generation: request.target_generation,
        revision: request.expected_revision,
    }
}

// Supply matching authoritative rows, even for deliberately malformed inputs.
fn propose<'a>(current: Owner<'a>, request: Request<'a>) -> Option<Plan<'a>> {
    plan_transfer(
        current,
        request,
        active(request.actor, request.actor_generation),
        active(request.target, request.target_generation),
        Some(consent(request)),
    )
}

// Model one serialized compare-and-swap. This is not a database or a lock.
fn apply<'a>(
    current: &mut Owner<'a>,
    plan: Plan<'a>,
    actor: Membership,
    target: Membership,
) -> bool {
    let matches = |row, expected: Owner| {
        matches!(row, Membership::Active { receipt, generation }
        if receipt.member == expected.member && generation == expected.generation)
    };
    if *current != plan.before || !matches(actor, plan.before) || !matches(target, plan.after) {
        return false;
    }
    *current = plan.after;
    true
}

#[test]
fn only_the_new_owner_can_transfer_again() {
    let plan = propose(INITIAL, give(INITIAL, BOB, 3)).unwrap();
    assert!(plan.before == INITIAL);
    assert!(plan.after == owner(BOB, 3, 8));
    assert!(propose(plan.after, give(plan.after, CAROL, 1)).is_some());
    assert!(propose(plan.after, give(owner(ALICE, 1, 8), CAROL, 1)).is_none());
    for id in ["admin", "operator"] {
        let other = owner(member(RETRO, id), 3, 8);
        assert!(propose(plan.after, give(other, CAROL, 1)).is_none());
    }
}

#[test]
fn consent_is_exact_and_bound_to_the_live_target_generation() {
    let request = give(INITIAL, BOB, 3);
    let target = active(BOB, 3);
    let expected = Consent {
        target: BOB,
        target_generation: 3,
        revision: 7,
    };
    assert!(plan_consent(INITIAL, BOB, 3, 7, target) == Some(expected));
    assert!(plan_consent(INITIAL, BOB, 4, 7, target).is_none());
    assert!(plan_consent(INITIAL, BOB, 3, 6, target).is_none());
    assert!(plan_consent(INITIAL, ALICE, 1, 7, active(ALICE, 1)).is_none());
    assert!(plan_consent(INITIAL, BOB, 3, 7, active(BOB, 4)).is_none());

    let actor = active(ALICE, 1);
    assert!(plan_transfer(INITIAL, request, actor, target, None).is_none());
    for wrong in [
        Consent {
            target: CAROL,
            ..expected
        },
        Consent {
            target_generation: 4,
            ..expected
        },
        Consent {
            revision: 6,
            ..expected
        },
    ] {
        assert!(plan_transfer(INITIAL, request, actor, target, Some(wrong)).is_none());
    }
    assert!(plan_transfer(INITIAL, request, actor, target, Some(expected)).is_some());
}

#[test]
fn identical_local_ids_do_not_link_communities_or_hosts() {
    let plan = propose(INITIAL, give(INITIAL, BOB, 3)).unwrap();
    for scope in [ARCADE, OTHER] {
        let alice = member(scope, "alice");
        let bob = member(scope, "bob");
        let initial = owner(alice, 1, 7);
        let mut row = initial;
        assert!(!apply(&mut row, plan, active(ALICE, 1), active(BOB, 3)));
        assert!(row == initial);
        assert!(propose(row, give(initial, bob, 3)).is_some());
        assert!(propose(row, give(INITIAL, bob, 3)).is_none());
        assert!(propose(row, give(initial, BOB, 3)).is_none());
    }
}

#[test]
fn both_active_rows_must_still_match_the_original_decision() {
    let request = give(INITIAL, BOB, 3);
    let plan = propose(INITIAL, request).unwrap();
    let alice = active(ALICE, 1);
    let bob = active(BOB, 3);
    // An active member need not have joined by the same method as the owner.
    let invited = Membership::Active {
        generation: 3,
        receipt: Join {
            member: BOB,
            previous_generation: 2,
            method: Method::Invite(InviteDigest([7; 32])),
        },
    };
    assert!(plan_transfer(INITIAL, request, alice, invited, Some(consent(request))) == Some(plan));
    for (who, generation) in [(ALICE, 1), (BOB, 3)] {
        let rows = |wrong| {
            if who == ALICE {
                (wrong, bob)
            } else {
                (alice, wrong)
            }
        };
        for wrong in [
            Membership::Inactive {
                member: who,
                generation,
            },
            active(who, generation + 2),
            active(CAROL, generation),
            active(member(ARCADE, who.id), generation),
            active(member(OTHER, who.id), generation),
        ] {
            let (actor, target) = rows(wrong);
            assert!(
                plan_transfer(INITIAL, request, actor, target, Some(consent(request))).is_none()
            );
            let mut row = INITIAL;
            assert!(!apply(&mut row, plan, actor, target));
            assert!(row == INITIAL);
        }
        // An active row cannot be its own admission predecessor.
        let (actor, target) = rows(Membership::Active {
            generation,
            receipt: Join {
                member: who,
                previous_generation: generation,
                method: Method::Direct,
            },
        });
        assert!(plan_transfer(INITIAL, request, actor, target, Some(consent(request))).is_none());
    }
    // A rejoin does not silently restore ownership.
    assert!(propose(INITIAL, give(owner(ALICE, 3, 7), BOB, 3)).is_none());
}

#[test]
fn competing_transfers_cannot_both_commit_or_survive_a_round_trip() {
    let request = give(INITIAL, BOB, 3);
    let to_bob = propose(INITIAL, request).unwrap();
    let to_carol = propose(INITIAL, give(INITIAL, CAROL, 3)).unwrap();
    for (first, second) in [(to_bob, to_carol), (to_carol, to_bob)] {
        let mut row = INITIAL;
        let alice = active(ALICE, 1);
        let successor = active(first.after.member, 3);
        let other = active(second.after.member, 3);
        assert!(apply(&mut row, first, alice, successor));
        assert!(!apply(&mut row, second, alice, other));
        let back = propose(row, give(row, ALICE, 1)).unwrap();
        assert!(apply(&mut row, back, successor, alice));
        assert!(row == owner(ALICE, 1, 9));
        assert!(!apply(&mut row, second, alice, other));
        assert!(propose(row, request).is_none());
        assert!(propose(row, give(row, BOB, 3)).is_some());
    }
}

#[test]
fn invalid_identities_fail_even_when_rows_agree() {
    assert!(propose(INITIAL, give(INITIAL, ALICE, 1)).is_none());
    for id in ["", "guest", "bad/id"] {
        let bad = owner(member(RETRO, id), 1, 7);
        assert!(propose(bad, give(bad, BOB, 3)).is_none());
        assert!(propose(INITIAL, give(INITIAL, bad.member, 3)).is_none());
    }
    let bad_origin = Scope {
        origin: "http://chat.example",
        ..RETRO
    };
    let bad_id = Scope {
        community_id: "a/b",
        ..RETRO
    };
    for scope in [bad_origin, bad_id] {
        let bad = owner(member(scope, "alice"), 1, 7);
        assert!(propose(bad, give(bad, member(scope, "bob"), 3)).is_none());
    }
}

#[test]
fn membership_generations_and_ownership_revisions_have_separate_limits() {
    for generation in [i64::MIN, -1, 0, i64::MAX] {
        let bad = owner(ALICE, generation, 7);
        assert!(propose(bad, give(bad, BOB, 3)).is_none());
        assert!(propose(INITIAL, give(INITIAL, BOB, generation)).is_none());
    }
    for revision in [-1, i64::MAX] {
        let bad = owner(ALICE, 1, revision);
        assert!(propose(bad, give(bad, BOB, 3)).is_none());
    }
    let first = owner(ALICE, 1, 0);
    assert!(propose(first, give(first, BOB, 1)).is_some());
    assert!(propose(first, give(INITIAL, BOB, 1)).is_none());
    let limit = owner(ALICE, 1, i64::MAX - 1);
    let last = propose(limit, give(limit, BOB, i64::MAX - 1)).unwrap();
    assert!(last.after == owner(BOB, i64::MAX - 1, i64::MAX));
}
