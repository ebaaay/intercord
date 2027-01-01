//! What a member answered to the questions of onboarding, and which channels
//! they want in their list.
//!
//! Only that member gets this, and it changes only what their list shows. Every
//! channel in an answer is checked against what the member sees now. The row
//! belongs to one membership: leaving, a kick and a ban delete it, and whoever
//! comes back is asked again. It is not logged, and no receipt outlives it.
//!
//! Joining while onboarding is switched on makes a row that waits for answers.
//! Members from before have none. They are not asked and see every channel, until
//! they answer by themselves.
use super::{
    access::AnyMember,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    onboarding::{asked, channel_ids, unique, Setup, View, ONBOARDING},
    pairwise, rows,
    schema::optional,
    verify::survey::read,
    wire::{request, Digest},
    ClientSession, Document, Failure, MongoResult, Reply, Store, MAX_GENERATION,
};
use crate::valid_discord_id;
use intercord_storage::admission::{Member, Scope};
use mongodb::bson::{doc, from_document, to_document, DateTime};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashSet;

pub(super) const ANSWERS: &str = "onboarding_answers";

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<MyOnboarding>(), member::<OnboardingAnswer>()],
    collections: &[optional(ANSWERS, read::onboarding_answers)],
};

/// What a member decides.
#[derive(Clone, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
struct Wishes {
    /// The numbers of the chosen options.
    options: Vec<i64>,
    /// Channels that the member added to their list or took out of it. This wins
    /// over the channels that everybody starts with and those of the options.
    added: Vec<String>,
    removed: Vec<String>,
    /// Show every channel, whatever the rest says.
    all: bool,
}

/// A row of `onboarding_answers`.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Answers {
    #[serde(rename = "_id")]
    key: Document,
    pub(super) generation: i64,
    /// Zero until the member has answered.
    revision: i64,
    wishes: Wishes,
}

/// For the worker and for `--verify`.
pub(super) fn stored(scope: Scope, row: &Document) -> MongoResult<(String, Answers)> {
    let found: Answers = from_document(row.clone()).map_err(|_| corrupt())?;
    let same = to_document(&found).map_err(|_| corrupt())?.iter().eq(row);
    let id = found
        .key
        .get_str("member")
        .map_err(|_| corrupt())?
        .to_owned();
    let Wishes {
        options,
        added,
        removed,
        ..
    } = &found.wishes;
    let sound = same
        && pairwise(&id)
        && found
            .key
            .iter()
            .eq(&rows::member_key(Member { scope, id: &id }))
        && (1..=MAX_GENERATION).contains(&found.generation)
        && (0..=MAX_GENERATION).contains(&found.revision)
        && (found.revision > 0 || found.wishes == Wishes::default())
        && options.iter().all(|id| *id > 0)
        && unique(options.iter())
        && channel_ids(added)
        && channel_ids(removed)
        && !added.iter().any(|id| removed.contains(id));
    sound.then_some((id, found)).ok_or_else(corrupt)
}

impl Store<'_> {
    /// The answers of this membership. An older worker can leave those of an
    /// earlier one, and they count for nothing.
    fn answers(
        &self,
        session: &mut ClientSession,
        (member, generation): (&str, i64),
    ) -> MongoResult<Option<Answers>> {
        let key = rows::member_key(Member {
            scope: self.scope,
            id: member,
        });
        let Some(row) = self.read(session, ANSWERS, key)? else {
            return Ok(None);
        };
        let (_, found) = stored(self.scope, &row)?;
        Ok(Some(found).filter(|found| found.generation == generation))
    }

    fn write_answers(&self, session: &mut ClientSession, row: &Answers) -> MongoResult<()> {
        self.db
            .collection::<Document>(ANSWERS)
            .replace_one(
                doc! {"_id": &row.key},
                to_document(row).map_err(|_| corrupt())?,
            )
            .upsert(true)
            .session(session)
            .run()?;
        Ok(())
    }

    /// Part of every departure.
    pub(super) fn forget_answers(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
    ) -> MongoResult<()> {
        self.db
            .collection::<Document>(ANSWERS)
            .delete_one(doc! {"_id": rows::member_key(member)})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Part of every admission: ask the new member, if there are questions. What
    /// an older worker left of an earlier membership goes. A row of questions that
    /// cannot be read must not keep anybody out.
    pub(crate) fn ask_newcomer(
        &self,
        session: &mut ClientSession,
        member: Member<'_>,
        generation: i64,
    ) -> MongoResult<()> {
        let row = self.read(session, ONBOARDING, rows::key(self.scope))?;
        let on = row.is_some_and(|row| {
            row.get_document("setup")
                .is_ok_and(|setup| setup.get_bool("enabled") == Ok(true))
        });
        if !on {
            return self.forget_answers(session, member);
        }
        let row = Answers {
            key: rows::member_key(member),
            generation,
            revision: 0,
            wishes: Wishes::default(),
        };
        self.write_answers(session, &row)
    }
}

