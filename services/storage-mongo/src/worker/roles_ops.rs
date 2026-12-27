//! Reading and replacing the stored roles, assignments and overwrites.
use super::{
    access::OwnerOnly,
    catalog::{forum_from_wire, forum_value, ChannelInput},
    chat::exact_key,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    rows,
    schema::collection,
    wire::{request, Digest},
    Failure, Reply,
};
use crate::{changed, Store, StoreError};
use intercord_storage::{
    admission::{Member, Membership},
    roles::{self, Action, Assignment, Channel, Config, MemberRights, Overwrite, Role},
};
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeSet, HashMap, HashSet};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Roles {
    pub session: Digest,
}

request!(
    Roles,
    "roles",
    optional: [],
    example: { "session": "b".repeat(64) }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplaceRoles {
    pub session: Digest,
    pub revision: i64,
    pub roles: Vec<RoleInput>,
    pub assignments: Vec<AssignmentInput>,
    pub channels: Vec<ChannelInput>,
}

request!(
    ReplaceRoles,
    "replace_roles",
    optional: ["channels.name", "channels.type", "channels.parentId", "channels.position", "channels.topic", "channels.slowmode", "channels.permissionsMode", "channels.overwrites", "channels.overwrites.generation", "channels.forum", "roles.color"],
    example: { "session": "b".repeat(64), "revision": 0,
        "roles": [{"id":"everyone","name":"@everyone","position":0,"color":"#ffffff",
            "hoist":false,"permissions":"68608"}],
        "assignments": [{"member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","generation":1,"roleIds":["helper"]}],
        "channels": [{"id":"help","name":"Help","type":"forum","parentId":"top","position":1,
            "topic":"Questions","slowmode":5,"permissionsMode":"custom",
            "overwrites":[{"type":"member","id":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","generation":1,"allow":"1024","deny":"0"}],
            "forum":{"guidelines":"Be kind.",
                "tags":[{"id":"bug","name":"Bug","required":true,"restricted":false}]}}] }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct RoleInput {
    pub id: String,
    pub name: String,
    pub position: u16,
    pub color: Option<String>,
    pub hoist: bool,
    pub permissions: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AssignmentInput {
    pub member: String,
    pub generation: i64,
    #[serde(rename = "roleIds")]
    pub role_ids: Vec<String>,
}

#[derive(Clone, Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct OverwriteInput {
    #[serde(rename = "type")]
    pub kind: String,
    pub id: String,
    pub generation: Option<i64>,
    pub allow: String,
    pub deny: String,
}

/// Members read in one query when a configuration is checked.
const CHECKED: usize = 1_000;

impl Store<'_> {
    /// The generation of each active member that a configuration names, in as
    /// few queries as possible: every command that needs a permission does this.
    fn active_generations(
        &self,
        session: &mut ClientSession,
        config: &Config,
    ) -> MongoResult<HashMap<String, i64>> {
        let named = config
            .assignments
            .iter()
            .map(|assignment| assignment.member.as_str())
            .chain(config.channels.iter().flat_map(|channel| {
                channel
                    .overwrites
                    .iter()
                    .filter(|overwrite| overwrite.kind == "member")
                    .map(|overwrite| overwrite.id.as_str())
            }))
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect::<Vec<_>>();
        let mut active = HashMap::new();
        for ids in named.chunks(CHECKED) {
            let scope = self.scope;
            let keys = ids
                .iter()
                .map(|id| rows::member_key(Member { scope, id }))
                .collect::<Vec<_>>();
            let mut cursor = self
                .db
                .collection::<Document>("members")
                .find(doc! {"_id": {"$in": keys}})
                .session(&mut *session)
                .run()?;
            for row in cursor.iter(session) {
                let row = row?;
                let id = row
                    .get_document("_id")
                    .and_then(|key| key.get_str("member"))
                    .map_err(|_| corrupt())?;
                let member = Member { scope, id };
                exact_key(&row, rows::member_key(member))?;
                // A damaged row is not an active member.
                if let Ok(Membership::Active { generation, .. }) =
                    rows::membership(member, Some(&row))
                {
                    active.insert(id.to_owned(), generation);
                }
            }
        }
        Ok(active)
    }

    /// Validate against the members' current generations. A failed read is not a
    /// verdict on the configuration: return it as it is, so that the driver sees
    /// its labels and can retry the transaction.
    fn validate_roles(
        &self,
        session: &mut ClientSession,
        config: &Config,
    ) -> MongoResult<Result<(), &'static str>> {
        let active = self.active_generations(session, config)?;
        Ok(roles::validate(config, |id| active.get(id).copied()))
    }

    pub(super) fn roles(&self, session: &mut ClientSession) -> MongoResult<Config> {
        let row = self
            .read(session, "role_config", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let config = rows::role_config(self.scope, &row).map_err(Error::custom)?;
        self.validate_roles(session, &config)?
            .map_err(|_| corrupt())?;
        Ok(config)
    }

    /// What decides one active member's rights, in the community and in one
    /// channel. MongoDB selects it, so this neither reads other members nor
    /// receives their entries. `generation` must be the member's current one,
    /// which dispatch has checked in the same transaction.
    ///
    /// Nothing here is kept for later: every command reads it again, so a right
    /// that was taken away is gone with the commit that took it.
    pub(super) fn rights(
        &self,
        session: &mut ClientSession,
        (member, generation): (&str, i64),
        channel: Option<&str>,
    ) -> MongoResult<MemberRights> {
        let (owner, owner_generation) = self.ownership_binding(session)?;
        self.still_wanted()?;
        let key = rows::key(self.scope);
        let row = self
            .db
            .collection::<Document>("role_config")
            .find_one(doc! {"_id": &key})
            .projection(rows::role_config_part(member, channel))
            .session(&mut *session)
            .run()?
            .ok_or_else(corrupt)?;
        let part = rows::role_config(self.scope, &row).map_err(Error::custom)?;
        MemberRights::new(
            part,
            (member, generation),
            (&owner, owner_generation),
            channel,
        )
        .map_err(|_| corrupt())
    }

    pub(super) fn replace_roles(
        &self,
        session: &mut ClientSession,
        config: &Config,
        next: &Config,
    ) -> MongoResult<()> {
        self.validate_roles(session, next)?
            .map_err(|_| Error::custom(StoreError::Invalid))?;
        self.departure_fence(session)?;
        let mut stored = next.clone();
        stored.revision = config
            .revision
            .checked_add(1)
            .filter(|revision| *revision <= roles::MAX_REVISION)
            .ok_or_else(corrupt)?;
        changed(
            self.db
                .collection::<Document>("role_config")
                .replace_one(
                    doc! {"_id": rows::key(self.scope), "revision": config.revision},
                    rows::role_config_row(self.scope, &stored),
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.db
            .collection::<Document>("audit")
            .insert_one(
                doc! {"_id": {"origin": self.scope.origin, "community": self.scope.community_id,
                "event": "roles", "revision": stored.revision}, "event": "roles"},
            )
            .session(session)
            .run()?;
        Ok(())
    }
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<ReplaceRoles>(), member::<Roles>()],
    collections: &[collection("role_config")],
};

impl MemberCommand for Roles {
    type Input = Self;
    type Policy = OwnerOnly;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> OwnerOnly {
        OwnerOnly
    }

    fn run(_: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let config = ctx.store.roles(ctx.session)?;
        Ok(Ok(roles_response(ctx, &config)?))
    }
}

impl MemberCommand for ReplaceRoles {
    type Input = Config;
    type Policy = OwnerOnly;
    const CHANGES_RIGHTS: bool = true;

    fn prepare(self) -> Result<(Digest, Config), Failure> {
        let config = config_from_wire(self.revision, self.roles, self.assignments, self.channels)?;
        Ok((self.session, config))
    }

    fn policy(_: &Config) -> OwnerOnly {
        OwnerOnly
    }

    fn run(config: &Config, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let grant = ctx.actor;
        let current = ctx.store.roles(ctx.session)?;
        if current.revision != config.revision {
            return Ok(Err(Failure::Conflict));
        }
        if current
            .assignments
            .iter()
            .any(|assignment| assignment.member == grant.member)
            && !config
                .assignments
                .iter()
                .any(|assignment| assignment.member == grant.member)
        {
            return Ok(Err(Failure::Denied));
        }
        let mut next = config.clone();
        next.channels = match merge_role_channels(&current, config) {
            Ok(channels) => channels,
            Err(error) => return Ok(Err(error)),
        };
        ctx.store.replace_roles(ctx.session, &current, &next)?;
        Ok(Ok(json!({"ok":true,"revision":config.revision + 1})))
    }
}

fn config_from_wire(
    revision: i64,
    role_inputs: Vec<RoleInput>,
    assignments: Vec<AssignmentInput>,
    channels: Vec<ChannelInput>,
) -> Result<Config, Failure> {
    if !(0..=roles::MAX_REVISION).contains(&revision)
        || role_inputs.len() > roles::MAX_ROLES
        || assignments.len() > roles::MAX_ASSIGNMENTS
        || channels.is_empty()
        || channels.len() > intercord_storage::channels::MAX_CHANNELS
    {
        return Err(Failure::Invalid);
    }
    let decimal = |value: String| -> Result<u64, Failure> {
        if value.is_empty()
            || (value.len() > 1 && value.starts_with('0'))
            || !value.bytes().all(|b| b.is_ascii_digit())
        {
            return Err(Failure::Invalid);
        }
        value.parse().map_err(|_| Failure::Invalid)
    };
    let roles = role_inputs
        .into_iter()
        .map(|role| {
            Ok(Role {
                id: role.id,
                name: role.name,
                position: role.position,
                color: role.color,
                hoist: role.hoist,
                permissions: decimal(role.permissions)?,
            })
        })
        .collect::<Result<Vec<_>, Failure>>()?;
    let assignments = assignments
        .into_iter()
        .map(|assignment| {
            Ok(Assignment {
                member: assignment.member,
                generation: assignment.generation,
                role_ids: assignment.role_ids,
            })
        })
        .collect::<Result<Vec<_>, Failure>>()?;
    let channels = channels
        .into_iter()
        .enumerate()
        .map(|(index, channel)| {
            let id = channel.id;
            let forum = channel.forum.flatten().map(forum_from_wire);
            let overwrites = channel
                .overwrites
                .unwrap_or_default()
                .into_iter()
                .map(|overwrite| {
                    Ok(Overwrite {
                        kind: overwrite.kind,
                        id: overwrite.id,
                        generation: overwrite.generation,
                        allow: decimal(overwrite.allow)?,
                        deny: decimal(overwrite.deny)?,
                    })
                })
                .collect::<Result<Vec<_>, Failure>>()?;
            Ok(Channel {
                id: id.clone(),
                name: channel.name.unwrap_or(id),
                kind: channel.kind.unwrap_or_else(|| "text".into()),
                parent_id: channel.parent_id.unwrap_or(None),
                position: channel.position.unwrap_or(index as u16),
                topic: channel.topic.unwrap_or(None),
                slowmode_seconds: channel.slowmode.unwrap_or(0),
                permissions_mode: channel.permissions_mode.unwrap_or_else(|| "custom".into()),
                overwrites,
                forum,
            })
        })
        .collect::<Result<Vec<_>, Failure>>()?;
    let config = Config {
        revision,
        roles,
        assignments,
        channels,
    };
    Ok(config)
}

fn roles_response(ctx: &mut Context<'_>, config: &Config) -> MongoResult<Value> {
    let grant = ctx.actor;
    ctx.store
        .validate_roles(ctx.session, config)?
        .map_err(|_| corrupt())?;
    let (owner, _) = ctx.store.ownership_binding(ctx.session)?;
    let permissions = roles::permissions(
        config,
        Some((&grant.member, grant.revision)),
        Some(&owner),
        "general",
        Action::Send,
    )
    .map_err(|_| corrupt())?;
    Ok(json!({
        "ok": true,
        "revision": config.revision,
        "roles": config.roles.iter().map(|role| json!({"id":role.id,"name":role.name,"position":role.position,"color":role.color,"hoist":role.hoist,"permissions":role.permissions.to_string()})).collect::<Vec<_>>(),
        "assignments": config.assignments.iter().map(|assignment| json!({"member":assignment.member,"generation":assignment.generation,"roleIds":assignment.role_ids})).collect::<Vec<_>>(),
        "channels": config.channels.iter().map(|channel| {
            let mut value = json!({
                "id":channel.id,"name":channel.name,"type":channel.kind,
                "parentId":channel.parent_id,"position":channel.position,"topic":channel.topic,
                "slowmode":channel.slowmode_seconds,"permissionsMode":channel.permissions_mode,
                "overwrites":channel.overwrites.iter().map(|overwrite| json!({"type":overwrite.kind,"id":overwrite.id,"generation":overwrite.generation,"allow":overwrite.allow.to_string(),"deny":overwrite.deny.to_string()})).collect::<Vec<_>>()
            });
            if let Some(forum) = &channel.forum {
                value["forum"] = forum_value(forum);
            }
            value
        }).collect::<Vec<_>>(),
        "effectivePermissions": [{"channel":"general","permissions":permissions.to_string(),"canRead":(permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)) == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY),"canSend":(permissions & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)) == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)}]
    }))
}

