//! Admission to a voice channel.
use super::{
    access::{Access, Policy},
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    valid_id,
    wire::{request, Digest},
    Failure, Reply,
};
use intercord_storage::roles::{self, VoiceSeat};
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

fn voice_seat<'de, D: Deserializer<'de>>(input: D) -> Result<VoiceSeat, D::Error> {
    match String::deserialize(input)?.as_str() {
        "listen" => Ok(VoiceSeat::Listen),
        "publish" => Ok(VoiceSeat::Publish),
        _ => Err(D::Error::custom("invalid voice seat")),
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<VoiceAdmit>()],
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
        let grant = ctx.actor;
        let required = match self.seat {
            VoiceSeat::Listen => roles::VIEW_CHANNEL | roles::CONNECT,
            VoiceSeat::Publish => roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK,
        };
        let config = ctx.store.roles(ctx.session)?;
        let (owner, owner_generation) = ctx.store.ownership_binding(ctx.session)?;
        if owner == grant.member && owner_generation != grant.revision {
            return Ok(Err(Failure::Denied));
        }
        if !config
            .channels
            .iter()
            .any(|entry| entry.id == self.channel && entry.kind == "voice")
        {
            return Ok(Err(Failure::Denied));
        }
        let permissions = roles::voice_permissions(
            &config,
            Some((&grant.member, grant.revision)),
            Some(&owner),
            &self.channel,
            self.seat,
        )
        .map_err(|_| corrupt())?;
        if permissions & required != required {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(()))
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
}