/// Everything that an answer depends on, as one member sees it.
fn reply(
    (scope, member): (Scope<'_>, &str),
    (setup, revision): (Option<&Setup>, i64),
    view: &View<'_>,
    answers: Option<&Answers>,
) -> Value {
    let wishes = answers
        .map(|found| found.wishes.clone())
        .unwrap_or_default();
    let options = setup.map_or(&[][..], |setup| &setup.questions).iter();
    let chosen: Vec<_> = options
        .flat_map(|question| &question.options)
        .filter(|option| wishes.options.contains(&option.id))
        .collect();
    let listed: HashSet<_> = view.listed.iter().map(|channel| &channel.id).collect();
    let still = |ids: &[String]| view.wire(ids.iter().filter(|id| listed.contains(id)));
    // Without questions or an answer, and on request, everything is shown.
    let list = setup
        .filter(|_| answers.is_some() && !wishes.all)
        .map(|setup| {
            let opened = chosen.iter().flat_map(|option| &option.channels);
            let mut shown: HashSet<_> =
                opened.chain(&setup.defaults).chain(&wishes.added).collect();
            shown.retain(|id| !wishes.removed.contains(id));
            let channels = view.listed.iter().map(|channel| &channel.id);
            view.wire(channels.filter(|id| shown.contains(id)))
        });
    let chosen: Vec<_> = chosen.iter().map(|option| option.id.to_string()).collect();
    json!({
        "guild_id": guild_id(scope), "intercord_id": member, "enabled": setup.is_some(),
        "pending": setup.is_some() && answers.is_some_and(|found| found.revision == 0),
        "onboarding_responses": chosen,
        "added_channel_ids": still(&wishes.added),
        "removed_channel_ids": still(&wishes.removed),
        "show_all_channels": wishes.all,
        "channel_ids": list,
        "revision": answers.map_or(0, |found| found.revision),
        "onboarding_revision": revision,
    })
}

/// The member's own answers, and the channels that their list shows.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MyOnboarding {
    session: Digest,
    guild: String,
}

request!(MyOnboarding, "onboarding_mine", optional: [],
    example: { "session": "b".repeat(64), "guild": "1" });

impl MemberCommand for MyOnboarding {
    type Input = String;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, String), Failure> {
        let known = valid_discord_id(&self.guild);
        known
            .then_some((self.session, self.guild))
            .ok_or(Failure::Invalid)
    }

    fn policy(_: &String) -> AnyMember {
        AnyMember
    }

    fn run(guild: &String, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        answer(ctx, guild, None)
    }
}

/// Everything about it as it should be, in place of what was read.
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OnboardingAnswer {
    session: Digest,
    guild: String,
    /// The revisions of the member's answers and of the questions that were read.
    revision: i64,
    onboarding_revision: i64,
    onboarding_responses: Vec<String>,
    added_channel_ids: Vec<String>,
    removed_channel_ids: Vec<String>,
    show_all_channels: bool,
}

request!(
    OnboardingAnswer,
    "onboarding_answer",
    optional: [],
    example: { "session": "b".repeat(64), "guild": "1", "revision": 0, "onboarding_revision": 1,
        "onboarding_responses": ["1"], "added_channel_ids": ["2"], "removed_channel_ids": ["3"],
        "show_all_channels": false }
);

