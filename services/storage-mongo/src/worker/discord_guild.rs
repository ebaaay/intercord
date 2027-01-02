//! A viewer's Discord-shaped guild from one member transaction.
use super::{
    access::AnyMember,
    community_icon::BANNER,
    corrupt, directory,
    dispatch::{member, After, Context, Feature, MemberCommand},
    profiles::Profile,
    role_icon, rows,
    wire::{request, Digest},
    wire_ids::{person, scoped_id, MessageIds},
    Failure, MongoResult, Reply, Scope,
};
use crate::valid_discord_id;
use intercord_storage::{
    admission::Member,
    roles::{self, Channel, Config},
};
use mongodb::error::Error;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    cmp::Reverse,
    collections::{hash_map::Entry, HashMap},
};

const REPLY_BYTES: usize = 5 * 1024 * 1024;
type People<'a> = HashMap<&'a str, (String, i64)>;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DiscordGuild {
    session: Digest,
    guild: String,
    /// A gateway from before the icons of roles refuses a role with them.
    #[serde(default, rename = "roleIcons")]
    role_icons: bool,
    /// The same for one from before the banner.
    #[serde(default)]
    banner: bool,
    /// And for one from before the mark of a member who is a bot.
    #[serde(default)]
    bots: bool,
}

request!(DiscordGuild, "discord_guild", optional: ["roleIcons", "banner", "bots"],
    example: {"session":"b".repeat(64), "guild":"1", "roleIcons":true, "banner":true, "bots":true});

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<DiscordGuild>()],
    collections: &[],
};

pub(super) fn guild_id(scope: Scope<'_>) -> String {
    scoped_id(scope, "community", scope.community_id)
}

impl MemberCommand for DiscordGuild {
    type Input = Self;
    type Policy = AnyMember;
    // The answer describes this transaction and cannot take away a right.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;
    const FOR_BOTS: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_discord_id(&self.guild) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let store = ctx.store;
        let scope = store.scope;
        if input.guild != guild_id(scope) {
            return Ok(Err(Failure::NotFound));
        }
        let config = store.roles(ctx.session)?;
        let limited = ctx.limited(config.clone());
        // A bot learns what its own roles leave it, and no role of others.
        let config = if ctx.bot.is_some() {
            limited.clone()
        } else {
            config
        };
        let (owner, generation) = store.ownership_binding(ctx.session)?;
        let shown = directory::visible_channels(&limited, ctx.actor, (&owner, generation));
        let settings = store
            .read(ctx.session, "community_settings", rows::key(scope))?
            .ok_or_else(corrupt)?;
        let name = rows::settings(scope, &settings)
            .map_err(Error::custom)?
            .name;
        let roster = store.active_people(ctx.session)?;
        let keys = roster
            .iter()
            .map(|entry| {
                rows::member_key(Member {
                    scope,
                    id: &entry.id,
                })
            })
            .collect();
        let profiles = store.profiles(ctx.session, keys)?;
        let (mut people, mut members) = members(scope, &config, &roster, &profiles)?;
        let owner_id = people
            .get(owner.as_str())
            .filter(|(_, of)| *of == generation)
            .ok_or_else(corrupt)?
            .0
            .clone();
        if ctx.bot.is_some() {
            // In Discord, the list of members is a privilege that a bot has to
            // ask for. Here it sees itself.
            people.retain(|id, _| *id == ctx.actor.member);
            members.retain(|row| row["user"]["intercord_id"] == *ctx.actor.member);
        }
        if input.bots {
            let bots = store.bots_among(ctx.session, people.keys().copied())?;
            for row in &mut members {
                let user = &mut row["user"];
                if user["intercord_id"]
                    .as_str()
                    .is_some_and(|id| bots.contains(id))
                {
                    user["bot"] = json!(true);
                }
            }
        }
        let held = |member: &str, generation| {
            config
                .assignments
                .iter()
                .find(|row| row.member == member && row.generation == generation)
                .map_or(&[][..], |row| row.role_ids.as_slice())
        };
        let caller_roles = held(&ctx.actor.member, ctx.actor.revision);

