use discord_protocol::{GuildDto, MemberDto, MessageDto, permissions};
use model::permissions::effective;
use serde_json::Value;
use std::collections::BTreeSet;
use std::{env, error::Error, ffi::OsStr, fs};

fn main() -> Result<(), Box<dyn Error>> {
    let mut files = env::args_os().skip(1).peekable();
    files.peek().expect("history or guild files");
    for file in files {
        check(&file).map_err(|error| format!("{}: {error}", file.display()))?;
    }
    Ok(())
}

fn check(file: &OsStr) -> Result<(), Box<dyn Error>> {
    let bytes = fs::read(file)?;
    let raw: Value = serde_json::from_slice(&bytes)?;
    if let Some(guild) = raw.get("guild") {
        return check_guild(&serde_json::to_vec(guild)?, guild, Some(&raw));
    }
    let member_page = raw.get("history");
    if raw.is_object() && member_page.is_none() {
        return check_guild(&bytes, &raw, None);
    }
    let page: Vec<MessageDto> = match member_page {
        Some(rows) => serde_json::from_value(rows.clone())?,
        None => serde_json::from_slice(&bytes)?,
    };
    let rows = member_page
        .unwrap_or(&raw)
        .as_array()
        .ok_or("Expected history array or guild object")?;
    if page.len() > 50 || (member_page.is_none() && page.is_empty()) {
        return Err("Supply a populated history page of 1 to 50 messages".into());
    }

    let mut edits = 0;
    let mut replies = 0;
    let mut deleted = 0;
    for (index, (dto, row)) in page.into_iter().zip(rows).enumerate() {
        let message = dto.into_model();
        if message.unsupported
            || row["id"] != message.id.to_string()
            || row["channel_id"] != message.channel.to_string()
            || row["author"]["id"] != message.author.id.to_string()
            || row["content"] != message.content
            || message.edited != !row["edited_timestamp"].is_null()
        {
            return Err(format!("Unsupported or changed message at index {index}").into());
        }
        // Any other type draws as something else, such as a pin notice.
        if row["type"] != 0 && row["type"] != 19 {
            return Err(format!("Not an ordinary message or reply at index {index}").into());
        }
        if (row["type"] == 19) != row["message_reference"].is_object() {
            return Err(format!("Type and reference disagree at index {index}").into());
        }
        if row["type"] == 19 {
            let target = message.reply_to.map(|id| id.to_string());
            if target.is_none()
                || target.as_deref() != row["message_reference"]["message_id"].as_str()
                || message.reply_deleted != (row.get("referenced_message") == Some(&Value::Null))
            {
                return Err(format!("Reply metadata lost at index {index}").into());
            }
            replies += 1;
        }
        edits += usize::from(message.edited);
        deleted += usize::from(message.reply_deleted);
    }
    println!(
        "Serein decoded {} messages ({edits} edited, {replies} replies, {deleted} deleted parents)",
        rows.len()
    );
    Ok(())
}

