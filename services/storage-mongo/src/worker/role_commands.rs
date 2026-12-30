//! Scoped role edits. The permission check and write share one transaction.
use super::{
    access::{Access, Policy},
    change_request::Request,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    roles_ops::decimal,
    rows, valid_id,
    wire::{optional_non_null, request, Digest},
    Failure, Reply,
};
use crate::{
    display::{displayable, MAX_NAME},
    StoreError,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use intercord_storage::roles::{Config, Role, RoleEditor, MAX_ROLES};
use mongodb::{
    bson::{doc, Bson},
    error::{Error, Result as MongoResult},
};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

pub(super) const FEATURE: Feature = Feature {
    commands: &[
        member::<Settings>(),
        member::<Create>(),
        member::<Update>(),
        member::<Delete>(),
    ],
    collections: &[],
};

pub(super) const EVENT: &str = "role_changed";

struct ManageRoles;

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
}
request!(Settings, "role_settings", optional: [], example: { "session": "b".repeat(64) });

impl MemberCommand for Settings {
    type Input = Self;
    type Policy = ManageRoles;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }
    fn policy(_: &Self) -> ManageRoles {
        ManageRoles
    }
    fn run(
        _: &Self,
        _: &mut Context<'_>,
        (mut config, editor): (Config, RoleEditor),
    ) -> MongoResult<Reply> {
        config
            .roles
            .sort_unstable_by_key(|role| std::cmp::Reverse(role.position));
        let roles = config
            .roles
            .iter()
            .map(|role| {
                let mut entry = rows::role_doc(role);
                entry.insert("editable", editor.can_edit(role));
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
                save(ctx, &request, &current, |next| input.apply(next, &editor))
            }
        }
    };
}
mutation!(Create, "created", false);
mutation!(Update, "updated", true);
mutation!(Delete, "deleted", true);

type Edit = Result<(Option<Role>, Option<Role>), Failure>;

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
        Ok(Ok((None, Some(role))))
    }
}

fn target(next: &Config, editor: &RoleEditor, id: &str) -> Result<usize, Failure> {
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
            Ok((Some(before), Some(role.clone())))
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
            Ok((Some(role), None))
        })())
    }
}

fn answer(after: &Bson, retry: bool, changed: bool, voice: Vec<&str>) -> Value {
    let mut reply = json!({"ok":true,"retry":retry,"changed":changed,"voice":voice});
    if let Bson::Document(role) = after {
        reply["role"] = json!(role);
    }
    reply
}

fn save(
    ctx: &mut Context<'_>,
    request: &Request<'_>,
    current: &Config,
    apply: impl FnOnce(&mut Config) -> MongoResult<Edit>,
) -> MongoResult<Reply> {
    if let Some(reply) = request.completed(ctx, |row| {
        let after = row
            .get("after")
            .filter(|value| matches!(value, Bson::Null | Bson::Document(_)))
            .ok_or_else(corrupt)?;
        Ok(answer(after, true, false, vec![]))
    })? {
        return Ok(reply);
    }

    let mut next = current.clone();
    let (before, after) = match apply(&mut next)? {
        Ok(edit) => edit,
        Err(failure) => return Ok(Err(failure)),
    };
    if let Err(failure) = request.check_limit(ctx)? {
        return Ok(Err(failure));
    }
    let changed = before != after;
    // A new role has no holders or overwrites. Deletion can also remove inherited overwrites.
    let voice = if before.as_ref().is_some_and(|role| {
        after
            .as_ref()
            .is_none_or(|next| role.permissions != next.permissions)
    }) {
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
    } else {
        ctx.store.departure_fence(ctx.session)?;
    }
    let role_doc = |role: &Role| Bson::Document(rows::role_doc(role));
    let [before, after] =
        [before.as_ref(), after.as_ref()].map(|role| role.map_or(Bson::Null, role_doc));
    request.record(ctx, doc! {"before": before, "after": after.clone()})?;
    Ok(Ok(answer(&after, false, changed, voice)))
}
