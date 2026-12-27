//! The timeout and kick commands. `moderation.rs` holds the rules and writes.
use super::{
    access::{ActOnMember, Moderator, Moderators},
    dispatch::{member, After, Context, Feature, MemberCommand},
    moderation, pairwise, rows,
    schema::collection,
    valid_id,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use intercord_storage::{moderation::valid_reason, roles::MemberAction};
use mongodb::error::Result as MongoResult;
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::json;

/// A missing reason means none was given. A present one, also `null`, must be
/// valid text.
pub(super) fn reason<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    let text = String::deserialize(input)?;
    if valid_reason(&text) {
        Ok(Some(text))
    } else {
        Err(D::Error::custom("invalid reason"))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ApplyTimeout {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    pub duration_seconds: i64,
    #[serde(default, deserialize_with = "reason")]
    pub reason: Option<String>,
    pub request_id: String,
}

request!(
    ApplyTimeout,
    "apply_timeout",
    optional: ["reason"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target_generation": 1, "duration_seconds": 60, "reason": "spam", "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Kick {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    #[serde(default, deserialize_with = "reason")]
    pub reason: Option<String>,
    pub request_id: String,
}

request!(
    Kick,
    "kick",
    optional: ["reason"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target_generation": 1, "reason": "spam", "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RemoveTimeout {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    #[serde(default, deserialize_with = "reason")]
    pub reason: Option<String>,
    pub request_id: String,
}

request!(
    RemoveTimeout,
    "remove_timeout",
    optional: ["reason"],
    example: { "session": "b".repeat(64), "target": "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "target_generation": 1, "reason": "appealed", "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Timeouts {
    pub session: Digest,
}

request!(
    Timeouts,
    "timeouts",
    optional: [],
    example: { "session": "b".repeat(64) }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ApplyTimeout>(),
        member::<RemoveTimeout>(),
        member::<Kick>(),
        member::<Timeouts>(),
    ],
    collections: &[collection("member_timeouts")],
};

impl MemberCommand for ApplyTimeout {
    type Input = Self;
    type Policy = ActOnMember;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target)
            || !(1..=MAX_GENERATION).contains(&self.target_generation)
            || !(1..=rows::MAX_TIMEOUT_SECONDS).contains(&self.duration_seconds)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ActOnMember {
        ActOnMember {
            action: MemberAction::TimeOut,
            target: input.target.clone(),
            target_generation: Some(input.target_generation),
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, moderator: Moderator) -> MongoResult<Reply> {
        let outcome = ctx.store.apply_timeout_in_transaction(
            ctx.session,
            &moderator,
            &moderation::ActionRequest {
                actor: &ctx.actor.member,
                actor_generation: ctx.actor.revision,
                target: &input.target,
                target_generation: Some(input.target_generation),
                reason: input.reason.as_deref(),
                request_id: &input.request_id,
            },
            input.duration_seconds,
        )?;
        Ok(match outcome {
            moderation::TimeoutOutcome::Committed {
                until,
                revision,
                retry,
                active_generation,
            } => {
                if active_generation {
                    // Other workers reject stale grants from durable state on
                    // the target's next authorized operation. Locally, retire
                    // the affected exact-generation sessions as soon as an
                    // active timeout is observed, including when this worker
                    // lost an exact retry race to another worker. A retry for
                    // an older generation must not retire a newer active one.
                    ctx.after = After::EndGeneration(input.target.clone(), input.target_generation);
                }
                Ok(json!({
                    "ok": true,
                    "member": &input.target,
                    "generation": input.target_generation,
                    "until": until,
                    "revision": revision,
                    "retry": retry
                }))
            }
            moderation::TimeoutOutcome::Denied => Err(Failure::Denied),
            moderation::TimeoutOutcome::Conflict => Err(Failure::Conflict),
        })
    }
}

impl MemberCommand for RemoveTimeout {
    type Input = Self;
    type Policy = ActOnMember;
    /// The command writes the counter that role changes, kicks and timeouts write
    /// too, before it looks for the timeout. So it waits for an open commit, also
    /// when it then answers that there is nothing to end.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target)
            || !(1..=MAX_GENERATION).contains(&self.target_generation)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ActOnMember {
        ActOnMember {
            action: MemberAction::TimeOut,
            target: input.target.clone(),
            target_generation: Some(input.target_generation),
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, moderator: Moderator) -> MongoResult<Reply> {
        let outcome = ctx.store.remove_timeout_in_transaction(
            ctx.session,
            &moderator,
            &moderation::ActionRequest {
                actor: &ctx.actor.member,
                actor_generation: ctx.actor.revision,
                target: &input.target,
                target_generation: Some(input.target_generation),
                reason: input.reason.as_deref(),
                request_id: &input.request_id,
            },
        )?;
        Ok(match outcome {
            moderation::ActionOutcome::Committed { revision, retry } => Ok(json!({
                "ok": true,
                "member": &input.target,
                "generation": input.target_generation,
                "revision": revision,
                "retry": retry
            })),
            moderation::ActionOutcome::Denied => Err(Failure::Denied),
            moderation::ActionOutcome::Conflict => Err(Failure::Conflict),
        })
    }
}

impl MemberCommand for Kick {
    type Input = Self;
    type Policy = ActOnMember;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !pairwise(&self.target)
            || !(1..=MAX_GENERATION).contains(&self.target_generation)
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> ActOnMember {
        ActOnMember {
            action: MemberAction::Kick,
            target: input.target.clone(),
            target_generation: Some(input.target_generation),
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, moderator: Moderator) -> MongoResult<Reply> {
        let outcome = ctx.store.kick_in_transaction(
            ctx.session,
            &moderator,
            &moderation::ActionRequest {
                actor: &ctx.actor.member,
                actor_generation: ctx.actor.revision,
                target: &input.target,
                target_generation: Some(input.target_generation),
                reason: input.reason.as_deref(),
                request_id: &input.request_id,
            },
        )?;
        Ok(match outcome {
            moderation::ActionOutcome::Committed { revision, retry } => {
                // The kicked generation can never become active again, so an
                // exact retry may also retire it here. Other workers reject it
                // from durable state. A newer generation keeps its sessions.
                ctx.after = After::EndGeneration(input.target.clone(), input.target_generation);
                Ok(json!({
                    "ok": true,
                    "member": &input.target,
                    "generation": input.target_generation,
                    "revision": revision,
                    "retry": retry
                }))
            }
            moderation::ActionOutcome::Denied => Err(Failure::Denied),
            moderation::ActionOutcome::Conflict => Err(Failure::Conflict),
        })
    }
}

impl MemberCommand for Timeouts {
    type Input = Self;
    type Policy = Moderators;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> Moderators {
        Moderators
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        Ok(Ok(ctx.store.observe_timeouts(ctx.session)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::attempt::Attempt;
    use crate::worker::{
        dispatch::offline,
        wire::{
            serve,
            testing::{accepted, parse},
        },
    };
    use serde_json::Value;
    use std::io::Read;

    #[test]
    fn kick_commands_are_strict() {
        let kick = json!({
            "op":"kick","session":"b".repeat(64),
            "target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
            "target_generation":1,"request_id":"req-1"
        });
        assert!(matches!(
            parse::<Kick>(kick.clone()),
            Some(Kick {
                target_generation: 1,
                ..
            })
        ));
        for (key, bad) in [
            ("target", json!(1)),
            ("target_generation", json!("1")),
            ("target_generation", json!(1.5)),
            ("request_id", json!(null)),
            ("session", json!("A".repeat(64))),
            ("extra", json!(true)),
        ] {
            let mut cmd = kick.clone();
            cmd[key] = bad;
            assert!(!accepted(cmd), "accepted invalid kick field {key}");
        }
        for missing in ["session", "target", "target_generation", "request_id"] {
            let mut cmd = kick.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(!accepted(cmd), "accepted missing kick field {missing}");
        }
        let duplicate = kick
            .to_string()
            .replacen('{', r#"{"request_id":"req-2","#, 1);
        assert!(!accepted(&duplicate));
    }

    #[test]
    fn a_reason_is_optional_and_follows_the_rule_it_shares_with_the_gateway() {
        let cases: Value = serde_json::from_str(include_str!(
            "../../../storage/fixtures/moderation-reasons.json"
        ))
        .unwrap();
        for (list, expected, least) in [("accepted", true, 8), ("refused", false, 23)] {
            let cases = cases[list].as_array().unwrap();
            assert!(cases.len() >= least);
            for case in cases {
                let repeat = case["repeat"].as_u64().unwrap_or(1) as usize;
                let text = case["text"].as_str().unwrap().repeat(repeat);
                for command in FEATURE
                    .commands
                    .iter()
                    .filter(|command| command.optional == ["reason"])
                {
                    let mut request = (command.example)();
                    request["reason"] = json!(text);
                    assert_eq!(accepted(request), expected, "{} {case}", command.op);
                }
            }
        }
        let with_reason = FEATURE
            .commands
            .iter()
            .filter(|command| command.optional == ["reason"]);
        for command in with_reason.clone() {
            for bad in [json!(null), json!(1), json!(["x"])] {
                let mut request = (command.example)();
                request["reason"] = bad;
                assert!(!accepted(request), "{}", command.op);
            }
        }
        assert_eq!(
            with_reason.map(|command| command.op).collect::<Vec<_>>(),
            ["apply_timeout", "remove_timeout", "kick"]
        );
    }

    #[test]
    fn duplicate_timeout_fields_are_rejected_before_the_handler() {
        for payload in [
            format!(
                r#"{{"op":"timeouts","session":"{}","session":"{}"}}"#,
                "b".repeat(64),
                "b".repeat(64)
            ),
            format!(
                r#"{{"op":"apply_timeout","session":"{}","target":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","target_generation":1,"duration_seconds":60,"request_id":"req-1","request_id":"req-2"}}"#,
                "b".repeat(64)
            ),
        ] {
            let mut bytes = (payload.len() as u32).to_be_bytes().to_vec();
            bytes.extend(payload.as_bytes());
            let mut replies = vec![];
            offline(|worker| {
                serve(bytes.as_slice(), &mut replies, |within, op, body| {
                    worker.dispatch(&Attempt::within(within), op, body)
                })
                .unwrap();
            });
            let mut input = replies.as_slice();
            let mut header = [0; 4];
            input.read_exact(&mut header).unwrap();
            let (frame, tail) = input.split_at(u32::from_be_bytes(header) as usize);
            assert_eq!(
                serde_json::from_slice::<Value>(frame).unwrap(),
                json!({"ok": false, "error": "invalid"})
            );
            assert!(tail.is_empty());
        }
    }
}