fn check_guild(
    bytes: &[u8],
    raw: &Value,
    member_check: Option<&Value>,
) -> Result<(), Box<dyn Error>> {
    let guild: GuildDto = serde_json::from_slice(bytes)?;
    if raw["intercord_version"] != 1
        || guild.id.0 == 0
        || guild.name.trim().is_empty()
        || !raw["channels"].is_array()
        || raw["id"] != guild.id.to_string()
    {
        return Err("Invalid guild header or channel list".into());
    }

    // The guild ID cannot be a user. Decode with it to retain just role overwrites,
    // then supply an empty assignment for the anonymous @everyone view.
    let mut public = permissions::guild(bytes, guild.id).map_err(|_| "Invalid permissions")?;
    let metadata = public
        .guilds
        .first_mut()
        .ok_or("Missing guild permissions")?;
    metadata.member = Some(model::permissions::Member {
        roles: vec![],
        timeout_until: None,
    });
    let owner = metadata.owner.ok_or("Missing owner")?;
    let roles = metadata.roles.as_ref().ok_or("Invalid roles")?;
    let mut ids = BTreeSet::new();
    let mut role_ids = BTreeSet::new();
    let mut local_roles = BTreeSet::new();
    for (i, role) in roles.iter().enumerate() {
        let row = &raw["roles"][i];
        let local = row["intercord_id"].as_str().ok_or("Missing role ID")?;
        let color = match row.get("intercord_color") {
            Some(Value::Null) => 0,
            Some(Value::String(hex)) if hex.starts_with('#') && hex.len() == 7 => {
                u32::from_str_radix(&hex[1..], 16)?
            }
            _ => return Err("Invalid role color".into()),
        };
        if !ids.insert(role.id)
            || local.is_empty()
            || !local_roles.insert(local)
            || (role.id == guild.id) != (local == "everyone")
            || role.name.trim().is_empty()
            || row["name"] != role.name
            || row["color"] != role.color
            || color != role.color
            || row["position"] != role.position
            || row["hoist"] != role.hoist
            || row["permissions"] != role.bits.to_string()
            || role.bits > u64::MAX as u128
            || (role.id == guild.id) != (role.position == 0)
            || !(0..250).contains(&role.position)
            || (i > 0 && roles[i - 1].position <= role.position)
        {
            return Err(format!("Invalid or reordered role at index {i}").into());
        }
        role_ids.insert(role.id);
    }
    if roles.len() != guild.roles.len() || !role_ids.contains(&guild.id) {
        return Err("Dropped roles or missing @everyone".into());
    }

    // GuildDto.members carries identities only. MemberDto also validates role IDs.
    let members: Vec<MemberDto> = serde_json::from_value(raw["members"].clone())?;
    let mut users = BTreeSet::new();
    let mut names = BTreeSet::new();
    for member in &members {
        let user = &member.user;
        if user.id.0 == 0
            || !ids.insert(user.id)
            || user.username.trim().is_empty()
            || !names.insert(user.username.as_str())
            || member
                .roles
                .iter()
                .any(|id| *id == guild.id || !role_ids.contains(id))
        {
            return Err(format!("Invalid member or assignment for {}", user.id).into());
        }
        users.insert(user.id);
    }
    if !users.contains(&owner)
        || raw["owner_id"] != owner.to_string()
        || (member_check.is_none() && !names.contains("guest"))
    {
        return Err("Missing owner or lab guest".into());
    }

    let channel_count = guild.channels.len();
    let mut categories = 0;
    let mut category = None;
    let mut children = 0;
    let mut local_channels = BTreeSet::new();
    let category_ids: BTreeSet<_> = guild
        .channels
        .iter()
        .filter(|channel| channel.kind == 4)
        .map(|channel| channel.id)
        .collect();
    for (i, dto) in guild.channels.into_iter().enumerate() {
        let row = &raw["channels"][i];
        let overwrites = dto
            .permission_overwrites
            .as_ref()
            .ok_or("Missing overwrites")?;
        for (j, entry) in overwrites.iter().enumerate() {
            let wire = &row["permission_overwrites"][j];
            let valid = match wire["type"].as_u64() {
                Some(0) => role_ids.contains(&entry.id),
                Some(1) => users.contains(&entry.id),
                _ => false,
            };
            let allow = entry.allow.parse::<u64>()?;
            let deny = entry.deny.parse::<u64>()?;
            if !valid
                || allow & deny != 0
                || wire["allow"] != allow.to_string()
                || wire["deny"] != deny.to_string()
            {
                return Err(format!("Invalid overwrite on channel {}", dto.id).into());
            }
        }
        let empty = overwrites.is_empty();
        let channel = dto.into_model();
        let mut local_id = || {
            row["intercord_id"]
                .as_str()
                .is_some_and(|id| !id.is_empty() && local_channels.insert(id))
        };
        let linked = match (channel.kind, channel.parent_id) {
            (4, None) if member_check.is_some() => {
                categories += 1;
                local_id()
            }
            (0 | 2 | 5 | 15, parent) if member_check.is_some() => {
                parent.is_none_or(|id| category_ids.contains(&id)) && local_id()
            }
            (4, None) if category.is_none() || children > 0 => {
                categories += 1;
                category = Some(channel.id);
                children = 0;
                empty
            }
            (0 | 5, Some(id)) if Some(id) == category => {
                children += 1;
                row["intercord_id"]
                    .as_str()
                    .is_some_and(|id| !id.is_empty() && local_channels.insert(id))
            }
            _ => false,
        };
        if !linked
            || channel.id.0 == 0
            || !ids.insert(channel.id)
            || channel.guild != Some(guild.id)
            || channel.name.trim().is_empty()
            || row["position"] != channel.position
            || channel.position != i as i32
        {
            return Err(format!("Invalid or reordered channel at index {i}").into());
        }
    }

    if (member_check.is_none() && categories > 0 && children == 0)
        || public.channels.len() != channel_count
    {
        return Err("Empty category or dropped public channel".into());
    }

    // Serein retains only the current user's member overwrites and assignments.
    let mut compared = false;
    for member in &members {
        let user = &member.user;
        let view = permissions::guild(bytes, user.id).map_err(|_| "Invalid member permissions")?;
        let server = view.guilds.first().ok_or("Missing guild")?;
        let mut assigned = server
            .member
            .as_ref()
            .ok_or("Missing assignments")?
            .roles
            .clone();
        assigned.sort_unstable();
        let mut dto_roles = member.roles.clone();
        if member_check.is_some() {
            dto_roles.sort_unstable();
        }
        if assigned != dto_roles || view.channels.len() != channel_count {
            return Err("Dropped channels or changed membership".into());
        }
        for (i, channel) in view.channels.iter().enumerate() {
            let row = &raw["channels"][i];
            let bits = effective(server, user.id, channel.overwrites.as_deref(), 0)
                .ok_or("Unknown channel permissions")?;
            if row["id"] != channel.id.to_string() {
                return Err("Channel identity changed".into());
            }
            if let Some(check) = member_check {
                if check["viewer"] == user.id.to_string() {
                    let id = channel.id.to_string();
                    let actions: Vec<(u128, bool)> =
                        serde_json::from_value(check["rights"][id].clone())?;
                    for (required, allowed) in actions {
                        if (bits & required == required) != allowed {
                            return Err(format!(
                                "Host permission mismatch for {} in channel {} (bits {required})",
                                user.id, channel.id
                            )
                            .into());
                        }
                    }
                    compared = true;
                }
            } else if user.username == "guest" && row["type"] != 4 {
                let everyone = effective(
                    metadata,
                    guild.id,
                    public.channels[i].overwrites.as_deref(),
                    0,
                )
                .ok_or("Unknown public permissions")?;
                if row["intercord_guest_permissions"] != bits.to_string()
                    || row["intercord_public_permissions"] != everyone.to_string()
                {
                    return Err(format!("Permission mismatch for channel {}", channel.id).into());
                }
            }
        }
    }
    if member_check.is_some() && !compared {
        return Err("Missing member permission comparison".into());
    }
    println!(
        "Serein decoded {} ({} categories, {} channels, {} roles, {} members)",
        guild.name,
        categories,
        channel_count - categories,
        roles.len(),
        members.len()
    );
    Ok(())
}
