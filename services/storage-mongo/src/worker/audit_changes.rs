//! What a change of roles or channels did, for its entry in the audit log.
//!
//! All of these commands turn one stored configuration into another, so the two
//! are compared and no command has to list its own changes.
use super::audit_log::{Action, Change, Scalar};
use super::{corrupt, MongoResult};
use intercord_storage::roles::{self, Channel, Config, ForumTag, Overwrite, Role};
use mongodb::bson::Bson;
use std::collections::{BTreeMap, BTreeSet};

pub(super) type Pair<'a, T> = (Option<&'a T>, Option<&'a T>);
/// What was done, to what, and how.
type Found = (Action, Option<String>, Vec<Change>);

/// One field of something that may be new or gone.
pub(super) fn field<T, V: PartialEq + Into<Scalar>>(
    key: &str,
    (before, after): Pair<'_, T>,
    read: impl Fn(&T) -> Option<V>,
) -> Option<Change> {
    let (old, new) = (before.and_then(&read), after.and_then(&read));
    (old != new).then(|| Change::new(key, old, new))
}

fn role(pair: Pair<'_, Role>) -> Vec<Change> {
    [
        field("name", pair, |role| Some(role.name.clone())),
        field("permissions", pair, |role| {
            Some(role.permissions.to_string())
        }),
        field("color", pair, |role| role.color.clone()),
        field("hoist", pair, |role| Some(role.hoist)),
        field("position", pair, |role| Some(i64::from(role.position))),
    ]
    .into_iter()
    .flatten()
    .collect()
}

fn tag_names(tags: &[ForumTag]) -> String {
    let name = |tag: &ForumTag| {
        let mut name = tag.name.clone();
        for (set, mark) in [
            (tag.required, " (required)"),
            (tag.restricted, " (moderated)"),
        ] {
            name.push_str(if set { mark } else { "" });
        }
        name
    };
    tags.iter().map(name).collect::<Vec<_>>().join(", ")
}

type Rules<'a> = BTreeMap<(&'a str, &'a str, Option<i64>), &'a Overwrite>;

/// The rules that decide about a channel, its category's if it follows that.
fn rules<'a>(config: &'a Config, channel: Option<&'a Channel>) -> MongoResult<Rules<'a>> {
    let found = channel.map_or(Ok(&[][..]), |channel| {
        roles::channel_overwrites(config, channel)
    });
    let keyed = |rule: &'a Overwrite| ((&*rule.kind, &*rule.id, rule.generation), rule);
    Ok(found.map_err(|_| corrupt())?.iter().map(keyed).collect())
}

fn channel(before: &Config, after: &Config, id: &str) -> MongoResult<Vec<Change>> {
    let pair = (named(&before.channels, id), named(&after.channels, id));
    let mut changes: Vec<_> = [
        field("name", pair, |channel| Some(channel.name.clone())),
        field("type", pair, |channel| Some(channel.kind.clone())),
        field("parent_id", pair, |channel| channel.parent_id.clone()),
        field("position", pair, |channel| {
            Some(i64::from(channel.position))
        }),
        field("topic", pair, |channel| channel.topic.clone()),
        field("rate_limit_per_user", pair, |channel| {
            Some(i64::from(channel.slowmode_seconds))
        }),
        field("guidelines", pair, |channel| {
            Some(channel.forum.as_ref()?.guidelines.clone())
        }),
        field("synced", pair, |channel| {
            Some(channel.permissions_mode == "category")
        }),
    ]
    .into_iter()
    .flatten()
    .collect();
    // Compared as they are: a tag can change without its name.
    let tags = |channel: Option<&Channel>| Some(channel?.forum.as_ref()?.tags.clone());
    let (old, new) = (tags(pair.0), tags(pair.1));
    if old != new {
        let [old, new] = [old, new].map(|tags| tags.as_deref().map(tag_names));
        changes.push(Change::new("available_tags", old, new));
    }
    let (old, new) = (rules(before, pair.0)?, rules(after, pair.1)?);
    for key in old.keys().chain(new.keys()).collect::<BTreeSet<_>>() {
        let pair = (old.get(key).copied(), new.get(key).copied());
        let bits = [
            field("allow", pair, |rule| Some(rule.allow.to_string())),
            field("deny", pair, |rule| Some(rule.deny.to_string())),
        ];
        changes.extend(bits.into_iter().flatten().map(|change| change.about(key.1)));
    }
    Ok(changes)
}

trait Named {
    fn id(&self) -> &str;
}
impl Named for Role {
    fn id(&self) -> &str {
        &self.id
    }
}
impl Named for Channel {
    fn id(&self) -> &str {
        &self.id
    }
}

fn named<'a, T: Named>(list: &'a [T], id: &str) -> Option<&'a T> {
    list.iter().find(|one| one.id() == id)
}

fn ids<'a, T: Named>(before: &'a [T], after: &'a [T]) -> BTreeSet<&'a str> {
    before.iter().chain(after).map(Named::id).collect()
}

