//! Stage channels: who may have them, and what the old list of channels does
//! with them. The seats in one are in `voice.rs`, and their rights in
//! `intercord_storage::roles::seat_rights`. Who has raised a hand, who is invited
//! and who has accepted is known only to the gateway.
use super::{
    access::{Access, Policy},
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    voice::{permits, voice_seat},
    wire::{request, Digest},
    wire_ids::{person, scoped_id},
    ClientSession, Failure, MongoResult, Reply, Store,
};
use crate::valid_discord_id;
use intercord_storage::roles::{Channel, Config, VoiceSeat};
use serde::{Deserialize, Deserializer};
use serde_json::json;

pub(super) const STEP: &str = "stages";

/// Whether a whole new list of channels adds, removes or retypes a stage. The
/// clients that send one never saw the stages, so they would delete them all.
pub(super) fn differ(before: &Config, after: &Config) -> bool {
    let stage = |channel: &&Channel| channel.kind == "stage";
    let lost = |one: &Config, other: &Config| {
        let mut stages = one.channels.iter().filter(stage);
        stages.any(|old| {
            !other
                .channels
                .iter()
                .filter(stage)
                .any(|new| new.id == old.id)
        })
    };
    lost(before, after) || lost(after, before)
}

/// What a member wants to do in a stage, with the numbers of Discord's route.
/// The gateway gets its own IDs of the channel and of both members back, from
/// the transaction that checked the right.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct StageState {
    session: Digest,
    guild: String,
    channel: String,
    /// Somebody else, or null for the member.
    #[serde(deserialize_with = "nullable")]
    user: Option<String>,
    /// The seat whose rights this takes.
    #[serde(deserialize_with = "voice_seat")]
    seat: VoiceSeat,
}

request!(
    StageState,
    "stage_state",
    optional: [],
    example: { "session": "b".repeat(64), "guild": "1", "channel": "2", "user": "3", "seat": "moderate" }
);

fn nullable<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    Option::deserialize(input)
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<StageState>()],
    collections: &[],
};

pub(super) struct InStage {
    guild: String,
    channel: String,
    seat: VoiceSeat,
}

impl Policy for InStage {
    const ACCESS: Access = Access::Permission;
    type Granted = String;

    /// A hidden channel answers as one that does not exist.
    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<String, Failure>> {
        let scope = ctx.store.scope;
        if self.guild != guild_id(scope) {
            return Ok(Err(Failure::NotFound));
        }
        let config = ctx.store.roles(ctx.session)?;
        let (owner, generation) = ctx.store.ownership_binding(ctx.session)?;
        let mut stages = config.channels.iter().filter(|one| one.kind == "stage");
        let Some(stage) = stages.find(|one| scoped_id(scope, "channel", &one.id) == self.channel)
        else {
            return Ok(Err(Failure::Denied));
        };
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        let may = permits(&config, (&owner, generation), actor, &stage.id, self.seat)?;
        Ok(may.then(|| stage.id.clone()).ok_or(Failure::Denied))
    }
}

impl MemberCommand for StageState {
    type Input = Self;
    type Policy = InStage;
    /// Somebody may speak after the answer.
    const NEEDS_SETTLED: bool = true;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let numbers = [Some(&self.guild), Some(&self.channel), self.user.as_ref()];
        if !numbers.into_iter().flatten().all(|id| valid_discord_id(id)) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> InStage {
        InStage {
            guild: input.guild.clone(),
            channel: input.channel.clone(),
            seat: input.seat,
        }
    }

    fn run(input: &Self, ctx: &mut Context<'_>, stage: String) -> MongoResult<Reply> {
        ctx.store.stored_nothing();
        let target = match &input.user {
            None => None,
            Some(user) => {
                let scope = ctx.store.scope;
                let people = ctx.store.active_people(ctx.session)?;
                let mut wanted = people.into_iter().filter(|one| {
                    person(scope, &one.id, one.discord_id.clone(), None)["id"] == user.as_str()
                });
                let Some(one) = wanted.next() else {
                    return Ok(Err(Failure::NotFound));
                };
                Some(json!({"member": one.id, "generation": one.generation}))
            }
        };
        Ok(Ok(json!({
            "ok": true,
            "member": ctx.actor.member,
            "generation": ctx.actor.revision,
            "channel": stage,
            "target": target
        })))
    }
}

impl Store<'_> {
    /// For `ping`: whether the operator has run the step.
    pub(super) fn offers_stages(&self) -> bool {
        let ready =
            |session: &mut ClientSession| -> MongoResult<bool> { self.has_step(session, STEP) };
        let session = self.client.start_session().run();
        session.is_ok_and(|mut session| ready(&mut session).unwrap_or(false))
    }
}
