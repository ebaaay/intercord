//! Compare the rows with each other, once all have been read.
use super::{
    Asked, Change, Details, EventChange, ForumWrite, Hash, IconChange, Logged, MemberStep,
    Moderated, Name, Person, State, Survey, TimeoutStep, Upload, Votes, NEWEST_MESSAGES, NO_ROW,
    UNREADABLE,
};
use crate::worker::{
    attachment,
    attachment_dimensions::DIMENSIONS,
    bots::{BOTS, GENERATION, MAX_BOTS, TOKENS},
    change_request,
    community_icon::{BANNER, ICON},
    custom_emoji::MAX_OF_A_KIND,
    init::Refusal,
    mentions::MENTIONS,
    message_embeds::EMBEDS,
    message_stickers::SENT,
    onboarding::ONBOARDING,
    onboarding_answers::ANSWERS,
    pins::MAX_PINS,
    polls::{POLLS, VOTES},
    scheduled_events::MAX_EVENTS,
    search_index,
    sign_ins::SIGN_INS,
    stickers::{MOST, STICKERS},
    thread_archive::AutoArchive,
    thread_members::{MAX_IN_THREAD, MEMBERS},
    upgrade,
    webhooks::{Version, MAX_WEBHOOKS, WEBHOOKS},
    MAX_MEMBERS,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::{
    admission::Scope,
    roles::{self, Channel, Config, Overwrite, Role},
};
use mongodb::{bson::DateTime, error::Result as MongoResult};
use std::{
    collections::{hash_map::Entry, BTreeMap, HashMap, HashSet},
    io,
};

/// The collection that is damaged, and how.
type Problem = (&'static str, &'static str);

const LAST_ICON: &str = "not the picture of the last change, so changed by hand or lost";
const LAST_ROLE_ICON: &str =
    "not the icon of the last change, so changed by hand, lost or removed \
    with its role";
const OTHER_ROLE_ICON: &str = "a replaced role icon that no change set";
const LAST_SAVE: &str = "values that differ from the last save, so changed by hand or damaged";
const NOT_DESCRIBED: &str = "changes that the audit history does not describe, so roles and \
    channels were not compared with it";
const NO_TOMBSTONE: &str = "older data, removed channels without a record of it";
const OTHER_ICON: &str = "a replaced picture that no change set";
const OTHER_BANNER: &str = "a replaced banner that no change set";

fn icons_set(changes: &[IconChange]) -> HashSet<&Option<String>> {
    changes.iter().map(|(_, [_, to])| to).collect()
}

impl Survey<'_> {
    pub(in crate::worker) fn compare(&mut self) {
        for (collection, what) in self.older_data() {
            self.note(collection, what);
        }
        for (collection, what) in self.set_by_hand().into_iter().chain(self.other_icon()) {
            self.note(collection, what);
        }
        for (collection, what) in self.other_role_icons() {
            self.note(collection, what);
        }
        for _ in self.single_changes()..self.role_changes.len() {
            self.note("role_config", NOT_DESCRIBED);
        }
        // Lost rows look the same, but the worker refuses to start either way.
        let upgraded = upgrade::complete(&self.upgrades);
        if !upgraded {
            self.unchecked(
                "upgrades",
                "what --upgrade changes, because it has not finished",
            );
        }
        let (problems, notes) = self.open_files();
        self.add(problems);
        for (collection, what) in notes.into_iter().filter(|_| upgraded) {
            self.note(collection, what);
        }
        let (problems, notes) = self.pin_log();
        self.add(problems);
        for (collection, what) in notes {
            self.note(collection, what);
        }
        let problems = [
            self.single_rows(),
            self.settings(),
            self.icon(),
            self.emojis(),
            self.stickers(),
            self.role_icons(),
            self.automod(),
            self.onboarding(),
            self.events(),
            self.roles(),
            self.people(),
            self.owner(),
            self.moderation(),
            self.bans(),
            self.profiles(),
            self.invites(),
            self.webhooks(),
            self.bots(),
            self.messages(),
            self.message_log(),
            self.reactions(),
            self.pins(),
            self.mentions(),
            self.polls(),
            self.embeds(),
            self.reads(),
            self.sign_ins(),
            self.uploads(),
            self.forum(),
        ];
        self.add(problems.into_iter().flatten());
    }

    /// What can be a hole in the history of who may do what, but can also have
    /// another cause, so that it is a note at most. A restore cannot accept it.
    pub(in crate::worker) fn holes(&self) -> Vec<Problem> {
        const HOLES: &[Problem] = &[
            ("audit", OTHER_BANNER),
            ("audit", OTHER_ICON),
            ("audit", OTHER_ROLE_ICON),
            (BANNER.rows, LAST_ICON),
            (ICON.rows, LAST_ICON),
            ("community_settings", LAST_SAVE),
            ("messages", NO_TOMBSTONE),
            ("role_config", NOT_DESCRIBED),
            ("role_icons", LAST_ROLE_ICON),
        ];
        let noted = |hole: &&Problem| self.notes.contains_key(*hole);
        let mut holes: Vec<_> = HOLES.iter().filter(noted).copied().collect();
        // Every save raises the revision by one. An operator may raise it too.
        let saved = self.settings.as_ref().map(|settings| settings.revision);
        if saved.is_some_and(|saved| !self.saves.keys().copied().eq(1..=saved)) {
            holes.push(("audit", "saved settings that are missing"));
        }
        holes
    }

    /// What workers from before 2026-12-26 stored differently, and the worker
    /// still accepts.
    fn older_data(&self) -> Vec<Problem> {
        let mut found = Vec::new();
        for _ in self
            .uploads_without_receipt()
            .iter()
            .filter(|older| **older)
        {
            found.push(("attachments", "older data, uploads without a receipt"));
        }
        for _ in self.channels_without_tombstone() {
            found.push(("messages", NO_TOMBSTONE));
        }
        for receipts in self.timeouts_by_member().values() {
            for pair in receipts.windows(2) {
                if restarted(pair[0], pair[1]) {
                    found.push((
                        "member_timeouts",
                        "older data, timeouts numbered from zero after joining again",
                    ));
                }
            }
        }
        for (member, generation) in &self.profiles {
            let person = self.people.get(member);
            if person.is_some_and(|person| *generation < person.generation) {
                found.push((
                    "member_profiles",
                    "names of an earlier membership, which an older worker left",
                ));
            }
        }
        for (member, generation) in &self.answers {
            let person = self.people.get(member);
            if person.is_some_and(|person| *generation < person.generation) {
                found.push((
                    ANSWERS,
                    "answers of an earlier membership, which an older worker left",
                ));
            }
        }
        for entry in &self.thread_members {
            let person = self.people.get(&entry.member);
            if person.is_some_and(|person| entry.generation < person.generation) {
                found.push((
                    MEMBERS,
                    "members of an earlier membership, which the worker removes in parts",
                ));
            }
        }
        let reacted = self.counted.keys();
        for _ in reacted.filter(|place| self.deleted.contains_key(place)) {
            found.push((
                "message_reactions",
                "reactions that an older worker left when it deleted their message",
            ));
        }
        for (channel, pins) in &self.pins {
            for _ in pins
                .iter()
                .filter(|pin| self.deleted.contains_key(&(*channel, pin.0)))
            {
                found.push((
                    "message_pins",
                    "pins that an older worker left when it deleted their message",
                ));
            }
        }
        for bot in &self.bots {
            let token = self.bot_tokens.contains(&bot.member);
            if token && !self.is_member(&bot.member) {
                found.push((
                    TOKENS,
                    "tokens of former members, which an older worker left and which let nobody in",
                ));
            } else if !token && self.is_member(&bot.member) {
                found.push((
                    BOTS,
                    "bots without a token, as after a restore. Each needs a new one",
                ));
            }
        }
        for webhook in &self.webhooks {
            if self.is_removed(&webhook.version.channel) {
                found.push((
                    WEBHOOKS,
                    "webhooks that an older worker left when it removed their channel",
                ));
            }
        }
        let channels = self.config.iter().flat_map(|config| &config.channels);
        let other = channels.filter(|channel| channel.kind != "voice");
        let other: HashSet<_> = other.filter_map(|one| self.names.get(&one.id)).collect();
        for event in self.events.values() {
            if event
                .channel
                .is_some_and(|channel| other.contains(&channel))
            {
                found.push((
                    "scheduled_events",
                    "events that nobody sees, because an older worker changed the type of their channel",
                ));
            }
            if (event.channel).is_some_and(|channel| self.removed.contains_key(&channel)) {
                found.push((
                    "scheduled_events",
                    "events that an older worker left when it deleted their channel",
                ));
            }
            let gone = |member: &Name| self.people.get(member).is_some_and(|one| !one.active);
            if event.interested.iter().any(gone) {
                found.push((
                    "scheduled_events",
                    "interest of former members, which an older worker left",
                ));
            }
        }
        let measured = self.measured.iter();
        for _ in measured.filter(|file| self.withdrawn.contains_key(*file)) {
            found.push((
                DIMENSIONS,
                "dimensions that an older worker left when it deleted their message",
            ));
        }
        for (place, row) in &self.mentions {
            let left = match self.messages.get(place) {
                Some(message) if message.edited == row.edited => continue,
                Some(_) => "mentions that an older worker left when it edited their message",
                None if self.deleted.contains_key(place) => {
                    "mentions that an older worker left when it deleted their message"
                }
                None => continue,
            };
            found.push((MENTIONS, left));
        }
        for _ in self
            .polls
            .keys()
            .filter(|place| self.deleted.contains_key(place))
        {
            found.push((
                POLLS,
                "polls that an older worker left when it deleted their message",
            ));
        }
        let sent = self.sent_stickers.keys();
        for _ in sent.filter(|place| self.deleted.contains_key(place)) {
            found.push((
                SENT,
                "stickers that an older worker left when it deleted their message",
            ));
        }
        let embeds = self.embeds.iter();
        for _ in embeds.filter(|place| self.deleted.contains_key(place)) {
            found.push((
                EMBEDS,
                "cards that an older worker left when it deleted their message",
            ));
        }
        // `messages` took away the rows whose message is there.
        for _ in &self.words {
            found.push((
                search_index::SEARCH,
                "words without their message, which --upgrade removes",
            ));
        }
        if !self.upgrades.iter().any(|step| step == search_index::STEP) {
            found.push((
                search_index::SEARCH,
                "the word index is not complete, run --upgrade",
            ));
        }
        found
    }

    /// Nobody writes older data any more. If there is more of it than in an
    /// earlier backup, a row beside it was lost since. Returns whether that is so.
    pub(in crate::worker) fn compare_older(&mut self, earlier: &Self) -> bool {
        let older = self.more_older(earlier);
        for (place, _) in &older {
            self.problem(place, "more older data than in the earlier backup");
        }
        !older.is_empty()
    }

    /// The kinds of older data of which this has more.
    pub(in crate::worker) fn more_older(&self, earlier: &Self) -> Vec<Problem> {
        let older = self.notes.iter().filter(|((place, what), count)| {
            what.starts_with("older data") && earlier.notes.get(&(place, what)) < Some(count)
        });
        older.map(|(key, _)| *key).collect()
    }

    fn add(&mut self, problems: impl IntoIterator<Item = Problem>) {
        for (collection, what) in problems {
            self.problem(collection, what);
        }
    }

    /// Whether the collection has a row that the worker cannot read. Such a row
    /// is reported once, not also as missing.
    fn unread(&self, collection: &'static str) -> bool {
        self.problems.contains_key(&(collection, UNREADABLE))
    }

    fn single_rows(&self) -> Vec<Problem> {
        [
            ("policies", self.joins.is_some()),
            ("community_settings", self.settings.is_some()),
            ("chat_counters", self.counter.is_some()),
            ("role_config", self.config.is_some()),
            // The first join creates it.
            (
                "ownership",
                self.owner.is_some() || self.joins.is_none_or(|joins| joins == 0),
            ),
        ]
        .into_iter()
        .filter(|(name, found)| !found && !self.unread(name))
        .map(|(name, _)| (name, NO_ROW))
        .collect()
    }

    /// An operator may write any settings into the database. The worker shows
    /// what clients accept of them.
    fn set_by_hand(&self) -> Vec<Problem> {
        let mut found = Vec::new();
        let Some(settings) = &self.settings else {
            return found;
        };
        if !settings.sound {
            found.push(("community_settings", "values that clients cannot show"));
        }
        if self.saves.get(&settings.revision).is_some_and(|saved| {
            (&saved.name, &saved.description, saved.direct)
                != (&settings.name, &settings.description, self.direct)
        }) {
            found.push(("community_settings", LAST_SAVE));
        }
        found
    }

    fn settings(&self) -> Vec<Problem> {
        let last = self.saves.last_key_value();
        let older =
            |(last, _): (&i64, _)| self.settings.as_ref().is_some_and(|s| s.revision < *last);
        let found = last.is_some_and(older);
        let problem = (
            "community_settings",
            "settings older than the audit history",
        );
        found.then_some(problem).into_iter().collect()
    }

    /// The picture and the banner that are there have the record of the change that
    /// set them.
    fn icon(&self) -> Vec<Problem> {
        let mut found = Vec::new();
        for (icon, changes, problem) in [
            (
                &self.icon,
                &self.icon_changes,
                "changes of the picture that are missing",
            ),
            (
                &self.banner,
                &self.banner_changes,
                "changes of the banner that are missing",
            ),
        ] {
            if icon.is_some() && !icons_set(changes).contains(icon) {
                found.push(("audit", problem));
            }
        }
        found
    }

    /// An operator may delete the row or put a picture there. A change after
    /// that names it as the one before, and receipts stay for ever.
    fn other_icon(&self) -> Vec<Problem> {
        let mut found = Vec::new();
        for (icon, changes, other, name) in [
            (&self.icon, &self.icon_changes, OTHER_ICON, ICON.rows),
            (
                &self.banner,
                &self.banner_changes,
                OTHER_BANNER,
                BANNER.rows,
            ),
        ] {
            let set = icons_set(changes);
            let mut replaced = changes.iter().map(|(_, [from, _])| from);
            if replaced.any(|icon| icon.is_some() && !set.contains(icon)) {
                found.push(("audit", other));
            }
            let last = changes.iter().max_by_key(|(at, _)| at);
            let differs = last.is_some_and(|(_, [_, to])| to != icon);
            if differs && !self.unread(name) {
                found.push((name, LAST_ICON));
            }
        }
        found
    }

    /// The emoji are what the changes made of them, in whatever order.
    fn emojis(&self) -> Vec<Problem> {
        const EMOJI: &str = "community_emoji";
        let changed = self.emoji_names.iter().filter(|(_, count)| **count != 0);
        let differ: HashSet<_> = changed.map(|((id, _), _)| id).collect();
        let mut problems = vec![(EMOJI, "emoji that differ from their audit rows"); differ.len()];
        for (id, creator, _) in &self.emojis {
            if self.emoji_added.get(id).is_some_and(|by| by != creator) {
                problems.push((EMOJI, "emoji that someone else added"));
            }
        }
        for animated in [false, true] {
            let same = self.emojis.iter().filter(|emoji| emoji.2 == animated);
            if same.count() > MAX_OF_A_KIND {
                problems.push((EMOJI, "more than 50 still or animated emoji"));
            }
        }
        problems
    }

    /// As `emojis`.
    fn stickers(&self) -> Vec<Problem> {
        let changed = self.sticker_words.iter().filter(|(_, count)| **count != 0);
        let differ: HashSet<_> = changed.map(|((id, _), _)| id).collect();
        let problem = (STICKERS, "stickers that differ from their audit rows");
        let mut problems = vec![problem; differ.len()];
        for (id, creator) in &self.stickers {
            if self.sticker_added.get(id).is_some_and(|by| by != creator) {
                problems.push((STICKERS, "stickers that someone else added"));
            }
        }
        for (place, ids) in &self.sent_stickers {
            // See `older_data`.
            if !self.messages.contains_key(place) && !self.deleted.contains_key(place) {
                problems.push((SENT, "stickers of a message that is gone"));
            }
            if !ids.iter().all(|id| self.sticker_added.contains_key(id)) {
                problems.push((SENT, "messages with a sticker that nobody added"));
            }
        }
        if self.stickers.len() > MOST {
            problems.push((STICKERS, "more than 5 stickers"));
        }
        problems
    }

    /// As `icon`, for each role.
    fn role_icons(&self) -> Vec<Problem> {
        let problem = ("audit", "changes of role icons that are missing");
        let unknown = self.role_icons.iter().filter(|(role, icon)| {
            let mut changes = self.role_icon_changes.get(*role).into_iter().flatten();
            !changes.any(|(_, [_, to])| to.as_ref() == Some(*icon))
        });
        unknown.map(|_| problem).collect()
    }

    /// As `other_icon`, for each role. A deleted role has no icon.
    fn other_role_icons(&self) -> Vec<Problem> {
        let mut found = Vec::new();
        let Some(config) = &self.config else {
            return found;
        };
        let exists = |id: &String| config.roles.iter().any(|role| role.id == *id);
        for _ in self.role_icons.keys().filter(|role| !exists(role)) {
            found.push((
                "role_icons",
                "icons that an older worker left when it deleted their role",
            ));
        }
        for (role, changes) in &self.role_icon_changes {
            let set: HashSet<_> = changes.iter().map(|(_, [_, to])| to).collect();
            let mut replaced = changes.iter().map(|(_, [from, _])| from);
            if replaced.any(|icon| icon.is_some() && !set.contains(icon)) {
                found.push(("audit", OTHER_ROLE_ICON));
            }
            let last = changes.iter().max_by_key(|(at, _)| at);
            let differs = last.is_some_and(|(_, [_, to])| to.as_ref() != self.role_icons.get(role));
            if differs && exists(role) && !self.unread("role_icons") {
                found.push(("role_icons", LAST_ROLE_ICON));
            }
        }
        found
    }

    /// Every save has its receipt, and the row is what the last one stored.
    fn onboarding(&self) -> Vec<Problem> {
        let mut saves = self.onboarding_saves.clone();
        saves.sort_unstable();
        let revisions = saves.iter().map(|(revision, _)| *revision);
        let mut problems = Vec::new();
        if !revisions.eq(1..=saves.len() as i64) {
            problems.push(("audit", "changes of the onboarding that are missing"));
        }
        if saves.last() != self.onboarding.as_ref() && !self.unread(ONBOARDING) {
            problems.push((ONBOARDING, "questions that differ from their last change"));
        }
        for (member, generation) in &self.answers {
            let person = self.people.get(member);
            let past = |person: &Person| *generation <= person.generation;
            if !person.is_some_and(past) {
                problems.push((ANSWERS, "answers of an unknown membership"));
            }
        }
        problems
    }

    /// Every save has its receipt. Rules that are lost would let everything pass.
    fn automod(&self) -> Vec<Problem> {
        let mut saves = self.automod_saves.clone();
        saves.sort_unstable();
        let problem = (
            "automod_rules",
            "rules other than those that were last saved",
        );
        let missing = !saves.into_iter().eq(1..=self.automod_revision);
        missing.then_some(problem).into_iter().collect()
    }

    /// Every change of an event has its receipt, and an event is there until it
    /// ends or its channel goes.
    fn events(&self) -> Vec<Problem> {
        const EVENTS: &str = "scheduled_events";
        let mut problems = Vec::new();
        let removed = |channel: Option<Name>| {
            channel.is_some_and(|channel| self.removed.contains_key(&channel))
        };
        let channels = self.config.iter().flat_map(|config| &config.channels);
        let there: HashSet<_> = channels.filter_map(|one| self.names.get(&one.id)).collect();
        for (id, event) in &self.events {
            let changes = self.event_changes.get(id);
            let last = changes.and_then(BTreeMap::last_key_value);
            let same = |(revision, change): (&i64, &EventChange)| {
                *revision == event.revision && change.intent == event.intent
            };
            if !last.is_some_and(same) {
                problems.push((EVENTS, "events that differ from their last change"));
            }
            let mut members = event.interested.iter().chain([&event.creator]);
            if members.any(|member| !self.people.contains_key(member)) {
                problems.push((EVENTS, "events that name an unknown member"));
            }
            let known = |channel: Name| there.contains(&channel) || removed(Some(channel));
            if self.config.is_some() && !event.channel.is_none_or(known) {
                problems.push((EVENTS, "events in an unknown channel"));
            }
        }
        let live = self.events.values().filter(|event| !removed(event.channel));
        if live.count() > MAX_EVENTS {
            problems.push((EVENTS, "more than 100 events"));
        }
        for (id, changes) in &self.event_changes {
            let Some((last, change)) = changes.last_key_value() else {
                continue;
            };
            if !changes.keys().copied().eq(1..=*last) {
                problems.push(("audit", "changes of events that are missing"));
            }
            if change.live && !removed(change.channel) && !self.events.contains_key(id) {
                problems.push((EVENTS, "events that are missing"));
            }
        }
        problems
    }

    fn roles(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let Some(config) = &self.config else {
            return problems;
        };
        let active = |member: &str| {
            let person = self.person(member)?;
            person.active.then_some(person.generation)
        };
        if roles::validate(config, active).is_err() {
            problems.push(("role_config", "roles or channels that the worker refuses"));
        }
        if self.role_changes.last() > Some(&config.revision) {
            problems.push(("role_config", "a revision older than the audit history"));
        }
        if self.removed.values().any(|at| *at > config.revision) {
            problems.push(("role_config", "a revision older than a removed channel"));
        }
        for channel in &config.channels {
            let name = self.names.get(&channel.id);
            if name.is_some_and(|name| self.removed.contains_key(name)) {
                problems.push(("channel_tombstones", "removed channels that still exist"));
            }
        }
        problems.extend(self.single_roles(config));
        let known = self.known_channels();
        if self
            .kept_channels
            .iter()
            .any(|channel| !known.contains(channel))
        {
            problems.push(("role_config", "channels that are missing"));
        }
        for channel in &self.deleted_channels {
            if !self.removed.contains_key(channel) {
                problems.push(("channel_tombstones", "removed channels that are missing"));
            }
        }
        problems
    }

    /// How many changes of `role_config` say what they did.
    fn single_changes(&self) -> usize {
        let edits = self.role_edits.iter();
        let edits = edits.filter(|(before, after)| before != after).count();
        edits + self.role_moves + self.channel_edits.len()
    }

    /// Each change of one role or channel also has a row that every change of
    /// `role_config` leaves. If there are more of those, something replaced the
    /// roles or channels as a whole and left no word about what it did, or such
    /// a word was lost. `compare` notes that. Only without it, the changes say
    /// what must be there. Making a role moves the others up, so the position
    /// says nothing.
    fn single_roles(&self, config: &Config) -> Vec<Problem> {
        let mut problems = Vec::new();
        let single = self.single_changes();
        if self.role_changes.len() < single {
            problems.push(("audit", "changes of roles or channels that are missing"));
        }
        if self.role_changes.len() != single {
            return problems;
        }
        let mut last: HashMap<&str, Vec<Option<Role>>> = HashMap::new();
        for (before, after) in &self.role_edits {
            for role in [before, after].into_iter().flatten() {
                let versions = last.entry(&role.id).or_default();
                let after = after.clone().map(|role| Role {
                    position: 0,
                    ..role
                });
                if versions.last() != Some(&after) {
                    versions.push(after);
                }
            }
        }
        for (id, versions) in last {
            let role = config.roles.iter().find(|role| role.id == id);
            let role = role.map(|role| Role {
                position: 0,
                ..role.clone()
            });
            match (role, versions.contains(&None)) {
                (Some(_), true) => problems.push(("role_config", "deleted roles that exist")),
                (None, false) => problems.push(("role_config", "roles that are missing")),
                (Some(role), false) if !versions.contains(&Some(role.clone())) => {
                    problems.push(("role_config", "roles that differ from the audit history"));
                }
                _ => {}
            }
        }
        problems.extend(self.single_channels(config));
        problems
    }

    /// Each version of a channel but the last is also where another change
    /// began. Their times say less, because workers can have different clocks.
    /// If a channel ended as it began, any version can be the last.
    fn single_channels(&self, config: &Config) -> Vec<Problem> {
        let edits = self.channel_edits.iter();
        let deleted: HashMap<_, _> = edits
            .filter(|(_, after)| after.is_none())
            .filter_map(|(before, _)| before.as_ref())
            .map(|channel| (channel.id.as_str(), channel))
            .collect();
        let kept = |rule: &Overwrite| match rule.kind.as_str() {
            "member" => (self.person(&rule.id))
                .is_some_and(|person| person.active && Some(person.generation) == rule.generation),
            _ => config.roles.iter().any(|role| role.id == rule.id),
        };
        // Some changes leave no row for the channel: another one moves it down,
        // a departure or a deleted role takes its rules along, and a deleted
        // category leaves its own rules behind. Make them in every version.
        let settled = |channel: &Channel| {
            let mut channel = channel.clone();
            channel.position = 0;
            let parent = channel.parent_id.as_deref();
            if let Some(category) = parent.and_then(|parent| deleted.get(parent)) {
                if channel.permissions_mode == "category" {
                    channel.overwrites.clone_from(&category.overwrites);
                }
                channel.permissions_mode = "custom".into();
                channel.parent_id = None;
            }
            channel.overwrites.retain(kept);
            channel
        };
        let mut versions: HashMap<&str, Vec<(Channel, i32)>> = HashMap::new();
        for (before, after) in &self.channel_edits {
            for (version, step) in [(before, -1), (after, 1)] {
                let Some(version) = version else { continue };
                let known = versions.entry(&version.id).or_default();
                let version = settled(version);
                match known.iter_mut().find(|(other, _)| *other == version) {
                    Some((_, count)) => *count += step,
                    None => known.push((version, step)),
                }
            }
        }
        let differs = |channel: &&Channel| {
            let Some(versions) = versions.get(channel.id.as_str()) else {
                return false;
            };
            let now = settled(channel);
            let last = versions.iter().any(|(_, count)| *count > 0);
            let mut last = versions.iter().filter(|(_, count)| *count > 0 || !last);
            !last.any(|(version, _)| *version == now)
        };
        let problem = ("role_config", "channels that differ from the audit history");
        let channels = config.channels.iter().filter(differs);
        channels.map(|_| problem).collect()
    }

    /// Every join and departure raises a member's generation by one and is in
    /// the audit history.
    fn people(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        if self.people.len() > MAX_MEMBERS as usize {
            problems.push(("members", "more members than the worker accepts"));
        }
        let mut recorded: HashMap<Name, i64> = HashMap::new();
        for ((member, generation), change) in &self.changes {
            match self.people.get(member) {
                Some(person) if *generation <= person.generation => {
                    *recorded.entry(*member).or_default() += 1;
                    if *generation == person.generation
                        && person.active != (*change == Change::Joined)
                    {
                        problems.push(("members", "members whose last change is another one"));
                    }
                }
                Some(_) => problems.push(("members", "members older than the audit history")),
                None => problems.push(("members", "members who are missing")),
            }
        }
        for (member, person) in &self.people {
            if recorded.get(member).copied().unwrap_or(0) != person.generation {
                problems.push(("audit", "members with joins or departures that are missing"));
            }
        }
        for (member, generation, active) in &self.involved {
            let change = self.changes.get(&(*member, *generation));
            if change.is_none_or(|change| (*change == Change::Joined) != *active) {
                problems.push((
                    "audit",
                    "actions by or on someone who was not a member, or still was one",
                ));
            }
        }
        let joined = self.changes.values().filter(|c| **c == Change::Joined);
        // A ban raises it too, so that a join cannot miss it.
        let joined = (joined.count() + self.ban_receipts.len()) as i64;
        match self.joins {
            Some(joins) if joins < joined => {
                problems.push(("policies", "a join count lower than the audit history"));
            }
            Some(joins) if joins > joined => {
                problems.push(("audit", "joins or bans that are missing"))
            }
            _ => {}
        }
        problems
    }

    fn is_active(&self, member: Name, generation: i64) -> bool {
        self.people
            .get(&member)
            .is_some_and(|person| person.active && person.generation == generation)
    }

    /// Every transfer raises the ownership revision by one and is in the audit
    /// history.
    fn owner(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let Some(owner) = &self.owner else {
            return problems;
        };
        if !self.is_active(owner.member, owner.generation) {
            problems.push(("ownership", "an owner who is not an active member"));
        }
        let last = self.transfers.last_key_value();
        if last.is_some_and(|(revision, _)| *revision > owner.revision) {
            problems.push(("ownership", "an owner older than the audit history"));
        } else if self.transfers.len() as i64 != owner.revision {
            problems.push(("audit", "ownership transfers that are missing"));
        } else if last.is_some_and(|(_, transfer)| transfer.to != (owner.member, owner.generation))
        {
            problems.push(("ownership", "an owner who is not the last recorded one"));
        }
        // The owner can only give away what the transfer before gave them.
        for (revision, transfer) in &self.transfers {
            let before = self.transfers.get(&(revision - 1));
            if before.is_some_and(|before| before.to != transfer.from) {
                problems.push(("audit", "ownership transfers that do not follow each other"));
            }
        }
        // Only transfers with a request ID have a receipt.
        let mut answered = HashSet::new();
        for (revision, transfer) in &self.transfer_receipts {
            if self.transfers.get(revision) != Some(transfer) {
                problems.push(("audit", "transfer receipts that differ from their transfer"));
            } else if !answered.insert(revision) {
                problems.push(("audit", "ownership transfers with two receipts"));
            }
        }
        for consent in &self.consents {
            if !self.is_active(consent.member, consent.generation) {
                problems.push(("ownership_consents", "consents of someone who has left"));
            }
            if consent.revision > owner.revision {
                problems.push(("ownership_consents", "consents newer than the ownership"));
            }
        }
        problems
    }

    /// A timeout and a kick each have a receipt in the audit history.
    fn moderation(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut timed_out = HashSet::new();
        let steps = self.timeouts_by_member();
        for record in &self.timeouts {
            timed_out.insert(record.member.as_str());
            match self.person(&record.member) {
                Some(person) if record.generation <= person.generation => {}
                Some(_) => problems.push(("members", "members older than their timeout")),
                None => problems.push(("members", "members who are missing")),
            }
            let steps = steps.get(record.member.as_str());
            let steps = steps.map_or(&[][..], Vec::as_slice);
            if !steps.iter().enumerate().any(|(place, step)| {
                // A removal ends a running timeout, so before its time. Two
                // clocks may differ a little.
                let before = || steps[..place].last()?.until;
                (&step.request, step.generation, step.revision)
                    == (&record.request_id, record.generation, record.revision)
                    && match step.until {
                        Some(until) => until == record.until,
                        None => before().is_none_or(|until| record.until < until + 60_000),
                    }
            }) {
                problems.push(("member_timeouts", "timeouts that differ from their receipt"));
            }
            // The first timeout has revision zero, and each later one and each
            // removal add one.
            let complete = steps.first().is_some_and(|first| first.revision == 0)
                && steps.last().map(|last| last.revision) == Some(record.revision)
                && steps.windows(2).all(|pair| {
                    pair[1].revision == pair[0].revision + 1 || restarted(pair[0], pair[1])
                });
            if !complete {
                problems.push(("audit", "timeouts that are missing"));
            }
        }
        if !self.unread("member_timeouts") {
            for _ in steps.keys().filter(|member| !timed_out.contains(*member)) {
                problems.push(("member_timeouts", "timeouts that are missing"));
            }
        }
        let mut kicks = HashSet::new();
        for receipt in &self.kicks {
            let kick = self
                .names
                .get(&receipt.target)
                .map(|n| (*n, receipt.revision));
            if kick.and_then(|kick| self.changes.get(&kick)) != Some(&Change::Kicked) {
                problems.push(("audit", "kicks without their departure"));
            }
            if kick.is_some_and(|kick| !kicks.insert(kick)) {
                problems.push(("audit", "kicks with two receipts"));
            }
        }
        for (departure, change) in &self.changes {
            if *change == Change::Kicked && !kicks.contains(departure) {
                problems.push(("audit", "kicks without their receipt"));
            }
        }
        problems
    }

    /// Making an invite and revoking one are in the audit history. Revoking it
    /// and the departure of its maker both remove the row. So does cleaning up
    /// after it was used or expired, so nothing can be said about one that is
    /// gone.
    fn invites(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut seen = HashSet::new();
        for (id, invite) in &self.invites {
            if self.invites_revoked.contains_key(id) || !seen.insert(id) {
                problems.push(("invites", "invites that were revoked or replaced"));
            }
            let Some(invite) = invite else {
                continue;
            };
            match self.invites_created.get(id) {
                None => problems.push(("audit", "new invites that are missing")),
                Some((created, _)) if created != invite => {
                    problems.push(("invites", "invites that differ from the audit history"));
                }
                Some((_, generation)) if !self.is_active(invite.inviter, *generation) => {
                    problems.push(("invites", "invites of someone who has left"));
                }
                Some(_) => {}
            }
        }
        for (id, made) in &self.invites_revoked {
            if *made && !self.invites_created.contains_key(id) {
                problems.push(("audit", "new invites that are missing"));
            }
        }
        problems
    }

    fn is_removed(&self, channel: &str) -> bool {
        let name = self.names.get(channel);
        name.is_some_and(|name| self.removed.contains_key(name))
    }

    fn is_member(&self, id: &str) -> bool {
        let name = self.names.get(id);
        let person = name.and_then(|name| self.people.get(name));
        person.is_some_and(|person| person.active)
    }

    /// The row of a bot stays for good. Without it, a program would look like a
    /// person.
    fn bots(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        for bot in &self.bots {
            let name = self.names.get(&bot.member);
            match name.and_then(|name| self.people.get(name)) {
                None => problems.push((BOTS, "bots that are no members")),
                Some(person) if person.discord_id.is_some() => {
                    problems.push((BOTS, "bots that are people"));
                }
                Some(person) if person.active && person.generation != GENERATION => {
                    problems.push((BOTS, "bots that joined again"));
                }
                Some(_) => {}
            }
            let asked = change_request::intent("created", &bot.content());
            match self.bots_made.get(&bot.member) {
                None => problems.push(("audit", "requests for bots that are missing")),
                Some(made) if *made != (bot.creator.clone(), asked) => {
                    problems.push((BOTS, "bots that differ from the audit history"));
                }
                Some(_) => {}
            }
        }
        // A bot cannot leave by itself.
        let left = self.bots.iter().filter(|bot| {
            let name = self.names.get(&bot.member);
            let change = name.and_then(|name| self.changes.get(&(*name, GENERATION + 1)));
            change == Some(&Change::Left) && !self.bots_ended.contains(&bot.member)
        });
        problems.extend(left.map(|_| ("audit", "removals of bots that are missing")));
        let stored: HashSet<_> = self.bots.iter().map(|bot| &bot.member).collect();
        let lost = self.bots_made.keys().filter(|bot| !stored.contains(bot));
        problems.extend(lost.map(|_| (BOTS, "bots that are missing")));
        let strange = self.bot_tokens.iter().filter(|bot| !stored.contains(bot));
        problems.extend(strange.map(|_| (TOKENS, "tokens of nobody who is a bot")));
        let back = self.bots_ended.iter().filter(|bot| self.is_member(bot));
        problems.extend(back.map(|_| (BOTS, "bots that were removed but are members")));
        let here = self.bots.iter().filter(|bot| self.is_member(&bot.member));
        if here.count() > MAX_BOTS {
            problems.push((BOTS, "more than 5 bots at once"));
        }
        problems
    }

    /// Every change of a webhook is in the audit history, but only the removal
    /// of its channel says that it ended with it. The times of two requests do
    /// not say which came first. But each one names what it changed, so all
    /// versions but the last one were made as often as they were replaced.
    fn webhooks(&self) -> Vec<Problem> {
        const LOST: Problem = ("audit", "changes of webhooks that are missing");
        let mut problems = Vec::new();
        let mut versions: HashMap<&str, HashMap<(&str, &str), i32>> = HashMap::new();
        fn named(version: &Version) -> (&str, &str) {
            (&version.channel, &version.name)
        }
        for (id, before, after) in &self.webhook_edits {
            let known = versions.entry(id).or_default();
            for (version, step) in [(before, -1), (after, 1)] {
                if let Some(version) = version {
                    *known.entry(named(version)).or_default() += step;
                }
            }
        }
        let mut stored = HashSet::new();
        let mut in_channel: HashMap<&str, usize> = HashMap::new();
        for webhook in &self.webhooks {
            stored.insert(webhook.id.as_str());
            *in_channel.entry(&webhook.version.channel).or_default() += 1;
            let creator = self.names.get(&webhook.creator);
            if !creator.is_some_and(|name| self.people.contains_key(name)) {
                problems.push((WEBHOOKS, "webhooks by an unknown member"));
            }
            let Some(known) = versions.get(webhook.id.as_str()) else {
                problems.push(LOST);
                continue;
            };
            if known.values().all(|count| *count == 0) {
                // A renewal counts nothing, so the row that made it may be lost.
                let mut edits = self.webhook_edits.iter();
                let deleted = edits.any(|(id, _, after)| *id == webhook.id && after.is_none());
                problems.push(if deleted {
                    (WEBHOOKS, "webhooks that were deleted")
                } else {
                    LOST
                });
            } else if known.get(&named(&webhook.version)) != Some(&1)
                || (self.webhook_makers.get(&webhook.id))
                    .is_some_and(|maker| *maker != webhook.creator)
            {
                problems.push((WEBHOOKS, "webhooks that differ from the audit history"));
            }
        }
        for (id, known) in &versions {
            if known.values().any(|count| *count < 0) {
                problems.push(LOST);
            }
            let mut last = known.iter().filter(|(_, count)| **count > 0);
            if !stored.contains(id) && last.any(|((channel, _), _)| !self.is_removed(channel)) {
                problems.push((WEBHOOKS, "webhooks that are missing"));
            }
        }
        let full = in_channel.values().filter(|count| **count > MAX_WEBHOOKS);
        problems.extend(full.map(|_| (WEBHOOKS, "channels with more than 15 webhooks")));
        problems
    }

    /// Every change of each member's timeout, in order.
    fn timeouts_by_member(&self) -> HashMap<&str, Vec<&TimeoutStep>> {
        let members = self.timeout_steps.iter();
        let sorted = members.map(|(member, steps)| {
            let mut steps: Vec<_> = steps.iter().collect();
            steps.sort_by_key(|step| (step.generation, step.revision));
            (member.as_str(), steps)
        });
        sorted.collect()
    }

    /// A name belongs to one membership and goes when that ends.
    fn profiles(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        for (member, generation) in &self.profiles {
            match self.people.get(member) {
                None => problems.push(("members", "members who are missing")),
                Some(person) if person.generation < *generation => {
                    problems.push(("members", "members older than their name"));
                }
                Some(_) if self.changes.get(&(*member, *generation)) != Some(&Change::Joined) => {
                    problems.push(("member_profiles", "names from a time without a membership"));
                }
                Some(_) => {}
            }
        }
        problems
    }

    /// Whom the audit history calls banned has a ban, is no member and has the
    /// Discord ID that the ban also blocks.
    fn bans(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        // Bans and removals of one person take turns, so the last one was a ban
        // if there is one more of them. Receipts hold no time to sort by.
        let mut open: HashMap<&str, i64> = HashMap::new();
        let mut departures = HashSet::new();
        for receipt in &self.ban_receipts {
            *open.entry(&receipt.target).or_default() += 1;
            // Someone who had already left has no departure.
            if receipt.revision == receipt.target_generation {
                continue;
            }
            let member = self.names.get(&receipt.target);
            let departure = member.map(|member| (*member, receipt.revision));
            if departure.and_then(|at| self.changes.get(&at)) != Some(&Change::Banned) {
                problems.push(("audit", "bans without their departure"));
            }
            if departure.is_some_and(|departure| !departures.insert(departure)) {
                problems.push(("audit", "bans with two receipts"));
            }
        }
        for receipt in &self.unban_receipts {
            *open.entry(&receipt.target).or_default() -= 1;
        }
        for (departure, change) in &self.changes {
            if *change == Change::Banned && !departures.contains(departure) {
                problems.push(("audit", "bans without their receipt"));
            }
        }
        for ban in &self.bans {
            match self.person(&ban.member) {
                None => problems.push(("members", "members who are missing")),
                Some(person) if person.active => {
                    problems.push(("bans", "bans of someone who is a member"));
                }
                Some(person) if person.discord_id != ban.discord_id => {
                    problems.push(("bans", "bans with another Discord ID than the member"));
                }
                Some(_) => {}
            }
            // Of several bans, the last one holds.
            let receipts = self.ban_receipts.iter();
            let receipts = receipts.filter(|receipt| receipt.target == ban.member);
            let last = receipts.map(|receipt| receipt.revision).max();
            if !self.ban_receipts.iter().any(|receipt| {
                Some(receipt.revision) == last
                    && (&receipt.target, &receipt.actor, &receipt.reason)
                        == (&ban.member, &ban.actor, &ban.reason)
            }) {
                problems.push(("bans", "bans that differ from their receipt"));
            }
            *open.entry(&ban.member).or_default() -= 1;
        }
        for left in open.values() {
            if *left > 0 {
                problems.push(("bans", "bans that are missing"));
            } else if *left < 0 {
                problems.push(("audit", "bans that are missing"));
            }
        }
        problems
    }

    /// Channels that only messages name. Workers from before channel tombstones
    /// left no other trace of a removed channel, but they had neither uploads
    /// nor threads. So a message from after the first of those cannot be theirs.
    fn channels_without_tombstone(&self) -> HashSet<Name> {
        let known = self.known_channels();
        let unknown = self.last_message.iter().filter(|(channel, last)| {
            !known.contains(channel)
                && self.config.is_some()
                && self
                    .first_upload_or_thread
                    .is_none_or(|first| **last < first)
        });
        unknown.map(|(channel, _)| *channel).collect()
    }

    /// Whether a channel exists or was removed on purpose.
    fn known_channels(&self) -> HashSet<Name> {
        let channels = self.config.iter().flat_map(|config| &config.channels);
        channels
            .filter_map(|channel| self.names.get(&channel.id))
            .chain(self.removed.keys())
            .copied()
            .collect()
    }

    /// The highest number in each channel.
    fn newest(&self) -> HashMap<Name, i64> {
        let mut newest: HashMap<Name, i64> = HashMap::new();
        for (channel, seq) in self.messages.keys().chain(self.deleted.keys()) {
            let last = newest.entry(*channel).or_default();
            *last = (*last).max(*seq);
        }
        newest
    }

    /// Each message has exactly one receipt, written in its transaction.
    fn messages(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut channels = self.known_channels();
        channels.extend(self.channels_without_tombstone());
        for message in self.messages.values() {
            if !self.people.contains_key(&message.author) {
                problems.push(("messages", "messages of an unknown member"));
            }
        }
        // Each channel numbers its messages from one, and a deleted one keeps
        // its number.
        let mut numbers: HashMap<Name, (i64, i64)> = HashMap::new();
        for (channel, seq) in self.messages.keys().chain(self.deleted.keys()) {
            if !channels.contains(channel) {
                problems.push(("messages", "messages in an unknown channel"));
            }
            let (count, last) = numbers.entry(*channel).or_default();
            *count += 1;
            *last = (*last).max(*seq);
        }
        for _ in numbers.values().filter(|(count, last)| count != last) {
            problems.push(("messages", "channels with a gap between messages"));
        }
        let missing = missing(self.newest());
        // Who wrote each message, by its receipt.
        let mut answered = HashMap::new();
        // Whether an edited message has the text of one of its edits.
        let mut edited = HashMap::new();
        for receipt in &self.message_receipts {
            let place = (receipt.channel, receipt.seq);
            // The receipt of someone else's request says nothing about the text.
            if receipt.asked == Asked::RemoveReactions {
                if !self.messages.contains_key(&place) && !self.deleted.contains_key(&place) {
                    problems.push(("messages", missing(&place)));
                }
                continue;
            }
            if let Some(written) = self.deleted.get(&place) {
                if receipt.hash.is_some() {
                    problems.push(("nonces", "receipts that still describe a deleted message"));
                }
                if receipt.day.zip(*written).is_some_and(|(day, at)| day != at) {
                    problems.push(("messages", "messages that differ from their receipt"));
                }
            } else {
                match self.messages.get(&place) {
                    None => problems.push(("messages", missing(&place))),
                    Some(_) if receipt.asked == Asked::Delete => {
                        problems.push(("messages", "deleted messages that exist again"));
                    }
                    Some(message) => {
                        let exact = receipt.hash == Some(message.hash);
                        if receipt.asked == Asked::Edit && message.edited.is_some() {
                            *edited.entry(place).or_default() |= exact;
                        }
                        // An edited message had other texts before.
                        if message.author != receipt.author
                            || receipt.hash.is_none()
                            || !(exact || message.edited.is_some())
                            || receipt.day.is_some_and(|day| day != message.day)
                        {
                            problems.push(("messages", "messages that differ from their receipt"));
                        }
                    }
                }
            }
            if receipt.asked == Asked::Post && answered.insert(place, receipt.author).is_some() {
                problems.push(("nonces", "messages with two receipts"));
            }
        }
        for place in self.messages.keys().chain(self.deleted.keys()) {
            if !answered.contains_key(place) {
                problems.push(("nonces", "messages without a receipt"));
            }
        }
        for (place, message) in &self.messages {
            if message.edited.is_some() && edited.get(place) != Some(&true) {
                problems.push(("messages", "messages that differ from their last edit"));
            }
        }
        problems.extend(self.deletions(&answered));
        for shown in &self.shown {
            match self.uploads.get(&shown.file) {
                None if self.withdrawn.contains_key(&shown.file) => {
                    problems.push(("attachments", "withdrawn files that a message shows"));
                }
                None => problems.push(("attachments", "uploads that are missing")),
                Some(upload)
                    if upload.author != shown.author
                        || self.names.get(&upload.channel) != Some(&shown.channel)
                        || upload.details != shown.details =>
                {
                    problems.push(("attachments", "uploads that differ from their message"));
                }
                Some(_) => {}
            }
        }
        problems
    }

    /// A deletion has exactly one receipt, and an audit row if it was not the
    /// author who asked.
    fn deletions(&self, authors: &HashMap<(Name, i64), Name>) -> Vec<Problem> {
        let mut problems = Vec::new();
        let mut asked: HashMap<(Name, i64), Vec<Name>> = HashMap::new();
        for receipt in &self.message_receipts {
            if receipt.asked == Asked::Delete {
                let place = (receipt.channel, receipt.seq);
                asked.entry(place).or_default().push(receipt.author);
            }
        }
        for place in self.deleted.keys() {
            let actor = match asked.get(place).map_or(&[][..], Vec::as_slice) {
                [actor] => *actor,
                // Without either, it can have been a moderator's.
                [] => {
                    problems.push(match self.moderated.contains_key(place) {
                        true => ("nonces", "deletions without a receipt"),
                        false => ("audit", "deletions that nothing says who asked for"),
                    });
                    continue;
                }
                _ => {
                    problems.push(("nonces", "deletions with two receipts"));
                    continue;
                }
            };
            // A missing author is reported as a missing receipt. If it was not a
            // moderator who asked, nobody can say whether that was the author.
            let Some(target) = authors.get(place).copied() else {
                if self.moderated.get(place).map(|row| row.actor) != Some(actor) {
                    problems.push(("audit", "deletions that nothing says who asked for"));
                }
                continue;
            };
            let moderated = (actor != target).then_some(Moderated { actor, target });
            if self.moderated.get(place) != moderated.as_ref() {
                problems.push((
                    "audit",
                    "deletions by a moderator that are missing or differ",
                ));
            }
        }
        for place in self.moderated.keys() {
            if !self.deleted.contains_key(place) {
                problems.push((
                    "messages",
                    "deleted messages that exist again or are missing",
                ));
            }
        }
        problems
    }

    /// Every edit and deletion added one row to the log of its channel. Other
    /// changes of a message may be there too.
    fn message_log(&self) -> Vec<Problem> {
        const LOG: &str = "message_changes";
        let mut problems = Vec::new();
        let mut numbers: HashMap<Name, (i64, i64)> = HashMap::new();
        // The updates of each message, the last one and the deletions.
        let mut messages: HashMap<(Name, i64), (i64, i64, Vec<i64>)> = HashMap::new();
        for row in &self.logged {
            let (count, last) = numbers.entry(row.channel).or_default();
            *count += 1;
            *last = (*last).max(row.change);
            let (updates, last, deletions) = messages.entry((row.channel, row.seq)).or_default();
            if row.deleted {
                deletions.push(row.change);
            } else {
                *updates += 1;
                *last = (*last).max(row.change);
            }
        }
        for _ in numbers.values().filter(|(count, last)| count != last) {
            problems.push((LOG, "channels with a gap between changes"));
        }
        let mut edits: HashMap<(Name, i64), i64> = HashMap::new();
        for receipt in &self.message_receipts {
            if receipt.asked == Asked::Edit {
                *edits.entry((receipt.channel, receipt.seq)).or_default() += 1;
            }
        }
        for (place, edits) in &edits {
            if messages
                .get(place)
                .is_none_or(|(updates, ..)| updates < edits)
            {
                problems.push((LOG, "edits that are missing"));
            }
        }
        let missing = missing(self.newest());
        for (place, (_, last, deletions)) in &messages {
            match (self.deleted.contains_key(place), &deletions[..]) {
                (true, [deletion]) if deletion > last => {}
                (false, []) if self.messages.contains_key(place) => {}
                (false, []) => problems.push(("messages", missing(place))),
                (false, _) => problems.push(("messages", "deleted messages that exist again")),
                (true, _) => problems.push((LOG, "deletions that are missing or not the last")),
            }
        }
        for place in self.deleted.keys() {
            if !messages.contains_key(place) {
                problems.push((LOG, "deletions that are missing or not the last"));
            }
        }
        problems
    }

    /// The counts of a message are those of its members' rows, and a deletion
    /// takes them all away. A moderator's request has an audit row if it took
    /// something away.
    fn reactions(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let newest = self.newest();
        for place in self.counted.keys().chain(self.reacted.keys()) {
            // See `older_data`.
            if !self.messages.contains_key(place) && !self.deleted.contains_key(place) {
                problems.push(match newest.get(&place.0) {
                    Some(last) if place.1 < *last => {
                        ("message_reactions", "reactions to a message that is gone")
                    }
                    _ => ("messages", NEWEST_MESSAGES),
                });
            }
        }
        let places: HashSet<_> = self.counted.keys().chain(self.reacted.keys()).collect();
        for place in places {
            if self.counted.get(place) != self.reacted.get(place) {
                problems.push(("message_reactions", "counts that differ from who reacted"));
            }
        }
        for member in &self.reactors {
            if !self.people.contains_key(member) {
                problems.push(("message_reactions", "reactions of an unknown member"));
            }
        }
        for (request, seq) in &self.removed_reactions {
            if self.removals.get(request) != Some(seq) {
                problems.push(("nonces", "removed reactions without a receipt"));
            }
        }
        problems
    }

    /// One of an earlier membership is left until it expires, and lets nobody in.
    /// One of a later membership would count as soon as that begins.
    fn sign_ins(&self) -> Vec<Problem> {
        let problem = |(member, generation): &(Name, i64)| match self.people.get(member) {
            None => Some((SIGN_INS, "a sign-in of an unknown member")),
            Some(person) if person.generation < *generation => {
                Some((SIGN_INS, "a sign-in from before its membership"))
            }
            Some(_) => None,
        };
        self.sign_ins.iter().filter_map(problem).collect()
    }

    fn pins(&self) -> Vec<Problem> {
        const PINS: &str = "message_pins";
        let mut problems = Vec::new();
        for (channel, pins) in &self.pins {
            let live = pins
                .iter()
                .filter(|pin| self.messages.contains_key(&(*channel, pin.0)));
            if live.count() > MAX_PINS {
                problems.push((PINS, "channels with more than 250 pins"));
            }
            let mut times = HashSet::new();
            for (seq, by, at) in pins {
                let place = (*channel, *seq);
                // See `older_data` for those of a deleted message.
                if !self.messages.contains_key(&place) && !self.deleted.contains_key(&place) {
                    problems.push((PINS, "pins of a message that is gone"));
                }
                if !self.people.contains_key(by) {
                    problems.push((PINS, "pins by an unknown member"));
                }
                if !times.insert(at.timestamp_millis()) {
                    problems.push((PINS, "pins of one channel with the same time"));
                }
            }
        }
        problems
    }

    /// The audit log can lack the oldest entries of a message, because they expire,
    /// and clocks can differ, so their order proves nothing. But a message is
    /// pinned and unpinned in turn: if the log has one more of either kind, that
    /// was the last. Only a clock that was more than a day wrong can make a later
    /// entry expire first. Then this is a note, not a problem.
    fn pin_log(&self) -> (Vec<Problem>, Vec<Problem>) {
        const PINS: &str = "message_pins";
        let (mut problems, mut notes) = (Vec::new(), Vec::new());
        let mut pinned = HashSet::new();
        for (channel, pins) in &self.pins {
            pinned.extend(pins.iter().map(|pin| (*channel, pin.0)));
        }
        // Near the end of the 45 days, clocks that differ can remove the later of
        // two entries first.
        let settled = self
            .last_logged
            .map(|at| at.timestamp_millis() - 44 * 86_400_000);
        // Whether the log says that the message is pinned, where that is wrong.
        let mut wrong = HashMap::new();
        for (place, (more, first)) in &self.pins_logged {
            if !self.messages.contains_key(place)
                || settled.is_some_and(|settled| first.timestamp_millis() < settled)
            {
                continue;
            }
            match (more, pinned.contains(place)) {
                (1, false) => wrong.insert(*place, true),
                (-1, true) => wrong.insert(*place, false),
                _ => None,
            };
        }
        let set_back = self.set_back(&wrong);
        for (place, missing) in &wrong {
            match (missing, set_back.contains(place)) {
                (true, false) => problems.push((PINS, "pins that are missing")),
                (false, false) => problems.push((PINS, "pins that were taken away")),
                (true, true) => notes.push((PINS, "pins that are missing, or a clock was wrong")),
                (false, true) => {
                    notes.push((PINS, "pins that were taken away, or a clock was wrong"));
                }
            }
        }
        (problems, notes)
    }

    /// Which of these messages have a change whose time is about a day or more
    /// before that of an earlier change. Less cannot make a later entry expire
    /// first, see `settled`. The numbers of the changes follow the order of the commits.
    fn set_back(&self, places: &HashMap<(Name, i64), bool>) -> HashSet<(Name, i64)> {
        let place = |row: &Logged| (row.channel, row.seq);
        let of_these = |row: &&Logged| places.contains_key(&place(row));
        let mut rows: Vec<_> = self.logged.iter().filter(of_these).collect();
        rows.sort_unstable_by_key(|row| (place(row), row.change));
        let mut latest = HashMap::new();
        let mut set_back = HashSet::new();
        for row in rows {
            let at = row.at.timestamp_millis();
            let last = latest.entry(place(row)).or_insert(at);
            if at + 23 * 3_600_000 < *last {
                set_back.insert(place(row));
            }
            *last = at.max(*last);
        }
        set_back
    }

    /// Members of today only: whoever is mentioned was one, and no row of a
    /// member is ever removed. Roles are, without a trace.
    fn mentions(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        for (place, row) in &self.mentions {
            match self.messages.get(place) {
                Some(message) if message.author != row.author => {
                    problems.push((MENTIONS, "mentions that name another author"));
                }
                // See `older_data`.
                None if !self.deleted.contains_key(place) => {
                    problems.push((MENTIONS, "mentions of a message that is gone"));
                }
                _ => {}
            }
            if (row.members.iter()).any(|member| !self.people.contains_key(member)) {
                problems.push((MENTIONS, "mentions of an unknown member"));
            }
        }
        problems
    }

    /// The counts of a poll are those of its votes, and nobody edits its question
    /// but a worker from before polls. A vote stays when its member leaves.
    fn embeds(&self) -> Vec<Problem> {
        let known = |place| self.messages.contains_key(place) || self.deleted.contains_key(place);
        let lost = self.embeds.iter().filter(|place| !known(place));
        lost.map(|_| (EMBEDS, "cards of a message that is gone"))
            .collect()
    }

    fn polls(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let none = Votes::default();
        for (place, poll) in &self.polls {
            match self.messages.get(place) {
                Some(message) if message.edited.is_none() && message.hash != poll.request => {
                    problems.push((POLLS, "polls that differ from their message"));
                }
                // See `older_data`.
                None if !self.deleted.contains_key(place) => {
                    problems.push((POLLS, "polls of a message that is gone"));
                }
                _ => {}
            }
            let votes = self.votes.get(place).unwrap_or(&none);
            let mut counts = votes.counts.clone();
            if counts.len() > poll.counts.len() || (votes.several && !poll.multiple) {
                problems.push((VOTES, "votes that the poll does not allow"));
                continue;
            }
            counts.resize(poll.counts.len(), 0);
            if (&counts, votes.voters) != (&poll.counts, poll.voters) {
                problems.push((POLLS, "counts that differ from the votes"));
            }
        }
        for _ in (self.votes.keys()).filter(|place| !self.polls.contains_key(place)) {
            problems.push((VOTES, "votes without their poll"));
        }
        for _ in (self.poll_voters.iter()).filter(|member| !self.people.contains_key(member)) {
            problems.push((VOTES, "votes of an unknown member"));
        }
        problems
    }

    /// Nobody can have read more than there is, and a departure ends it. Workers
    /// from before that left the row under the older generation.
    fn reads(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        // Messages in a channel that was removed without a record get a note.
        let mut channels = self.known_channels();
        channels.extend(self.channels_without_tombstone());
        let newest = self.newest();
        for reads in &self.reads {
            match self.person(&reads.member) {
                None => problems.push(("members", "members who are missing")),
                Some(person) if reads.generation > person.generation => {
                    problems.push(("members", "members older than what they have read"));
                }
                Some(person)
                    if reads.generation == person.generation && !person.active && !reads.empty =>
                {
                    problems.push(("read_states", "what someone read who has left"));
                }
                Some(_) => {}
            }
            for (channel, read) in &reads.positions {
                if !channels.contains(channel) {
                    problems.push(("read_states", "what was read in an unknown channel"));
                } else if *read > newest.get(channel).copied().unwrap_or(0) {
                    problems.push(("messages", "messages that were read and are missing"));
                }
            }
        }
        for (member, channel) in &self.limits {
            if !self.people.contains_key(member) {
                problems.push(("message_limits", "limits of an unknown member"));
            }
            if !channels.contains(channel) {
                problems.push(("message_limits", "limits in an unknown channel"));
            }
        }
        problems
    }

    /// Whether the readers of a channel can open exactly the files that its
    /// messages show. An older worker says nothing about files that it posts,
    /// and `--upgrade` repairs that.
    fn open_files(&self) -> (Vec<Problem>, Vec<Problem>) {
        let (mut problems, mut notes) = (Vec::new(), Vec::new());
        let shown: HashSet<_> = self.shown.iter().map(|shown| shown.file.as_str()).collect();
        for (file, upload) in self.uploads.iter().filter(|(_, upload)| !upload.revoked) {
            match (upload.open, shown.contains(file.as_str())) {
                (true, false) => {
                    problems.push(("attachments", "open files that no message shows"));
                }
                (false, true) => notes.push((
                    "attachments",
                    "files that only their uploader can open until --upgrade runs again",
                )),
                _ => {}
            }
        }
        (problems, notes)
    }

    /// Each upload has exactly one receipt too. `read_files` compares the
    /// content.
    fn uploads(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let channels = self.known_channels();
        for upload in self.uploads.values() {
            if !self.people.contains_key(&upload.author) {
                problems.push(("attachments", "uploads of an unknown member"));
            }
            let channel = self.names.get(&upload.channel);
            if !channel.is_some_and(|channel| channels.contains(channel)) {
                problems.push(("attachments", "uploads in an unknown channel"));
            }
        }
        for file in &self.measured {
            if !self.uploads.contains_key(file) && !self.withdrawn.contains_key(file) {
                problems.push((DIMENSIONS, "dimensions of a file that is gone"));
            }
        }
        for receipt in &self.upload_receipts {
            match self.uploads.get(&receipt.file) {
                None if self.withdrawn.contains_key(&receipt.file) => {
                    problems.push(("attachment_nonces", "receipts of withdrawn files"));
                }
                None => problems.push(("attachments", "uploads that are missing")),
                Some(upload)
                    if self.names.get(&receipt.author) != Some(&upload.author)
                        || upload.nonce != receipt.nonce =>
                {
                    problems.push(("attachments", "uploads that differ from their receipt"));
                }
                Some(_) => {}
            }
        }
        for _ in self
            .uploads_without_receipt()
            .iter()
            .filter(|older| !**older)
        {
            problems.push(("attachment_nonces", "uploads without a receipt"));
        }
        problems
    }

    /// Uploads that have none, and whether each can be from before receipts.
    /// Those workers kept every file in its row, under an ID made from its
    /// content. The kinds of upload that came later always had a receipt, so
    /// nothing after the first of those can be that old. An older upload can have
    /// one too, because the worker adds it when it sees the request again.
    fn uploads_without_receipt(&self) -> Vec<bool> {
        let receipts = self.upload_receipts.iter();
        let answered: HashSet<_> = receipts.map(|receipt| receipt.file.as_str()).collect();
        let (with, without): (Vec<_>, Vec<_>) =
            (self.uploads.iter()).partition(|(file, _)| answered.contains(file.as_str()));
        let newer = with.into_iter().map(|(_, upload)| upload);
        let newer = newer.filter(|upload| upload.in_file || !upload.named_by_content);
        let first = newer.map(|upload| upload.created_at).min();
        let older = |upload: &Upload| {
            !upload.in_file
                && upload.named_by_content
                && first.is_none_or(|first| upload.created_at <= first)
        };
        without.iter().map(|(_, upload)| older(upload)).collect()
    }

    fn forum(&self) -> Vec<Problem> {
        let mut problems = Vec::new();
        let channels = self.known_channels();
        // Everything that must have an audit row, an outbox row and a receipt,
        // with the author and the text of a new message.
        let mut writes: HashMap<ForumWrite, Option<(Name, Hash)>> = HashMap::new();
        // Replies and updates in each thread, and its latest message.
        let mut revisions: HashMap<i64, i64> = HashMap::new();
        let mut latest: HashMap<i64, (i64, DateTime)> = HashMap::new();
        for message in &self.forum_messages {
            let Some(thread) = self.threads.get(&message.thread) else {
                problems.push(("forum_threads", "threads that are missing"));
                continue;
            };
            if !self.people.contains_key(&message.author) {
                problems.push(("forum_messages", "messages of an unknown member"));
            }
            let (id, seq) = (message.thread, message.seq);
            let last = latest.entry(id).or_insert((seq, message.created_at));
            if seq > last.0 {
                *last = (seq, message.created_at);
            }
            if message.starter != (message.seq == thread.starter)
                || message.starter
                    && (message.author, message.created_at) != (thread.author, thread.created_at)
            {
                problems.push(("forum_messages", "messages that differ from their thread"));
            }
            let write = if message.starter {
                ForumWrite::Post { thread: id }
            } else {
                *revisions.entry(id).or_default() += 1;
                let message = seq;
                ForumWrite::Reply {
                    thread: id,
                    message,
                }
            };
            writes.insert(write, Some((message.author, message.facts)));
        }
        let mut updates = HashMap::new();
        // The state after the last update of each thread.
        let mut states: HashMap<i64, (i64, State, Option<DateTime>)> = HashMap::new();
        for (write, origin) in self.audited.iter().chain(&self.queued) {
            let ForumWrite::Update { thread, revision } = *write else {
                continue;
            };
            if self.threads.contains_key(&thread) && writes.insert(*write, None).is_none() {
                *revisions.entry(thread).or_default() += 1;
                let state = origin.state.unwrap_or_default();
                *updates.entry((thread, origin.actor, state)).or_default() += 1;
                let update = (revision, state, origin.archives_at);
                let last = states.entry(thread).or_insert(update);
                if revision > last.0 {
                    *last = update;
                }
            }
        }
        for update in updates.keys().chain(self.updates_answered.keys()) {
            let receipts = self.updates_answered.get(update);
            if self.threads.contains_key(&update.0) && updates.get(update) != receipts {
                problems.push(("forum_nonces", "updates that differ from their receipt"));
            }
        }
        for (thread, facts) in &self.described {
            match self.threads.get(thread) {
                Some(thread) if thread.facts != *facts => {
                    problems.push(("forum_threads", "threads that differ from their receipts"));
                }
                _ => {}
            }
        }
        let mut order = self.queued_order;
        for (id, thread) in &self.threads {
            if !self.people.contains_key(&thread.author) {
                problems.push(("forum_threads", "threads of an unknown member"));
            }
            if !channels.contains(&thread.channel) {
                problems.push(("forum_threads", "threads in an unknown channel"));
            }
            if let Entry::Vacant(post) = writes.entry(ForumWrite::Post { thread: *id }) {
                problems.push(("forum_messages", "first messages that are missing"));
                post.insert(None);
            }
            let first = self.audited.get(&ForumWrite::Post { thread: *id });
            let first = first.and_then(|origin| origin.state).unwrap_or_default();
            let mut state = states.get(id).map_or(first, |last| last.1);
            // The last message opens it and starts its time again, unless an
            // update came later.
            let update = self.thread_updates.get(id);
            let update = states.contains_key(id)
                && update.is_none_or(|last| last.1 >= thread.activity_order);
            let mut archives_at = states.get(id).and_then(|last| last.2);
            if thread.text && !update {
                state.archived = false;
                let minutes = state.auto_archive;
                archives_at = minutes.map(|m| AutoArchive::after(m, thread.activity_at).at);
            }
            if (state, archives_at) != (thread.state, thread.archives_at) {
                problems.push((
                    "forum_threads",
                    "threads that differ from their last update",
                ));
            }
            // Every reply and every update raises the revision by one.
            if revisions.get(id).copied().unwrap_or(0) != thread.revision
                || latest.get(id) != Some(&(thread.activity_order, thread.activity_at))
            {
                problems.push(("forum_threads", "threads with replies or updates missing"));
            }
            if thread
                .source
                .is_some_and(|seq| self.thread_sources.get(&(thread.channel, seq)) != Some(id))
            {
                problems.push(("thread_sources", "source links that are missing"));
            }
            order = order.max(thread.activity_order).max(thread.created_order);
        }

        let mut inside: HashMap<i64, usize> = HashMap::new();
        // The last change of each member in each thread.
        let mut last: HashMap<(i64, Name), &MemberStep> = HashMap::new();
        let mut started = HashSet::new();
        let steps = self.member_steps.iter().map(|step| ("audit", &step.entry));
        let entries = self.thread_members.iter().map(|entry| (MEMBERS, entry));
        for (place, entry) in entries.chain(steps) {
            let thread = self.threads.get(&entry.thread);
            if !thread.is_some_and(|thread| {
                thread.channel == entry.channel && thread.state.invitable.is_some()
            }) {
                problems.push((place, "members of a private thread that is missing"));
            }
        }
        for step in &self.member_steps {
            order = order.max(step.order);
            started.insert((step.entry.thread, step.order, step.entry.member));
            let last = last
                .entry((step.entry.thread, step.entry.member))
                .or_insert(step);
            if step.order > last.order {
                *last = step;
            }
        }
        for (id, thread) in &self.threads {
            let author = (*id, thread.starter, thread.author);
            if thread.state.invitable.is_some() && !started.contains(&author) {
                problems.push(("audit", "private threads whose author never came in"));
            }
        }
        for entry in &self.thread_members {
            let person = self.people.get(&entry.member);
            let step = last.remove(&(entry.thread, entry.member));
            if !step.is_some_and(|step| step.inside && step.entry == *entry) {
                problems.push((MEMBERS, "members who differ from the audit history"));
            }
            if person.is_some_and(|person| person.active && person.generation == entry.generation) {
                *inside.entry(entry.thread).or_default() += 1;
            }
        }
        for step in last.values().filter(|step| step.inside) {
            let person = self.people.get(&step.entry.member);
            if person
                .is_some_and(|person| person.active && person.generation == step.entry.generation)
            {
                problems.push((MEMBERS, "members who are missing"));
            }
        }
        for _ in inside.values().filter(|count| **count > MAX_IN_THREAD) {
            problems.push((MEMBERS, "threads with more than 100 members"));
        }

        for ((channel, seq), id) in &self.thread_sources {
            let key = (*channel, *seq);
            if self
                .threads
                .get(id)
                .is_none_or(|thread| (thread.channel, thread.source) != (*channel, Some(*seq)))
                || !(self.messages.contains_key(&key) || self.deleted.contains_key(&key))
            {
                problems.push((
                    "thread_sources",
                    "source links without their thread or message",
                ));
            }
        }

        for (write, message) in &writes {
            let thread = self.threads.get(&write.thread());
            for (name, rows) in [("audit", &self.audited), ("outbox", &self.queued)] {
                let Some((origin, thread)) = rows.get(write).zip(thread) else {
                    continue;
                };
                if (origin.channel, origin.private) != (thread.channel, thread.private)
                    || message.is_some_and(|(author, _)| author != origin.actor)
                {
                    problems.push((name, "forum writes that differ from their thread"));
                }
            }
            match (self.audited.get(write), self.queued.get(write)) {
                (Some(audit), Some(queued)) if audit != queued => {
                    problems.push(("outbox", "forum writes that differ from the audit history"));
                }
                (Some(_), Some(_)) => {}
                (None, _) => problems.push(("audit", "forum writes that are missing")),
                (_, None) => problems.push(("outbox", "forum writes that are missing")),
            }
            if matches!(write, ForumWrite::Update { .. }) {
                continue;
            }
            match self.answered.get(write) {
                None => problems.push(("forum_nonces", "forum writes without a receipt")),
                Some(answer) if answer.count != 1 => {
                    problems.push(("forum_nonces", "forum writes with two receipts"));
                }
                Some(answer) if message.is_some_and(|(_, facts)| facts != answer.message) => {
                    problems.push(("forum_messages", "messages that differ from their receipt"));
                }
                Some(_) => {}
            }
        }
        let recorded = self.audited.keys().chain(self.queued.keys());
        for write in recorded.chain(self.answered.keys()) {
            if !writes.contains_key(write) {
                problems.push(match write {
                    ForumWrite::Reply { .. } => ("forum_messages", "replies that are missing"),
                    _ => ("forum_threads", "threads that are missing"),
                });
            }
        }
        for (thread, ..) in self.updates_answered.keys() {
            if !self.threads.contains_key(thread) {
                problems.push(("forum_threads", "threads that are missing"));
            }
        }

        // Every message, every change of one and every forum write advanced the
        // counter in its own transaction: a new thread by two, everything else by
        // one or more. A counter that is too low would give the next thread an ID
        // in use. Other writes move it too, and forum numbers follow the clock,
        // so one that is higher says nothing.
        let used = self.messages.len()
            + self.deleted.len()
            + self.logged.len()
            // One that took nothing away is not in the log.
            + self.removals.len().saturating_sub(self.removed_reactions.len())
            + 2 * self.threads.len()
            + revisions.values().sum::<i64>() as usize;
        if self
            .counter
            .is_some_and(|counter| counter < order.max(used as i64))
        {
            problems.push(("chat_counters", "a counter lower than the rows it counted"));
        }
        problems
    }

    /// The attachment files that uploads need, by SHA-256 and size.
    fn files(&self) -> BTreeMap<(String, i64), Vec<String>> {
        // Uploads of the same content share a file.
        let mut files: BTreeMap<_, Vec<_>> = BTreeMap::new();
        for (id, upload) in &self.uploads {
            if upload.in_file && !upload.revoked {
                let Details { sha256, size, .. } = &upload.details;
                let uploads = files.entry((sha256.clone(), *size)).or_default();
                uploads.push(id.clone());
            }
        }
        files
    }

    /// What all of them take on a disk, in blocks of 4 KiB, and how many there
    /// are. A size that no file can have is damage, and that file is not read.
    pub(in crate::worker) fn files_on_disk(&self) -> (u64, u64) {
        let sizes = self.files().into_keys();
        let sizes = sizes.filter_map(|(_, size)| usize::try_from(size).ok());
        let sizes = sizes.filter(|size| *size <= attachment::MAX_BYTES);
        sizes.fold((0, 0), |(bytes, count), size| {
            (bytes + size.next_multiple_of(4096) as u64, count + 1)
        })
    }

    /// Read every attachment file, and compare the content of all uploads with
    /// their rows and with the requests that made them. `read` must only return
    /// content that has this SHA-256 and size. A refusal stops everything.
    pub(in crate::worker) fn read_files(
        &mut self,
        mut read: impl FnMut(&str, usize) -> Result<io::Result<Vec<u8>>, Refusal>,
    ) -> Result<(), Refusal> {
        let mut problems = Vec::new();
        let authors: HashMap<_, _> = (self.upload_receipts.iter())
            .map(|receipt| (receipt.file.as_str(), receipt.author.as_str()))
            .collect();
        for ((digest, size), uploads) in self.files() {
            let bytes = match read(&digest, usize::try_from(size).unwrap_or(0))? {
                Ok(bytes) => bytes,
                Err(error) => {
                    let what = match error.kind() {
                        io::ErrorKind::NotFound => "files that are missing",
                        // The worker also refuses a file that others can read.
                        io::ErrorKind::InvalidData => "files that are damaged or not private",
                        // A bad disk, or a file of another user.
                        _ => "files that cannot be opened or read",
                    };
                    problems.push(("attachments", what));
                    continue;
                }
            };
            self.files += 1;
            let data = STANDARD.encode(bytes);
            for id in &uploads {
                let author = authors.get(id.as_str());
                if let Some((upload, author)) = self.uploads.get_mut(id).zip(author) {
                    let request = upload.request(self.layout.scope, id, author, &data);
                    upload.request = request.ok();
                }
            }
        }
        self.add(problems);
        self.compare_content();
        Ok(())
    }

    pub(in crate::worker::verify) fn skip_files(&mut self) {
        for _ in self.files() {
            self.unchecked(
                "attachments",
                "files, because INTERCORD_ATTACHMENT_OBJECT_DIR is not set",
            );
        }
        self.compare_content();
    }

    /// Of the files that were there before the rows were read.
    pub(in crate::worker::verify) fn note_strays(&mut self, listed: io::Result<Vec<String>>) {
        let Ok(listed) = listed else {
            return self.unchecked("attachments", "whether files have an upload");
        };
        // The file of a withdrawn upload stays until a clean-up.
        let known: HashSet<_> = (self.uploads.values())
            .map(|upload| &upload.details.sha256)
            .chain(self.withdrawn.values().flatten())
            .collect();
        let strays = listed.iter().filter(|file| !known.contains(file)).count();
        for _ in 0..strays {
            self.note("attachments", "files without an upload");
        }
    }

    fn compare_content(&mut self) {
        let mut problems = Vec::new();
        for receipt in &self.upload_receipts {
            let upload = self.uploads.get(&receipt.file);
            let Some((upload, request)) =
                upload.and_then(|upload| Some((upload, upload.request.as_ref()?)))
            else {
                continue;
            };
            let named = || {
                attachment::own_id(self.layout.scope, &receipt.author, &receipt.nonce, request)
                    .is_ok_and(|id| id == receipt.file)
            };
            if receipt.hash != *request || !(upload.named_by_content || named()) {
                problems.push(("attachments", "uploads that differ from their receipt"));
            }
        }
        self.add(problems);
    }
}

