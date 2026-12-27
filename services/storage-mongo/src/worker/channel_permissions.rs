//! Reading and changing who can do what in one channel or category.
//!
//! As in Discord, this needs the right to manage roles as well, and a member can
//! only allow or deny what they have themselves in that channel. Otherwise they
//! could give it to themselves or take it from everyone.
use super::{
    access::{Access, Policy},
    channel_commands::{effective, unchanged, ManageChannels, Manager, Request},
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise, rows, valid_id,
    wire::{request, Digest},
    Failure, Reply,
};
use intercord_storage::{
    admission::{Member, Membership},
    roles::{self, Channel, Overwrite},
};
use mongodb::error::{Error, Result as MongoResult};
use serde::{de::Error as _, Deserialize, Deserializer};
use serde_json::{json, Value};
use std::collections::BTreeMap;

/// Rights that count for the whole community only. A rule for one channel would do
/// nothing now, and could come alive in a later version.
const EVERYWHERE: u64 = roles::ADMINISTRATOR | roles::MANAGE_CHANNELS | roles::MANAGE_ROLES;

/// Roles and members that one request can change.
const MAX_CHANGES: usize = 50;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ChannelPermissions {
    pub session: Digest,
    pub channel: String,
}

request!(
    ChannelPermissions,
    "channel_permissions",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help" }
);

/// Permission bits as a decimal string without a sign or leading zeros.
#[derive(Clone, Copy, PartialEq, Eq)]
struct Bits(u64);

impl<'de> Deserialize<'de> for Bits {
    fn deserialize<D: Deserializer<'de>>(input: D) -> Result<Self, D::Error> {
        let raw = String::deserialize(input)?;
        let bits = raw.parse::<u64>().ok();
        bits.filter(|bits| bits.to_string() == raw)
            .map(Self)
            .ok_or_else(|| D::Error::custom("invalid permission bits"))
    }
}

/// What a channel allows and denies one role or member. Nothing for either is
/// the same as no entry.
#[derive(Clone, Copy, Deserialize, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub(super) struct Rule {
    allow: Bits,
    deny: Bits,
}

