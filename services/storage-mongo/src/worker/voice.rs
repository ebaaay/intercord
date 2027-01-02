//! Admission to a voice or stage channel, and the review of seats after a change.
use super::{
    access::{Access, Policy},
    corrupt,
    dispatch::{gateway, member, Context, Feature, GatewayCommand, MemberCommand, Worker},
    pairwise, rows, valid_id,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{classify, run_transaction, Attempt, Store, DEFAULT_TIME};
use intercord_storage::admission::{Member, Membership};
use intercord_storage::roles::{self, Config, VoiceSeat};
use mongodb::error::Result as MongoResult;
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::json;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct VoiceAdmit {
    pub session: Digest,
    pub channel: String,
    #[serde(deserialize_with = "voice_seat")]
    pub seat: VoiceSeat,
}

request!(
    VoiceAdmit,
    "voice_admit",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "voice", "seat": "publish" }
);

pub(super) fn voice_seat<'de, D: Deserializer<'de>>(input: D) -> Result<VoiceSeat, D::Error> {
    match String::deserialize(input)?.as_str() {
        "listen" => Ok(VoiceSeat::Listen),
        "publish" => Ok(VoiceSeat::Publish),
        "send" => Ok(VoiceSeat::Send),
        "watch" => Ok(VoiceSeat::Watch),
        "ask" => Ok(VoiceSeat::Ask),
        "speak" => Ok(VoiceSeat::Speak),
        "moderate" => Ok(VoiceSeat::Moderate),
        _ => Err(D::Error::custom("invalid voice seat")),
    }
}

/// The live seats of the gateway, after something changed.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct VoiceReview {
    pub seats: Vec<LiveSeat>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct LiveSeat {
    pub member: String,
    pub generation: i64,
    pub channel: String,
    #[serde(deserialize_with = "voice_seat")]
    pub seat: VoiceSeat,
}

/// The gateway splits a longer list. Each part is one snapshot.
const MAX_REVIEW: usize = 64;

request!(
    VoiceReview,
    "voice_review",
    optional: [],
    example: { "seats": [{
        "member": format!("m_{}", "a".repeat(43)), "generation": 1, "channel": "voice", "seat": "listen"
    }] }
);

impl GatewayCommand for VoiceReview {
    /// The reviewed seats go on after the answer.
    const NEEDS_SETTLED: bool = true;

    fn run(self, _: &Worker<'_>, store: &Store<'_>) -> Reply {
        if !(1..=MAX_REVIEW).contains(&self.seats.len())
            || self.seats.iter().any(|seat| {
                !pairwise(&seat.member)
                    || !valid_id(&seat.channel)
                    || !(1..=MAX_GENERATION).contains(&seat.generation)
            })
        {
            return Err(Failure::Invalid);
        }
        store.stored_nothing();
        let mut session = store.client.start_session().run().map_err(classify)?;
        let deadline = store
            .attempt
            .clone()
            .unwrap_or_else(|| Attempt::within(DEFAULT_TIME));
        let allowed: Vec<bool> = run_transaction(&store.db, &mut session, &deadline, |session| {
            store.read(session, "policies", rows::key(store.scope))?.ok_or_else(corrupt)?;
            let config = store.roles(session)?;
            let (owner, owner_generation) = store.ownership_binding(session)?;
            self.seats.iter().map(|seat| {
                let member = Member { scope: store.scope, id: &seat.member };
                let row = store.read(session, "members", rows::member_key(member))?;
                let membership = rows::membership(member, row.as_ref()).map_err(|_| corrupt())?;
                if !matches!(membership, Membership::Active { generation, .. } if generation == seat.generation) {
                    return Ok(false);
                }
                let actor = (member.id, seat.generation);
                let owner = (owner.as_str(), owner_generation);
                if store.timeout_is_running(session, member, membership)?
                    && !roles::exempt_from_timeouts(&config, actor, owner)
                {
                    return Ok(false);
                }
                permits(&config, owner, actor, &seat.channel, seat.seat)
            }).collect()
        }).map_err(classify)?;
        Ok(json!({"ok": true, "allowed": allowed}))
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<VoiceAdmit>(), gateway::<VoiceReview>()],
    collections: &[],
};