/// Every difference between two configurations, each with what it belongs to.
pub(super) fn all(before: &Config, after: &Config) -> MongoResult<Vec<Change>> {
    let mut changes = members(before, after);
    for id in ids(&before.roles, &after.roles) {
        let found = role((named(&before.roles, id), named(&after.roles, id)));
        changes.extend(found.into_iter().map(|change| change.of(id)));
    }
    for id in ids(&before.channels, &after.channels) {
        let found = channel(before, after, id)?;
        changes.extend(found.into_iter().map(|change| change.of(id)));
    }
    Ok(changes)
}

/// The roles that members got and lost, with Discord's keys.
fn members(before: &Config, after: &Config) -> Vec<Change> {
    let [old, new] = [before, after].map(|config| {
        let held = config.assignments.iter().flat_map(|row| {
            let roles = row.role_ids.iter();
            roles.map(move |role| (&*row.member, row.generation, &**role))
        });
        held.collect::<BTreeSet<_>>()
    });
    let list = |key: &'static str, held: Vec<&(&str, i64, &str)>, config: &Config| {
        let change = |(member, _, role): &(&str, i64, &str)| {
            let name = named(&config.roles, role).map(|role| role.name.clone());
            let name = name.unwrap_or_else(|| (*role).to_owned());
            Change::new(key, None, Some(name)).of(member).about(role)
        };
        held.into_iter().map(change).collect::<Vec<_>>()
    };
    let mut changes = list("$add", new.difference(&old).collect(), after);
    changes.extend(list("$remove", old.difference(&new).collect(), before));
    changes
}

/// One role command, by the values in its receipt.
pub(super) fn role_command(
    current: &Config,
    next: &Config,
    before: &Bson,
    after: &Bson,
) -> MongoResult<Found> {
    let text =
        |value: &Bson, field: &str| Some(value.as_document()?.get_str(field).ok()?.to_owned());
    if let Some(member) = text(after, "member") {
        let mut changes = members(current, next);
        changes.iter_mut().for_each(|change| change.id = None);
        return Ok((Action::MemberRoles, Some(member), changes));
    }
    let action = match (before, after) {
        (Bson::Array(_), _) => return Ok((Action::RoleOrder, None, all(current, next)?)),
        (Bson::Null, _) => Action::RoleCreate,
        (_, Bson::Null) => Action::RoleDelete,
        _ => Action::RoleUpdate,
    };
    let id = text(after, "id").or_else(|| text(before, "id"));
    let id = id.ok_or_else(corrupt)?;
    let changes = role((named(&current.roles, &id), named(&next.roles, &id)));
    Ok((action, Some(id), changes))
}

/// One channel command. Discord tells apart what kind of change it was.
pub(super) fn channel_command(before: &Config, after: &Config, id: &str) -> MongoResult<Found> {
    let mut changes = channel(before, after, id)?;
    let found = |action, changes| Ok((action, Some(id.to_owned()), changes));
    if named(&before.channels, id).is_none() {
        return found(Action::ChannelCreate, changes);
    }
    if named(&after.channels, id).is_none() {
        return found(Action::ChannelDelete, changes);
    }
    let any = |changes: &[Change], key: &str| changes.iter().any(|change| change.key == key);
    if !changes.is_empty() && changes.iter().all(|change| change.key == "position") {
        return found(Action::ChannelOrder, changes);
    }
    if !any(&changes, "parent_id") {
        // Each save numbers the channels anew, which is not what was asked for.
        changes.retain(|change| change.key != "position");
    }
    let rules = changes.iter().filter(|change| change.about.is_some());
    let other = |change: &Change| change.about.is_none() && change.key != "synced";
    let action = if changes.iter().any(other) {
        Action::ChannelUpdate
    } else if rules.clone().count() > 0 && rules.clone().all(|change| change.old.is_none()) {
        Action::RuleCreate
    } else if rules.clone().count() > 0 && rules.clone().all(|change| change.new.is_none()) {
        Action::RuleDelete
    } else {
        Action::RuleUpdate
    };
    found(action, changes)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// No command can store this today: leaving removes the rules of a member.
    /// Should one stay, the log must not hide that it is replaced.
    #[test]
    fn a_rule_of_an_earlier_membership_is_another_rule() {
        let config = |generation| Config {
            revision: 1,
            roles: vec![],
            assignments: vec![],
            channels: vec![Channel {
                id: "general".into(),
                name: "general".into(),
                kind: "text".into(),
                parent_id: None,
                position: 0,
                topic: None,
                slowmode_seconds: 0,
                permissions_mode: "custom".into(),
                overwrites: vec![Overwrite {
                    kind: "member".into(),
                    id: "m".into(),
                    generation: Some(generation),
                    allow: 1024,
                    deny: 0,
                }],
                forum: None,
            }],
        };
        assert_eq!(channel(&config(1), &config(1), "general").unwrap(), []);
        let side = |key, old: Option<&str>, new: Option<&str>| {
            Change::new(key, old.map(str::to_owned), new.map(str::to_owned)).about("m")
        };
        assert_eq!(
            channel(&config(1), &config(3), "general").unwrap(),
            [
                side("allow", Some("1024"), None),
                side("deny", Some("0"), None),
                side("allow", None, Some("1024")),
                side("deny", None, Some("0")),
            ]
        );
    }
}