/// What to call a message that is gone, by the newest one of each channel.
fn missing(newest: HashMap<Name, i64>) -> impl Fn(&(Name, i64)) -> &'static str {
    move |(channel, seq)| match newest.get(channel) {
        Some(last) if seq < last => "messages that are missing",
        _ => NEWEST_MESSAGES,
    }
}

/// Before 2026-12-26, a member who joined again started with timeout zero.
fn restarted(earlier: &TimeoutStep, later: &TimeoutStep) -> bool {
    later.revision == 0 && later.generation > earlier.generation
}

impl ForumWrite {
    fn thread(&self) -> i64 {
        match *self {
            Self::Post { thread } | Self::Reply { thread, .. } | Self::Update { thread, .. } => {
                thread
            }
        }
    }
}

impl Upload {
    /// The hash of the request that made this upload, from its content.
    pub(super) fn request(
        &self,
        scope: Scope,
        id: &str,
        author: &str,
        data: &str,
    ) -> MongoResult<String> {
        let Details {
            filename,
            content_type,
            ..
        } = &self.details;
        let hash =
            |scoped| attachment::request_hash(&self.channel, filename, content_type, data, scoped);
        let plain = hash(false)?;
        if self.named_by_content || attachment::own_id(scope, author, &self.nonce, &plain)? == id {
            return Ok(plain);
        }
        // Only the first workers that made an ID from the request sent the flag.
        hash(true)
    }
}