const NO_RULE: Rule = Rule {
    allow: Bits(0),
    deny: Bits(0),
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct PermissionEdit {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    from: Rule,
    to: Rule,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct UpdatePermissions {
    pub session: Digest,
    pub channel: String,
    pub changes: Vec<PermissionEdit>,
    pub request_id: String,
}

request!(
    UpdatePermissions,
    "update_channel_permissions",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help",
        "changes": [{"type": "role", "id": "everyone", "from": {"allow": "0", "deny": "0"},
            "to": {"allow": "0", "deny": "1024"}}],
        "request_id": "req-1" }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SeenRule {
    #[serde(rename = "type")]
    kind: String,
    id: String,
    allow: Bits,
    deny: Bits,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct SyncChannel {
    pub session: Digest,
    pub channel: String,
    /// The channel's own rules that will be lost.
    pub from: Vec<SeenRule>,
    pub request_id: String,
}

request!(
    SyncChannel,
    "sync_channel_permissions",
    optional: [],
    example: { "session": "b".repeat(64), "channel": "help",
        "from": [{"type": "role", "id": "everyone", "allow": "0", "deny": "1024"}],
        "request_id": "req-1" }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<ChannelPermissions>(),
        member::<UpdatePermissions>(),
        member::<SyncChannel>(),
    ],
    collections: &[],
};

/// The owner, or a member with `ADMINISTRATOR` or both `MANAGE_CHANNELS` and
/// `MANAGE_ROLES`.
pub(super) struct ManagePermissions;

impl Policy for ManagePermissions {
    const ACCESS: Access = Access::Permission;
    type Granted = Manager;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Manager, Failure>> {
        let granted = ManageChannels.check(ctx)?;
        Ok(granted.and_then(|manager| {
            if manager.holds(ctx.actor, roles::MANAGE_ROLES) {
                Ok(manager)
            } else {
                Err(Failure::Denied)
            }
        }))
    }
}

type Rules = BTreeMap<(String, String), Rule>;

/// One entry for each role or member. The same person has one key here, whatever
/// membership the stored entry is bound to.
fn rules(overwrites: &[Overwrite]) -> Rules {
    overwrites
        .iter()
        .map(|entry| {
            let rule = Rule {
                allow: Bits(entry.allow),
                deny: Bits(entry.deny),
            };
            ((entry.kind.clone(), entry.id.clone()), rule)
        })
        .filter(|(_, rule)| *rule != NO_RULE)
        .collect()
}

/// Every bit whose answer differs for some role or member.
fn difference(before: &Rules, after: &Rules) -> u64 {
    before.keys().chain(after.keys()).fold(0, |bits, key| {
        let [old, new] = [before, after].map(|rules| rules.get(key).copied().unwrap_or(NO_RULE));
        bits | (old.allow.0 ^ new.allow.0) | (old.deny.0 ^ new.deny.0)
    })
}

/// Save new rules for a channel, unless they change something that the member
/// may not decide about.
fn save(
    ctx: &mut Context<'_>,
    manager: &Manager,
    request: &Request<'_>,
    stored: &Channel,
    changed: Channel,
    after: &[Overwrite],
) -> MongoResult<Reply> {
    let before = rules(&effective(&manager.config, stored)?);
    let touched = difference(&before, &rules(after));
    if touched & !manager.bits(ctx, stored) != 0 {
        return Ok(Err(Failure::Denied));
    }
    let mut channels = manager.ordered();
    for channel in &mut channels {
        if channel.id == changed.id {
            channel.clone_from(&changed);
        }
    }
    request.save(ctx, manager, &stored.id, channels)
}

impl MemberCommand for ChannelPermissions {
    type Input = Self;
    type Policy = ManagePermissions;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManagePermissions {
        ManagePermissions
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let Some(channel) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        let own = manager.bits(ctx, channel);
        let entries = rules(&effective(&manager.config, channel)?)
            .into_iter()
            .map(|((kind, id), rule)| {
                json!({"type": kind, "id": id, "allow": rule.allow.0.to_string(),
                    "deny": rule.deny.0.to_string()})
            })
            .collect::<Vec<_>>();
        let roles = manager.config.roles.iter();
        Ok(Ok(json!({
            "ok": true,
            "id": channel.id,
            "name": channel.name,
            "type": channel.kind,
            "parent": channel.parent_id,
            "synced": channel.permissions_mode == "category",
            "rules": entries,
            // What each role may do in the whole community, for the value that a
            // channel inherits, and what this member may change.
            "roles": roles
                .map(|role| json!({"id": role.id, "permissions": role.permissions.to_string()}))
                .collect::<Vec<_>>(),
            "own": own.to_string()
        })))
    }
}

fn valid_target(kind: &str, id: &str) -> bool {
    match kind {
        "role" => valid_id(id),
        "member" => pairwise(id),
        _ => false,
    }
}

impl MemberCommand for UpdatePermissions {
    type Input = Self;
    type Policy = ManagePermissions;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        let mut targets = self
            .changes
            .iter()
            .map(|edit| (edit.kind.as_str(), edit.id.as_str()))
            .collect::<Vec<_>>();
        targets.sort_unstable();
        targets.dedup();
        if !valid_id(&self.channel)
            || !(1..=MAX_CHANGES).contains(&self.changes.len())
            || targets.len() != self.changes.len()
            || !self.changes.iter().all(|edit| {
                let Rule { allow, deny } = edit.to;
                // A rule that has them already may stay or go.
                let new = allow.0 & !edit.from.allow.0 | deny.0 & !edit.from.deny.0;
                valid_target(&edit.kind, &edit.id) && allow.0 & deny.0 == 0 && new & EVERYWHERE == 0
            })
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManagePermissions {
        ManagePermissions
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let rule = |rule: Rule| json!([rule.allow.0, rule.deny.0]);
        let edits = input
            .changes
            .iter()
            .map(|edit| json!([edit.kind, edit.id, rule(edit.from), rule(edit.to)]))
            .collect::<Vec<Value>>();
        let content = json!([input.channel, edits]);
        let request = Request::new(&input.request_id, "permissions", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(stored) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        let mut overwrites = effective(&manager.config, stored)?;
        let current = rules(&overwrites);
        for edit in &input.changes {
            let key = (edit.kind.clone(), edit.id.clone());
            let now = current.get(&key).copied().unwrap_or(NO_RULE);
            if now != edit.from && now != edit.to {
                return Ok(Err(Failure::Conflict));
            }
            overwrites.retain(|entry| entry.kind != edit.kind || entry.id != edit.id);
            if edit.to == NO_RULE {
                continue;
            }
            // Someone may have deleted the role, or the member may have left.
            let generation = if edit.kind == "member" {
                let Some(generation) = active_generation(ctx, &edit.id)? else {
                    return Ok(Err(Failure::Conflict));
                };
                Some(generation)
            } else {
                if !manager.config.roles.iter().any(|role| role.id == edit.id) {
                    return Ok(Err(Failure::Conflict));
                }
                None
            };
            overwrites.push(Overwrite {
                kind: edit.kind.clone(),
                id: edit.id.clone(),
                generation,
                allow: edit.to.allow.0,
                deny: edit.to.deny.0,
            });
        }
        if overwrites.len() > roles::MAX_OVERWRITES {
            return Ok(Err(Failure::Invalid));
        }
        if rules(&overwrites) == current {
            return Ok(Ok(unchanged(&input.channel, false)));
        }
        // From here on the channel has its own rules, as in Discord.
        let mut changed = stored.clone();
        changed.permissions_mode = "custom".into();
        changed.overwrites.clone_from(&overwrites);
        save(ctx, &manager, &request, stored, changed, &overwrites)
    }
}

fn active_generation(ctx: &mut Context<'_>, id: &str) -> MongoResult<Option<i64>> {
    let member = Member {
        scope: ctx.store.scope,
        id,
    };
    let row = ctx
        .store
        .read(ctx.session, "members", rows::member_key(member))?;
    Ok(
        match rows::membership(member, row.as_ref()).map_err(Error::custom)? {
            Membership::Active { generation, .. } => Some(generation),
            Membership::Inactive { .. } => None,
        },
    )
}

impl MemberCommand for SyncChannel {
    type Input = Self;
    type Policy = ManagePermissions;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.channel)
            || self.from.len() > roles::MAX_OVERWRITES
            || !self
                .from
                .iter()
                .all(|rule| valid_target(&rule.kind, &rule.id))
            || !valid_id(&self.request_id)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManagePermissions {
        ManagePermissions
    }

    fn run(input: &Self, ctx: &mut Context<'_>, manager: Manager) -> MongoResult<Reply> {
        let seen = input
            .from
            .iter()
            .map(|rule| {
                let bits = Rule {
                    allow: rule.allow,
                    deny: rule.deny,
                };
                ((rule.kind.clone(), rule.id.clone()), bits)
            })
            .collect::<Rules>();
        let listed = seen
            .iter()
            .map(|((kind, id), rule)| json!([kind, id, rule.allow.0, rule.deny.0]))
            .collect::<Vec<Value>>();
        let content = json!([input.channel, listed]);
        let request = Request::new(&input.request_id, "synchronized", &content);
        if let Some(reply) = request.completed(ctx)? {
            return Ok(reply);
        }
        let Some(stored) = manager.find(ctx, &input.channel) else {
            return Ok(Err(Failure::NotFound));
        };
        if stored.permissions_mode == "category" {
            return Ok(Ok(unchanged(&input.channel, false)));
        }
        if stored.parent_id.is_none() {
            return Ok(Err(Failure::Invalid));
        }
        // Nobody loses a rule that was not on the screen.
        if rules(&stored.overwrites) != seen {
            return Ok(Err(Failure::Conflict));
        }
        let mut changed = stored.clone();
        changed.permissions_mode = "category".into();
        changed.overwrites = vec![];
        let after = effective(&manager.config, &changed)?;
        save(ctx, &manager, &request, stored, changed, &after)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(id: &str, allow: u64, deny: u64) -> Overwrite {
        Overwrite {
            kind: "role".into(),
            id: id.into(),
            generation: None,
            allow,
            deny,
        }
    }

    #[test]
    fn a_difference_names_every_bit_that_changes_for_anyone() {
        let before = rules(&[entry("a", 1, 2), entry("b", 4, 0), entry("empty", 0, 0)]);
        assert_eq!(before.len(), 2);
        assert_eq!(difference(&before, &before), 0);
        // From allow to deny, a new entry and a removed one.
        let after = rules(&[entry("a", 2, 1), entry("c", 0, 8)]);
        assert_eq!(difference(&before, &after), 1 | 2 | 4 | 8);
        assert_eq!(difference(&after, &before), 1 | 2 | 4 | 8);
    }

    #[test]
    fn bits_have_one_exact_form() {
        let read = |raw: &str| serde_json::from_value::<Bits>(json!(raw)).ok();
        for good in ["0", "7", "18446744073709551615"] {
            assert_eq!(read(good).unwrap().0.to_string(), good);
        }
        for bad in ["", "+5", "007", "-1", " 1", "1.0", "18446744073709551616"] {
            assert!(read(bad).is_none(), "{bad:?}");
        }
        assert!(serde_json::from_value::<Bits>(json!(7)).is_err());
    }
}