/// One seat in one channel. Camera and screen need the same rights, so the
/// gateway does not say which of them it is about. In a stage, `speak` says
/// nothing about an invitation: the gateway must know that the member has
/// accepted one.
pub(super) struct Seat {
    channel: String,
    seat: VoiceSeat,
}

impl Policy for Seat {
    const ACCESS: Access = Access::Permission;
    /// Whether the channel is a stage.
    type Granted = bool;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<bool, Failure>> {
        let config = ctx.store.roles(ctx.session)?;
        let (owner, generation) = ctx.store.ownership_binding(ctx.session)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        Ok(
            if permits(
                &config,
                (&owner, generation),
                actor,
                &self.channel,
                self.seat,
            )? {
                let mut stages = config.channels.iter().filter(|one| one.kind == "stage");
                Ok(stages.any(|one| one.id == self.channel))
            } else {
                Err(Failure::Denied)
            },
        )
    }
}

pub(super) fn permits(
    config: &Config,
    owner: (&str, i64),
    actor: (&str, i64),
    channel: &str,
    seat: VoiceSeat,
) -> MongoResult<bool> {
    if owner.0 == actor.0 && owner.1 != actor.1 {
        return Ok(false);
    }
    roles::may_sit(config, Some(actor), Some(owner.0), channel, seat).map_err(|_| corrupt())
}

/// Decide one voice seat in the transaction that proved the exact active
/// generation and the absence of a timeout. The reply names that generation so
/// the gateway never combines two snapshots.
impl MemberCommand for VoiceAdmit {
    type Input = Self;
    type Policy = Seat;
    const NEEDS_SETTLED: bool = true;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> Seat {
        Seat {
            channel: input.channel.clone(),
            seat: input.seat,
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, stage: bool) -> MongoResult<Reply> {
        ctx.store.stored_nothing();
        let grant = ctx.actor;
        let name = match input.seat {
            VoiceSeat::Listen => "listen",
            VoiceSeat::Publish => "publish",
            VoiceSeat::Send => "send",
            VoiceSeat::Watch => "watch",
            VoiceSeat::Ask => "ask",
            VoiceSeat::Speak => "speak",
            VoiceSeat::Moderate => "moderate",
        };
        let mut reply = json!({
            "ok": true,
            "member": grant.member,
            "generation": grant.revision,
            "channel": &input.channel,
            "seat": name,
            "expires": grant.deadline.expires
        });
        // Only the gateway knows who may speak there, so it must know the kind.
        if stage {
            reply["stage"] = json!(true);
        }
        Ok(Ok(reply))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::testing::{accepted, parse};

    #[test]
    fn voice_admission_commands_are_strict() {
        let admit = json!({
            "op":"voice_admit","session":"b".repeat(64),"channel":"voice","seat":"publish"
        });
        assert!(matches!(
            parse::<VoiceAdmit>(admit.clone()),
            Some(VoiceAdmit {
                seat: VoiceSeat::Publish,
                ..
            })
        ));
        for (key, bad) in [
            ("session", json!("A".repeat(64))),
            ("channel", json!(null)),
            ("channel", json!(1)),
            ("seat", json!(null)),
            ("seat", json!("Publish")),
            ("seat", json!("stage")),
            ("seat", json!("camera")),
            ("source", json!("camera")),
            ("seat", json!({"publish":null})),
            ("generation", json!(1)),
        ] {
            let mut cmd = admit.clone();
            cmd[key] = bad;
            assert!(!accepted(cmd), "accepted invalid voice field {key}");
        }
        for missing in ["session", "channel", "seat"] {
            let mut cmd = admit.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(!accepted(cmd), "accepted missing voice field {missing}");
        }
        let duplicate = admit.to_string().replacen('{', r#"{"seat":"listen","#, 1);
        assert!(!accepted(&duplicate));
    }
}