        let mut cache = ctx.directory_cache.lock().unwrap().clone();
        cache.refresh_messages(store.counter(ctx.session)?);
        let mut channels = Vec::new();
        for (position, channel) in shown.iter().enumerate() {
            let last = if matches!(channel.kind.as_str(), "text" | "announcement") {
                cache
                    .last_message(store, ctx.session, &channel.id)?
                    .map(|(seq, at)| {
                        MessageIds::new(scope, &channel.id)
                            .id(at, seq)
                            .map(|id| id.to_string())
                    })
                    .transpose()?
            } else {
                None
            };
            channels.push(channel_row(scope, &input.guild, channel, position, last)?);
        }
        let icons = if input.role_icons {
            Some(store.role_icons(ctx.session, &config)?)
        } else {
            None
        };
        let mut guild = json!({"id":input.guild,"name":name,"icon":null,"owner_id":owner_id,
            "intercord_id":scope.community_id,"intercord_version":1,"roles":role_rows(scope, &config, icons.as_ref())?,
            "members":members,"channels":channels,"intercord_overwrites":"all"});
        if input.banner {
            guild["banner"] = json!(store.picture_hash(ctx.session, BANNER)?);
        }
        if !fill_overwrites(
            &mut guild,
            scope,
            &config,
            &shown,
            &people,
            (&ctx.actor.member, caller_roles),
        )? {
            return Ok(Err(Failure::Unavailable));
        }
        guild["intercord_snapshot"] = json!(store.section("discord_guild", &guild)?.0);
        ctx.after = After::KeepDirectory(cache);
        Ok(Ok(json!({"ok":true,"guild":guild})))
    }
}

fn role_rows(
    scope: Scope<'_>,
    config: &Config,
    icons: Option<&HashMap<String, String>>,
) -> MongoResult<Vec<Value>> {
    let mut roles: Vec<_> = config.roles.iter().collect();
    roles.sort_by_key(|role| Reverse(role.position));
    roles.into_iter().map(|role| {
        let color = role.color.as_deref().map_or(Ok(0), |color| {
            u32::from_str_radix(&color[1..], 16).map_err(|_| corrupt())
        })?;
        let mut row = json!({"id":scoped_id(scope,"role",&role.id),"name":role.name,"position":role.position,
            "color":color,"hoist":role.hoist,"permissions":role.permissions.to_string(),"managed":false,
            "mentionable":false,"intercord_id":role.id,"intercord_color":role.color});
        if let Some(icons) = icons {
            let [icon, emoji] = role_icon::shown(icons.get(&role.id).map(String::as_str));
            row["icon"] = json!(icon);
            row["unicode_emoji"] = json!(emoji);
        }
        Ok(row)
    }).collect()
}

fn members<'a>(
    scope: Scope<'_>,
    config: &Config,
    roster: &'a [directory::Person],
    profiles: &HashMap<String, (i64, Profile)>,
) -> MongoResult<(People<'a>, Vec<Value>)> {
    let positions: HashMap<_, _> = config
        .roles
        .iter()
        .map(|role| (role.id.as_str(), role.position))
        .collect();
    let assignments: HashMap<_, _> = config
        .assignments
        .iter()
        .map(|row| ((row.member.as_str(), row.generation), &row.role_ids))
        .collect();
    let mut people = HashMap::new();
    let mut members = Vec::new();
    for entry in roster {
        let profile = profiles
            .get(&entry.id)
            .filter(|(of, _)| *of == entry.generation)
            .map(|(_, profile)| profile);
        let user = person(scope, &entry.id, entry.discord_id.clone(), profile);
        let id = user["id"].as_str().ok_or_else(corrupt)?;
        let number = id.parse::<u64>().map_err(|_| corrupt())?;
        people.insert(entry.id.as_str(), (id.to_owned(), entry.generation));
        let mut roles: Vec<_> = assignments
            .get(&(entry.id.as_str(), entry.generation))
            .into_iter()
            .flat_map(|ids| ids.iter())
            .collect();
        roles.sort_by_key(|id| Reverse(positions.get(id.as_str())));
        let roles: Vec<_> = roles
            .into_iter()
            .map(|id| scoped_id(scope, "role", id))
            .collect();
        members.push((number, json!({"user":user,"roles":roles,"nick":null})));
    }
    members.sort_unstable_by_key(|(number, _)| *number);
    Ok((people, members.into_iter().map(|(_, row)| row).collect()))
}

