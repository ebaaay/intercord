//! Admission to a voice channel.
use super::{corrupt, valid_id, wire::Digest, Failure, Reply, Worker};
use intercord_storage::roles::{self, VoiceSeat};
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

fn voice_seat<'de, D: Deserializer<'de>>(input: D) -> Result<VoiceSeat, D::Error> {
    match String::deserialize(input)?.as_str() {
        "listen" => Ok(VoiceSeat::Listen),
        "publish" => Ok(VoiceSeat::Publish),
        _ => Err(D::Error::custom("invalid voice seat")),
    }
}

impl Worker<'_> {
    /// Decide one voice seat in the transaction that proved the exact
    /// active generation and the absence of a timeout. The reply names
    /// that generation so the gateway never combines two snapshots.
    pub(super) fn voice_admit(
        &self,
        VoiceAdmit {
            session,
            channel,
            seat,
        }: VoiceAdmit,
    ) -> Reply {
        if !valid_id(&channel) {
            return Err(Failure::Invalid);
        }
        let (name, required) = match seat {
            roles::VoiceSeat::Listen => ("listen", roles::VIEW_CHANNEL | roles::CONNECT),
            roles::VoiceSeat::Publish => (
                "publish",
                roles::VIEW_CHANNEL | roles::CONNECT | roles::SPEAK,
            ),
        };
        self.authorized(session, |s, grant| {
            let config = self.store.roles(s)?;
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            if owner == grant.member && owner_generation != grant.revision {
                return Ok(Err(Failure::Denied));
            }
            if !config
                .channels
                .iter()
                .any(|entry| entry.id == channel && entry.kind == "voice")
            {
                return Ok(Err(Failure::Denied));
            }
            let permissions = roles::voice_permissions(
                &config,
                Some((&grant.member, grant.revision)),
                Some(&owner),
                &channel,
                seat,
            )
            .map_err(|_| corrupt())?;
            if permissions & required != required {
                return Ok(Err(Failure::Denied));
            }
            Ok(Ok(json!({
                "ok": true,
                "member": grant.member,
                "generation": grant.revision,
                "channel": &channel,
                "seat": name,
                "expires": grant.deadline.expires
            })))
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::worker::wire::Command;

    #[test]
    fn voice_admission_commands_are_strict() {
        let admit = json!({
            "op":"voice_admit","session":"b".repeat(64),"channel":"voice","seat":"publish"
        });
        assert!(matches!(
            serde_json::from_value::<Command>(admit.clone()),
            Ok(Command::VoiceAdmit(VoiceAdmit {
                seat: VoiceSeat::Publish,
                ..
            }))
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
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted invalid voice field {key}"
            );
        }
        for missing in ["session", "channel", "seat"] {
            let mut cmd = admit.clone();
            cmd.as_object_mut().unwrap().remove(missing);
            assert!(
                serde_json::from_value::<Command>(cmd).is_err(),
                "accepted missing voice field {missing}"
            );
        }
        let duplicate = admit.to_string().replacen('{', r#"{"seat":"listen","#, 1);
        assert!(serde_json::from_str::<Command>(&duplicate).is_err());
    }
}
