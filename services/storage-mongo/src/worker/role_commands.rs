//! Scoped role edits. The permission check and write share one transaction.
use super::{
    access::{Access, Policy},
    audit_changes,
    change_request::Request,
    corrupt,
    discord_guild::guild_id,
    dispatch::{member, Context, Feature, MemberCommand},
    pairwise, role_icon,
    roles_ops::decimal,
    rows, valid_id,
    wire::{optional_non_null, request, Digest},
    wire_ids::scoped_id,
    Failure, Reply, MAX_GENERATION,
};
use crate::{
    display::{displayable, MAX_NAME},
    valid_discord_id, StoreError,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use intercord_storage::roles::{Assignment, Config, Role, RoleEditor, MAX_ROLES};
use mongodb::{
    bson::{doc, Bson},
    error::{Error, Result as MongoResult},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::HashMap;

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<Settings>(),
        member::<Create>(),
        member::<Update>(),
        member::<Delete>(),
        member::<Move>(),
        member::<MemberRole>(),
    ],
    collections: &[],
};

pub(super) const EVENT: &str = "role_changed";
pub(super) const MEMBER_EVENT: &str = "member_role_changed";

pub(super) struct ManageRoles;

impl Policy for ManageRoles {
    const ACCESS: Access = Access::Permission;
    type Granted = (Config, RoleEditor);

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Self::Granted, Failure>> {
        let config = ctx.store.roles(ctx.session)?;
        let (owner, generation) = ctx.store.ownership_binding(ctx.session)?;
        let actor = (ctx.actor.member.as_str(), ctx.actor.revision);
        Ok(RoleEditor::new(&config, actor, (&owner, generation))
            .map(|editor| (config, editor))
            .ok_or(Failure::Denied))
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Settings {
    session: Digest,
    /// The community's ID in Discord's form, from a gateway that answers in that
    /// form. It also gets the ID of each role in that form, and its icon.
    #[serde(default, deserialize_with = "optional_non_null")]
    guild: Option<String>,
}
request!(Settings, "role_settings", optional: ["guild"],
    example: { "session": "b".repeat(64), "guild": "1" });

impl MemberCommand for Settings {
    type Input = Self;
    type Policy = ManageRoles;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if self
            .guild
            .as_deref()
            .is_some_and(|id| !valid_discord_id(id))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }
    fn policy(_: &Self) -> ManageRoles {
        ManageRoles
    }
    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (mut config, editor): (Config, RoleEditor),
    ) -> MongoResult<Reply> {
        let scope = ctx.store.scope;
        let icons = match &input.guild {
            Some(id) if *id != guild_id(scope) => return Ok(Err(Failure::NotFound)),
            Some(_) => Some(ctx.store.role_icons(ctx.session, &config)?),
            None => None,
        };
        config
            .roles
            .sort_unstable_by_key(|role| std::cmp::Reverse(role.position));
        let roles = config
            .roles
            .iter()
            .map(|role| {
                let mut entry = rows::role_doc(role);
                entry.insert("editable", editor.can_edit(role));
                if let Some(icons) = &icons {
                    let [icon, emoji] = role_icon::shown(icons.get(&role.id).map(String::as_str));
                    entry.extend(doc! { "discordId": scoped_id(scope, "role", &role.id),
                    "icon": icon, "emoji": emoji });
                }
                entry
            })
            .collect::<Vec<_>>();
        Ok(Ok(
            json!({"ok":true,"roles":roles,"own":editor.own.to_string()}),
        ))
    }
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Create {
    #[serde(skip_serializing)]
    session: Digest,
    request_id: String,
    name: String,
    #[serde(deserialize_with = "optional_non_null")]
    color: Option<Option<String>>,
    hoist: bool,
    permissions: String,
}
request!(Create, "role_create", optional: [], example: {
    "session":"b".repeat(64), "request_id":"req-1", "name":"Helper",
    "color":null, "hoist":false, "permissions":"0"
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Patch {
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    name: Option<String>,
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    color: Option<Option<String>>,
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    hoist: Option<bool>,
    #[serde(
        default,
        deserialize_with = "optional_non_null",
        skip_serializing_if = "Option::is_none"
    )]
    permissions: Option<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Update {
    #[serde(skip_serializing)]
    session: Digest,
    request_id: String,
    role: String,
    from: Patch,
    to: Patch,
}
request!(Update, "role_update", optional: [
    "from.name", "from.color", "from.hoist", "from.permissions", "to.name", "to.color",
    "to.hoist", "to.permissions"
], example: { "session":"b".repeat(64), "request_id":"req-1", "role":"helper",
    "from":{"name":"Helper","color":null,"hoist":false,"permissions":"0"},
    "to":{"name":"Guide","color":"#123456","hoist":true,"permissions":"1024"}
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Delete {
    #[serde(skip_serializing)]
    session: Digest,
    request_id: String,
    role: String,
}
request!(Delete, "role_delete", optional: [], example: {
    "session":"b".repeat(64), "request_id":"req-1", "role":"helper"
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Move {
    #[serde(skip_serializing)]
    session: Digest,
    request_id: String,
    from: Vec<String>,
    to: Vec<String>,
}
request!(Move, "role_move", optional: [], example: {
    "session":"b".repeat(64), "request_id":"req-1", "from":["helper","writer"], "to":["writer","helper"]
});

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct MemberRole {
    #[serde(skip_serializing)]
    session: Digest,
    request_id: String,
    member: String,
    generation: i64,
    role: String,
    give: bool,
}
request!(MemberRole, "member_role", optional: [], example: {
    "session":"b".repeat(64), "request_id":"req-1", "member":"m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "generation":1, "role":"helper", "give":true
});

macro_rules! mutation {
    ($command:ty, $action:literal, $takes_rights:literal) => {
        impl MemberCommand for $command {
            type Input = Self;
            type Policy = ManageRoles;
            const NEEDS_SETTLED: bool = false;
            const MAY_TAKE_RIGHTS: bool = $takes_rights;

            fn prepare(self) -> Result<(Digest, Self), Failure> {
                if !valid_id(&self.request_id) {
                    return Err(Failure::Invalid);
                }
                Ok((self.session, self))
            }
            fn policy(_: &Self) -> ManageRoles {
                ManageRoles
            }
            fn run(
                input: &Self,
                ctx: &mut Context<'_>,
                (current, editor): (Config, RoleEditor),
            ) -> MongoResult<Reply> {
                let request = Request::new(&input.request_id, EVENT, $action, &json!(input));
                save(ctx, &request, &current, true, |next| {
                    input.apply(next, &editor)
                })
            }
        }
    };
}
mutation!(Create, "created", false);
mutation!(Update, "updated", true);
mutation!(Delete, "deleted", true);
mutation!(Move, "moved", true);

impl MemberCommand for MemberRole {
    type Input = Self;
    type Policy = ManageRoles;
    const NEEDS_SETTLED: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_id(&self.request_id)
            || !pairwise(&self.member)
            || !valid_id(&self.role)
            || !(1..=MAX_GENERATION).contains(&self.generation)
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> ManageRoles {
        ManageRoles
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (current, editor): (Config, RoleEditor),
    ) -> MongoResult<Reply> {
        if ctx.active_generation(&input.member)? != Some(input.generation) {
            return Ok(Err(Failure::Conflict));
        }
        let action = if input.give { "given" } else { "taken" };
        let request = Request::new(&input.request_id, MEMBER_EVENT, action, &json!(input));
        save(ctx, &request, &current, false, |next| {
            Ok(input.apply(next, &editor))
        })
    }
}

struct Change {
    before: Bson,
    after: Bson,
    voice: bool,
}

impl Change {
    fn role(before: Option<&Role>, after: Option<&Role>) -> Self {
        // A new role has no holders or overwrites. Deletion can also remove inherited overwrites.
        let voice =
            before.is_some_and(|old| after.is_none_or(|new| old.permissions != new.permissions));
        let stored =
            |role: Option<&Role>| role.map_or(Bson::Null, |role| rows::role_doc(role).into());
        Self {
            before: stored(before),
            after: stored(after),
            voice,
        }
    }
}

type Edit = Result<Change, Failure>;

impl Create {
    fn apply(&self, next: &mut Config, editor: &RoleEditor) -> MongoResult<Edit> {
        let Ok(permissions) = decimal(&self.permissions) else {
            return Ok(Err(Failure::Invalid));
        };
        if !displayable(&self.name, MAX_NAME) {
            return Ok(Err(Failure::Invalid));
        }
        if !editor.can_change_bits(0, permissions) {
            return Ok(Err(Failure::Denied));
        }
        if next.roles.len() == MAX_ROLES {
            return Ok(Err(Failure::TooMany));
        }
        let mut random = [0; 16];
        getrandom::fill(&mut random).map_err(|_| Error::custom(StoreError::Unavailable))?;
        let role = Role {
            id: format!("role-{}", URL_SAFE_NO_PAD.encode(random)),
            name: self.name.clone(),
            position: 1,
            color: self.color.clone().flatten(),
            hoist: self.hoist,
            permissions,
        };
        next.roles.sort_unstable_by_key(|role| role.position);
        for (position, existing) in (1..).zip(next.roles.iter_mut().skip(1)) {
            if existing.position != position {
                break;
            }
            existing.position += 1;
        }
        next.roles.insert(1, role.clone());
        Ok(Ok(Change::role(None, Some(&role))))
    }
}

pub(super) fn target(next: &Config, editor: &RoleEditor, id: &str) -> Result<usize, Failure> {
    if !valid_id(id) {
        return Err(Failure::Invalid);
    }
    next.roles
        .iter()
        .position(|role| role.id == id && editor.can_edit(role))
        .ok_or(Failure::Denied)
}

fn field<T: Clone + Eq>(stored: &mut T, from: &Option<T>, to: &Option<T>) -> Result<(), Failure> {
    match (from, to) {
        (None, None) => Ok(()),
        (Some(from), Some(to)) if stored == from || stored == to => {
            *stored = to.clone();
            Ok(())
        }
        (Some(_), Some(_)) => Err(Failure::Conflict),
        _ => Err(Failure::Invalid),
    }
}

impl Update {
    fn apply(&self, next: &mut Config, editor: &RoleEditor) -> MongoResult<Edit> {
        Ok((|| {
            let index = target(next, editor, &self.role)?;
            let role = &mut next.roles[index];
            let before = role.clone();
            let permissions = |patch: &Patch| patch.permissions.as_deref().map(decimal).transpose();
            field(&mut role.name, &self.from.name, &self.to.name)?;
            field(&mut role.color, &self.from.color, &self.to.color)?;
            field(&mut role.hoist, &self.from.hoist, &self.to.hoist)?;
            field(
                &mut role.permissions,
                &permissions(&self.from)?,
                &permissions(&self.to)?,
            )?;
            if (role.id == "everyone" && role.name != before.name)
                || !editor.can_change_bits(before.permissions, role.permissions)
            {
                return Err(Failure::Denied);
            }
            // A padded name would count towards the size of every directory.
            if role.name != before.name && !displayable(&role.name, MAX_NAME) {
                return Err(Failure::Invalid);
            }
            Ok(Change::role(Some(&before), Some(role)))
        })())
    }
}

impl Delete {
    fn apply(&self, next: &mut Config, editor: &RoleEditor) -> MongoResult<Edit> {
        Ok((|| {
            let index = target(next, editor, &self.role)?;
            if self.role == "everyone" {
                return Err(Failure::Denied);
            }
            let role = next.roles.remove(index);
            next.assignments.retain_mut(|assignment| {
                let was_empty = assignment.role_ids.is_empty();
                assignment.role_ids.retain(|id| *id != role.id);
                was_empty || !assignment.role_ids.is_empty()
            });
            for channel in &mut next.channels {
                channel
                    .overwrites
                    .retain(|item| item.kind != "role" || item.id != role.id);
            }
            Ok(Change::role(Some(&role), None))
        })())
    }
}

impl Move {
    fn apply(&self, next: &mut Config, editor: &RoleEditor) -> MongoResult<Edit> {
        Ok((|| {
            if self.from.iter().chain(&self.to).any(|id| id == "everyone") {
                return Err(Failure::Denied);
            }
            if self.to.len() != self.from.len()
                || self.from.len() >= MAX_ROLES
                || !self.from.iter().chain(&self.to).all(|id| valid_id(id))
            {
                return Err(Failure::Invalid);
            }
            let mut roles: Vec<_> = next
                .roles
                .iter_mut()
                .filter(|role| role.position != 0)
                .collect();
            roles.sort_unstable_by_key(|role| std::cmp::Reverse(role.position));
            if !roles.iter().map(|role| &role.id).eq(&self.from) {
                return Err(Failure::Conflict);
            }
            // Reuse the existing positions, including gaps from earlier deletions.
            let positions: Vec<_> = roles.iter().map(|role| role.position).collect();
            let mut by_id: HashMap<_, _> = roles
                .into_iter()
                .map(|role| (role.id.clone(), role))
                .collect();
            for (id, position) in self.to.iter().zip(positions) {
                let role = by_id.remove(id).ok_or(Failure::Invalid)?;
                if !editor.can_move(role, position) {
                    return Err(Failure::Denied);
                }
                role.position = position;
            }
            Ok(Change {
                before: self.from.clone().into(),
                after: self.to.clone().into(),
                voice: false,
            })
        })())
    }
}

impl MemberRole {
    fn apply(&self, next: &mut Config, editor: &RoleEditor) -> Edit {
        if self.role == "everyone" {
            return Err(Failure::Denied);
        }
        target(next, editor, &self.role)?;
        let index = next
            .assignments
            .iter()
            .position(|row| row.member == self.member && row.generation == self.generation);
        let held = index.is_some_and(|i| next.assignments[i].role_ids.contains(&self.role));
        match (index, held, self.give) {
            (Some(i), false, true) => next.assignments[i].role_ids.push(self.role.clone()),
            (Some(i), true, false) => {
                next.assignments[i].role_ids.retain(|id| id != &self.role);
                if next.assignments[i].role_ids.is_empty() {
                    next.assignments.remove(i);
                }
            }
            (None, _, true) => next.assignments.push(Assignment {
                member: self.member.clone(),
                generation: self.generation,
                role_ids: vec![self.role.clone()],
            }),
            _ => {}
        }
        let state = |held| {
            doc! {"member": &self.member, "generation": self.generation, "role": &self.role, "held": held}.into()
        };
        Ok(Change {
            before: state(held),
            after: state(self.give),
            voice: true,
        })
    }
}

fn answer(after: &Bson, role_reply: bool, retry: bool, changed: bool, voice: Vec<&str>) -> Value {
    let mut reply = json!({"ok":true,"retry":retry,"changed":changed,"voice":voice});
    if let (true, Bson::Document(role)) = (role_reply, after) {
        reply["role"] = json!(role);
    }
    reply
}

fn save(
    ctx: &mut Context<'_>,
    request: &Request<'_>,
    current: &Config,
    role_reply: bool,
    apply: impl FnOnce(&mut Config) -> MongoResult<Edit>,
) -> MongoResult<Reply> {
    if let Some(reply) = request.completed(ctx, |row| {
        let after = row
            .get("after")
            .filter(|value| matches!(value, Bson::Null | Bson::Document(_) | Bson::Array(_)))
            .ok_or_else(corrupt)?;
        Ok(answer(after, role_reply, true, false, vec![]))
    })? {
        return Ok(reply);
    }

    let mut next = current.clone();
    let Change {
        before,
        after,
        voice,
    } = match apply(&mut next)? {
        Ok(edit) => edit,
        Err(failure) => return Ok(Err(failure)),
    };
    if let Err(failure) = request.check_limit(ctx)? {
        return Ok(Err(failure));
    }
    let changed = before != after;
    let voice = if changed && voice {
        current
            .channels
            .iter()
            .filter(|channel| channel.kind == "voice")
            .map(|channel| channel.id.as_str())
            .collect()
    } else {
        vec![]
    };
    if changed {
        ctx.store.replace_roles(ctx.session, current, &next)?;
        let found = audit_changes::role_command(current, &next, &before, &after)?;
        ctx.store
            .log_changes(ctx.session, &ctx.actor.member, found)?;
    } else {
        ctx.store.departure_fence(ctx.session)?;
    }
    request.record(ctx, doc! {"before": before, "after": after.clone()})?;
    Ok(Ok(answer(&after, role_reply, false, changed, voice)))
}
