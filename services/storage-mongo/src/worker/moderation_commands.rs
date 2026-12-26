//! The timeout and kick commands. `moderation.rs` holds the rules and writes.
use super::{
    moderation, pairwise, rows, valid_id, wire::Digest, Failure, Reply, Worker, MAX_GENERATION,
};
use serde::Deserialize;
use serde_json::json;
use std::cell::Cell;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ApplyTimeout {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    pub duration_seconds: i64,
    pub request_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Kick {
    pub session: Digest,
    pub target: String,
    pub target_generation: i64,
    pub request_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Timeouts {
    pub session: Digest,
}

impl Worker<'_> {
    pub(super) fn apply_timeout(
        &mut self,
        ApplyTimeout {
            session,
            target,
            target_generation,
            duration_seconds,
            request_id,
        }: ApplyTimeout,
    ) -> Reply {
        if !pairwise(&target)
            || !(1..=MAX_GENERATION).contains(&target_generation)
            || !(1..=rows::MAX_TIMEOUT_SECONDS).contains(&duration_seconds)
            || !valid_id(&request_id)
        {
            return Err(Failure::Invalid);
        }
        let active_timeout = Cell::new(false);
        let reply = self.authorized(session, |session, grant| {
            let outcome = self.store.apply_timeout_in_transaction(
                session,
                &grant.member,
                grant.revision,
                &target,
                target_generation,
                duration_seconds,
                &request_id,
            )?;
            Ok(match outcome {
                moderation::TimeoutOutcome::Committed {
                    until,
                    revision,
                    retry,
                    active_generation,
                } => {
                    active_timeout.set(active_generation);
                    Ok(json!({
                        "ok": true,
                        "member": &target,
                        "generation": target_generation,
                        "until": until,
                        "revision": revision,
                        "retry": retry
                    }))
                }
                moderation::TimeoutOutcome::Denied => Err(Failure::Denied),
                moderation::TimeoutOutcome::Conflict => Err(Failure::Conflict),
            })
        })?;
        if active_timeout.get() {
            // Other workers reject stale grants from durable state on
            // the target's next authorized operation. Locally, retire
            // the affected exact-generation sessions as soon as an
            // active timeout is observed, including when this worker
            // lost an exact retry race to another worker. A retry for
            // an older generation must not retire a newer active one.
            self.grants
                .retain(|_, grant| grant.member != target || grant.revision != target_generation);
        }
        Ok(reply)
    }

    pub(super) fn kick(
        &mut self,
        Kick {
            session,
            target,
            target_generation,
            request_id,
        }: Kick,
    ) -> Reply {
        if !pairwise(&target)
            || !(1..=MAX_GENERATION).contains(&target_generation)
            || !valid_id(&request_id)
        {
            return Err(Failure::Invalid);
        }
        let reply = self.authorized(session, |session, grant| {
            let outcome = self.store.kick_in_transaction(
                session,
                &grant.member,
                grant.revision,
                &target,
                target_generation,
                &request_id,
            )?;
            Ok(match outcome {
                moderation::KickOutcome::Committed { revision, retry } => Ok(json!({
                    "ok": true,
                    "member": &target,
                    "generation": target_generation,
                    "revision": revision,
                    "retry": retry
                })),
                moderation::KickOutcome::Denied => Err(Failure::Denied),
                moderation::KickOutcome::Conflict => Err(Failure::Conflict),
            })
        })?;
        // The kicked generation can never become active again, so an
        // exact retry may also retire it here. Other workers reject it
        // from durable state. A newer generation keeps its sessions.
        self.grants
            .retain(|_, grant| grant.member != target || grant.revision != target_generation);
        Ok(reply)
    }

    pub(super) fn timeouts(&self, Timeouts { session }: Timeouts) -> Reply {
        self.authorized(session, |session, grant| {
            Ok(
                match self
                    .store
                    .observe_timeouts(session, &grant.member, grant.revision)?
                {
                    Some(value) => Ok(value),
                    None => Err(Failure::Denied),
                },
            )
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::{serve, Command};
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
            serde_json::from_value::<Command>(kick.clone()),
            Ok(Command::Kick(Kick {
                target_generation: 1,
                ..
            }))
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
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid kick field {key}"
            );
        }
        for missing in ["session", "target", "target_generation", "request_id"] {
            let mut cmd = kick.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted missing kick field {missing}"
            );
        }
        let duplicate = kick
            .to_string()
            .replacen('{', r#"{"request_id":"req-2","#, 1);
        assert!(serde_json::from_str::<Command>(&duplicate).is_err());
    }

    #[test]
    fn duplicate_timeout_fields_are_rejected_before_dispatch() {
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
            serve(bytes.as_slice(), &mut replies, |_| unreachable!()).unwrap();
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
