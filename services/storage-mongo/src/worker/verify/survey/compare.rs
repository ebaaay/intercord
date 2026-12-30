//! Compare the rows with each other, once all have been read.
use super::{Change, Name, Survey, TimeoutStep, NO_ROW, UNREADABLE};
use crate::worker::{upgrade, MAX_MEMBERS};
use intercord_storage::roles::{self, Config, Role};
use std::collections::{HashMap, HashSet};

/// The collection that is damaged, and how.
type Problem = (&'static str, &'static str);

impl Survey<'_> {
    pub(in crate::worker::verify) fn compare(&mut self) {
        for (collection, what) in self.older_data() {
            self.note(collection, what);
        }
        for (collection, what) in self.set_by_hand() {
            self.note(collection, what);
        }
        // Lost rows look the same, but the worker refuses to start either way.
        if !upgrade::complete(&self.upgrades) {
            self.unchecked(
                "upgrades",
                "what --upgrade changes, because it has not finished",
            );
        }
        let problems = [
            self.single_rows(),
            self.settings(),
            self.roles(),
            self.people(),
            self.owner(),
            self.moderation(),
            self.bans(),
            self.profiles(),
            self.invites(),
        ];
        self.add(problems.into_iter().flatten());
    }

    /// What workers from before 2026-12-26 stored differently, and the worker
    /// still accepts.
    fn older_data(&self) -> Vec<Problem> {
        let mut found = Vec::new();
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
        found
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
            found.push((
                "community_settings",
                "values that differ from the last save, so changed by hand or damaged",
            ));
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

    /// Each change of one role or channel also has a row that every change of
    /// `role_config` leaves. If there are more of those, something replaced the
    /// roles or channels as a whole and left no word about what it did. Only
    /// without that, the changes say what must be there. Making a role moves the
    /// others up, so the position says nothing.
    fn single_roles(&self, config: &Config) -> Vec<Problem> {
        let mut problems = Vec::new();
        let edits = self.role_edits.iter();
        let edits = edits.filter(|(before, after)| before != after).count();
        let single =
            edits + self.role_moves + self.kept_channels.len() + self.deleted_channels.len();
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
        problems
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

    /// Whether a channel exists or was removed on purpose.
    fn known_channels(&self) -> HashSet<Name> {
        let channels = self.config.iter().flat_map(|config| &config.channels);
        channels
            .filter_map(|channel| self.names.get(&channel.id))
            .chain(self.removed.keys())
            .copied()
            .collect()
    }
}

/// Before 2026-12-26, a member who joined again started with timeout zero.
fn restarted(earlier: &TimeoutStep, later: &TimeoutStep) -> bool {
    later.revision == 0 && later.generation > earlier.generation
}