fn channel_row(
    scope: Scope<'_>,
    guild: &str,
    ch: &Channel,
    position: usize,
    last: Option<String>,
) -> MongoResult<Value> {
    let kind = match ch.kind.as_str() {
        "text" => 0,
        "voice" => 2,
        "category" => 4,
        "announcement" => 5,
        "stage" => 13,
        "forum" => 15,
        _ => return Err(corrupt()),
    };
    let parent = ch
        .parent_id
        .as_deref()
        .map(|id| scoped_id(scope, "channel", id));
    Ok(
        json!({"id":scoped_id(scope,"channel",&ch.id),"guild_id":guild,"type":kind,"name":ch.name,
        "position":position,"parent_id":parent,"topic":ch.topic,"rate_limit_per_user":ch.slowmode_seconds,
        "last_message_id":last,"permission_overwrites":[],"intercord_id":ch.id}),
    )
}

#[derive(Default)]
struct Overwrites {
    rows: Vec<Value>,
    own: Vec<usize>,
    bytes: [usize; 2],
}

fn fill_overwrites(
    guild: &mut Value,
    scope: Scope<'_>,
    config: &Config,
    shown: &[&Channel],
    people: &People<'_>,
    (actor, actor_roles): (&str, &[String]),
) -> MongoResult<bool> {
    // Count each source once. Synced children can repeat a category's list
    // hundreds of times, so expand them only after the budget decision.
    let mut sources = HashMap::new();
    let mut keys = Vec::new();
    for channel in shown {
        let key = if channel.permissions_mode == "category" {
            channel.parent_id.as_deref().ok_or_else(corrupt)?
        } else {
            &channel.id
        };
        keys.push(key);
        let Entry::Vacant(slot) = sources.entry(key) else {
            continue;
        };
        let mut projected = Overwrites::default();
        for row in roles::channel_overwrites(config, channel).map_err(|_| corrupt())? {
            let (kind, id, own) = if row.kind == "role" {
                (
                    0,
                    scoped_id(scope, "role", &row.id),
                    row.id == "everyone" || actor_roles.contains(&row.id),
                )
            } else {
                let Some((id, _)) = people
                    .get(row.id.as_str())
                    .filter(|(_, of)| Some(*of) == row.generation)
                else {
                    continue;
                };
                (1, id.clone(), row.id == actor)
            };
            let value = json!({"id":id,"type":kind,"allow":row.allow.to_string(),"deny":row.deny.to_string()});
            let bytes = serde_json::to_vec(&value).map_err(|_| corrupt())?.len();
            projected.bytes[0] += bytes + usize::from(!projected.rows.is_empty());
            if own {
                projected.bytes[1] += bytes + usize::from(!projected.own.is_empty());
                projected.own.push(projected.rows.len());
            }
            projected.rows.push(value);
        }
        slot.insert(projected);
    }
    // Include the digest field and the port reply envelope.
    let base = serde_json::to_vec(guild).map_err(|_| corrupt())?.len()
        + r#","intercord_snapshot":"AAAAAAAAAAAAAAAA""#.len()
        + r#"{"ok":true,"guild":}"#.len();
    let size = |mode| {
        base + keys
            .iter()
            .map(|key| sources[key].bytes[mode])
            .sum::<usize>()
    };
    let own = size(0) > REPLY_BYTES;
    if own && size(1) > REPLY_BYTES {
        return Ok(false);
    }
    if own {
        // As long as the word it replaces, which `base` has counted.
        guild["intercord_overwrites"] = json!("own");
    }
    for (channel, key) in guild["channels"]
        .as_array_mut()
        .ok_or_else(corrupt)?
        .iter_mut()
        .zip(keys)
    {
        let source = &sources[key];
        channel["permission_overwrites"] = Value::Array(if own {
            source
                .own
                .iter()
                .map(|&index| source.rows[index].clone())
                .collect()
        } else {
            source.rows.clone()
        });
    }
    Ok(true)
}