fn merge_role_channels(current: &Config, incoming: &Config) -> Result<Vec<Channel>, Failure> {
    let mut seen = HashSet::new();
    let mut channels = current.channels.clone();
    for update in &incoming.channels {
        if !seen.insert(update.id.as_str()) {
            return Err(Failure::Invalid);
        }
        let Some(existing) = channels.iter_mut().find(|channel| channel.id == update.id) else {
            return Err(Failure::Invalid);
        };
        existing.overwrites = update.overwrites.clone();
    }
    Ok(channels)
}

#[cfg(test)]
mod tests {
    use super::*;
    use intercord_storage::admission::Scope;

    #[test]
    fn stored_roles_keep_every_permission_bit() {
        let scope = Scope {
            origin: "https://intercord.test",
            community_id: "community",
        };
        for permissions in (0..64).map(|bit| 1_u64 << bit).chain([0, u64::MAX]) {
            let config = Config {
                revision: 0,
                roles: vec![Role {
                    id: "everyone".into(),
                    name: "@everyone".into(),
                    position: 0,
                    color: None,
                    hoist: false,
                    permissions,
                }],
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
                    overwrites: vec![],
                    forum: None,
                }],
            };
            let row = rows::role_config_row(scope, &config);
            let Ok(stored) = rows::role_config(scope, &row) else {
                panic!("refused permissions {permissions}");
            };
            assert!(stored == config);
            assert!(roles::validate(&stored, |_| None).is_ok());
        }
    }
}
