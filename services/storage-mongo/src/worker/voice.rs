//! Admission to a voice channel, and the review of seats after a change.
use super::{
    access::{Access, Policy},
    corrupt,
    dispatch::{gateway, member, Context, Feature, GatewayCommand, MemberCommand},
    pairwise, rows, valid_id,
    wire::{request, Digest},
    Failure, Reply, MAX_GENERATION,
};
use crate::{classify, run_transaction, Attempt, Store, DEFAULT_TIME};
use intercord_storage::admission::{Member, Membership};
use intercord_storage::roles::{self, Config, VoiceSeat};
use mongodb::{error::Result as MongoResult, sync::ClientSession};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::json;
use std::collections::HashMap;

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

fn voice_seat<'de, D: Deserializer<'de>>(input: D) -> Result<VoiceSeat, D::Error> {
    match String::deserialize(input)?.as_str() {
        "listen" => Ok(VoiceSeat::Listen),
        "publish" => Ok(VoiceSeat::Publish),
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

/// Say for each seat whether it would be admitted now. The gateway ends the
/// others. Every answer comes from one snapshot, taken after the change that the
/// gateway already knows to be committed.
impl GatewayCommand for VoiceReview {
    fn run(self, store: &Store<'_>) -> Reply {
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
        let allowed = run_transaction(&mut session, &deadline, |session| {
            store
                .read(session, "policies", rows::key(store.scope))?
                .ok_or_else(corrupt)?;
            let house = House::read(store, session)?;
            let mut acting = HashMap::new();
            let mut allowed = Vec::with_capacity(self.seats.len());
            for seat in &self.seats {
                let member = seat.member.as_str();
                let now = match acting.get(member) {
                    Some(known) => *known,
                    None => {
                        let found = house.acting_generation(store, session, member)?;
                        acting.insert(member, found);
                        found
                    }
                };
                allowed.push(
                    now == Some(seat.generation)
                        && house.allows((member, seat.generation), &seat.channel, seat.seat)?,
                );
            }
            Ok(allowed)
        })
        .map_err(classify)?;
        Ok(json!({ "ok": true, "allowed": allowed }))
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<VoiceAdmit>(), gateway::<VoiceReview>()],
    collections: &[],
};

/// Listen or publish in one voice channel.
pub(super) struct Seat {
    channel: String,
    seat: VoiceSeat,
}

impl Policy for Seat {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let house = House::read(ctx.store, ctx.session)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        Ok(if house.allows(actor, &self.channel, self.seat)? {
            Ok(())
        } else {
            Err(Failure::Denied)
        })
    }
}

/// The roles, channels and owner that decide about voice seats.
struct House {
    config: Config,
    owner: String,
    owner_generation: i64,
}

impl House {
    fn read(store: &Store<'_>, session: &mut ClientSession) -> MongoResult<Self> {
        let config = store.roles(session)?;
        let (owner, owner_generation) = store.ownership_binding(session)?;
        Ok(Self {
            config,
            owner,
            owner_generation,
        })
    }

    fn acting_generation(
        &self,
        store: &Store<'_>,
        session: &mut ClientSession,
        id: &str,
    ) -> MongoResult<Option<i64>> {
        let member = Member {
            scope: store.scope,
            id,
        };
        let row = store.read(session, "members", rows::member_key(member))?;
        let membership = rows::membership(member, row.as_ref()).map_err(|_| corrupt())?;
        let Membership::Active { generation, .. } = membership else {
            return Ok(None);
        };
        if store.timeout_is_running(session, member, membership)?
            && !roles::exempt_from_timeouts(
                &self.config,
                (id, generation),
                (&self.owner, self.owner_generation),
            )
        {
            return Ok(None);
        }
        Ok(Some(generation))
    }

    /// Whether a member who may act at this generation may have the seat.
    /// Admission and review both ask here, so they cannot disagree.
    fn allows(&self, member: (&str, i64), channel: &str, seat: VoiceSeat) -> MongoResult<bool> {
        let (id, generation) = member;
        if self.owner == id && self.owner_generation != generation {
            return Ok(false);
        }
        if !self
            .config
            .channels
            .iter()
            .any(|entry| entry.id == channel && entry.kind == "voice")
        {
            return Ok(false);
        }
        let required = match seat {
            VoiceSeat::Listen => roles::VIEW_CHANNEL | roles::CONNECT,
            VoiceSeat::Publish => roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK,
        };
        let permissions =
            roles::voice_permissions(&self.config, Some(member), Some(&self.owner), channel, seat)
                .map_err(|_| corrupt())?;
        Ok(permissions & required == required)
    }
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

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        ctx.store.stored_nothing();
        let grant = ctx.actor;
        let name = match input.seat {
            VoiceSeat::Listen => "listen",
            VoiceSeat::Publish => "publish",
        };
        Ok(Ok(json!({
            "ok": true,
            "member": grant.member,
            "generation": grant.revision,
            "channel": &input.channel,
            "seat": name,
            "expires": grant.deadline.expires
        })))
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
            ("seat", json!("speak")),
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

    #[test]
    fn voice_reviews_are_strict() {
        let seat = json!({
            "member":format!("m_{}", "a".repeat(43)),"generation":1,"channel":"voice","seat":"listen"
        });
        let review = |seats: serde_json::Value| json!({"op":"voice_review","seats":seats});
        assert!(accepted(review(json!([seat, seat]))));
        for (key, bad) in [
            ("member", json!(null)),
            ("generation", json!("1")),
            ("generation", json!(1.0)),
            ("channel", json!(1)),
            ("seat", json!("speak")),
            ("session", json!("b".repeat(64))),
        ] {
            let mut bad_seat = seat.clone();
            bad_seat[key] = bad;
            assert!(!accepted(review(json!([bad_seat]))), "accepted {key}");
        }
        for missing in ["member", "generation", "channel", "seat"] {
            let mut bad_seat = seat.clone();
            bad_seat.as_object_mut().unwrap().remove(missing);
            assert!(
                !accepted(review(json!([bad_seat]))),
                "accepted no {missing}"
            );
        }
        assert!(!accepted(review(json!(null))));
    }
}
