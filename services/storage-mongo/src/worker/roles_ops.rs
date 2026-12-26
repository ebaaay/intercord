//! Reading and replacing the stored roles, assignments and overwrites.
use super::{
    catalog::{forum_from_wire, forum_value, ChannelInput},
    corrupt, rows,
    session::Grant,
    wire::Digest,
    Failure, Reply, Worker,
};
use crate::{changed, Store, StoreError};
use intercord_storage::{
    admission::{Member, Membership},
    roles::{self, Action, Assignment, Channel, Config, Overwrite, Role},
};
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Roles {
    pub session: Digest,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct ReplaceRoles {
    pub session: Digest,
    pub revision: i64,
    pub roles: Vec<RoleInput>,
    pub assignments: Vec<AssignmentInput>,
    pub channels: Vec<ChannelInput>,
}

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

impl Store<'_> {
    pub(super) fn roles(&self, session: &mut ClientSession) -> MongoResult<Config> {
        let row = self
            .read(session, "role_config", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let config = rows::role_config(self.scope, &row).map_err(Error::custom)?;
        roles::validate(&config, |id| {
            let member = Member {
                scope: self.scope,
                id,
            };
            self.read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    Membership::Inactive { .. } => None,
                })
        })
        .map_err(|_| corrupt())?;
        Ok(config)
    }

    pub(super) fn replace_roles(
        &self,
        session: &mut ClientSession,
        config: &Config,
        next: &Config,
    ) -> MongoResult<()> {
        roles::validate(next, |id| {
            let member = Member {
                scope: self.scope,
                id,
            };
            self.read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    Membership::Inactive { .. } => None,
                })
        })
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

impl Worker<'_> {
    pub(super) fn roles(&self, Roles { session }: Roles) -> Reply {
        self.owner_authorized(session, |s, _state, grant| {
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            if owner != grant.member || owner_generation != grant.revision {
                return Ok(Err(Failure::Denied));
            }
            let config = self.store.roles(s)?;
            Ok(Ok(self.roles_response(s, grant, &config)?))
        })
    }

    pub(super) fn replace_roles(
        &self,
        ReplaceRoles {
            session,
            revision,
            roles,
            assignments,
            channels,
        }: ReplaceRoles,
    ) -> Reply {
        let config = self.config_from_wire(revision, roles, assignments, channels)?;
        self.owner_authorized(session, |s, _state, grant| {
            let (owner, owner_generation) = self.store.ownership_binding(s)?;
            if owner != grant.member || owner_generation != grant.revision {
                return Ok(Err(Failure::Denied));
            }
            let current = self.store.roles(s)?;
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
            next.channels = match self.merge_role_channels(&current, &config) {
                Ok(channels) => channels,
                Err(error) => return Ok(Err(error)),
            };
            self.store.replace_roles(s, &current, &next)?;
            Ok(Ok(json!({"ok":true,"revision":config.revision + 1})))
        })
    }

    fn config_from_wire(
        &self,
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

    fn roles_response(
        &self,
        session: &mut ClientSession,
        grant: &Grant,
        config: &Config,
    ) -> MongoResult<Value> {
        let active = |id: &str| {
            let member = Member {
                scope: self.store.scope,
                id,
            };
            self.store
                .read(session, "members", rows::member_key(member))
                .ok()
                .flatten()
                .and_then(|row| match rows::membership(member, Some(&row)).ok()? {
                    Membership::Active { generation, .. } => Some(generation),
                    _ => None,
                })
        };
        roles::validate(config, active).map_err(|_| corrupt())?;
        let (owner, _) = self.store.ownership_binding(session)?;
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

    fn merge_role_channels(
        &self,
        current: &Config,
        incoming: &Config,
    ) -> Result<Vec<Channel>, Failure> {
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