impl OnboardingAnswer {
    /// What the member asks for, or why not. A channel that they do not see is
    /// as unknown as none, and so is an option that nobody is offered.
    fn wishes(
        &self,
        setup: &Setup,
        view: &View<'_>,
        before: Option<&Answers>,
    ) -> Result<Wishes, Failure> {
        let mut options = Vec::new();
        let mut fits = true;
        for question in &setup.questions {
            let offered = question.options.iter().map(|option| option.id);
            let chosen: Vec<_> = offered
                .filter(|id| self.onboarding_responses.contains(&id.to_string()))
                .collect();
            fits &= !question.single || chosen.len() <= 1;
            fits &= !question.must_be_answered() || !chosen.is_empty();
            options.extend(chosen);
        }
        // Whoever only changes their channels is not held up by a question that
        // came later, or has become required or one for a single answer.
        let answered = before.filter(|found| found.revision > 0);
        let offered = |id: &&i64| {
            let mut all = setup.questions.iter().flat_map(|one| &one.options);
            all.any(|option| option.id == **id)
        };
        let same = answered.is_some_and(|found| {
            let kept = found.wishes.options.iter().filter(offered);
            kept.collect::<HashSet<_>>() == options.iter().collect()
        });
        let added = view.named(&self.added_channel_ids)?;
        let removed = view.named(&self.removed_channel_ids)?;
        if options.len() != self.onboarding_responses.len()
            || !fits && !same
            || added.iter().any(|id| removed.contains(id))
        {
            return Err(Failure::Invalid);
        }
        Ok(Wishes {
            options,
            added,
            removed,
            all: self.show_all_channels,
        })
    }
}

impl MemberCommand for OnboardingAnswer {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    /// It changes only their own list, and the questions must not trap anybody.
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let revisions = [self.revision, self.onboarding_revision];
        if !valid_discord_id(&self.guild)
            || !revisions
                .iter()
                .all(|one| (0..MAX_GENERATION).contains(one))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        answer(ctx, &input.guild, Some(input))
    }
}

fn answer(
    ctx: &mut Context<'_>,
    guild: &str,
    input: Option<&OnboardingAnswer>,
) -> MongoResult<Reply> {
    let (store, actor) = (ctx.store, ctx.actor);
    if guild != guild_id(store.scope) {
        return Ok(Err(Failure::NotFound));
    }
    let config = store.roles(ctx.session)?;
    let own = ctx.roles()?;
    let view = View::new(ctx, &config, &own)?;
    let found = store.onboarding(ctx.session)?;
    let setup = asked(found.as_ref(), &view);
    let of = found.as_ref().map_or(0, |found| found.revision);
    let mut answers = store.answers(ctx.session, (&actor.member, actor.revision))?;
    if let Some(input) = input {
        // Off, or not what the member read. They read again.
        let Some(setup) = setup.as_ref().filter(|_| input.onboarding_revision == of) else {
            return Ok(Err(Failure::Conflict));
        };
        let wishes = match input.wishes(setup, &view, answers.as_ref()) {
            Ok(wishes) => wishes,
            Err(failure) => return Ok(Err(failure)),
        };
        let seen = answers.as_ref().map_or(0, |found| found.revision);
        // A repeat finds what it stored the first time, and changes nothing.
        let done = seen > 0 && answers.as_ref().is_some_and(|found| found.wishes == wishes);
        if !done {
            if input.revision != seen {
                return Ok(Err(Failure::Conflict));
            }
            if let Some(limit) =
                store.spend_reaction(ctx.session, &actor.member, DateTime::now())?
            {
                return Ok(Err(Failure::RateLimited(limit)));
            }
            // A departure writes the same row, so nothing is left behind it.
            store.departure_fence(ctx.session)?;
            let key = rows::member_key(Member {
                scope: store.scope,
                id: &actor.member,
            });
            let row = Answers {
                key,
                generation: actor.revision,
                revision: seen + 1,
                wishes,
            };
            store.write_answers(ctx.session, &row)?;
            answers = Some(row);
        }
    }
    let mine = reply(
        (store.scope, &actor.member),
        (setup.as_ref(), of),
        &view,
        answers.as_ref(),
    );
    Ok(Ok(json!({"ok": true, "responses": mine})))
}
