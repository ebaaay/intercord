//! Durable community roles and permission resolution.
//!
//! This module contains storage-independent validation. MongoDB and any later
//! adapter serialize the same bounded aggregate and must validate it before
//! committing a replacement.

pub const MAX_ROLES: usize = 250;
pub const MAX_ASSIGNMENTS: usize = 256;
pub const MAX_OVERWRITES: usize = 1000;
/// In all channels together. The owner reads them in one answer of at most 1 MiB.
pub const MAX_ALL_OVERWRITES: usize = 2000;
pub const MAX_REVISION: i64 = (1_i64 << 53) - 1;

// Permission bits, with Discord's names and values. A stored role may hold any
// 64-bit value: validation accepts bits without a name here and keeps them, and
// they grant nothing. Naming a bit does not change that.
pub const CREATE_INSTANT_INVITE: u64 = 1 << 0;
pub const KICK_MEMBERS: u64 = 1 << 1;
pub const BAN_MEMBERS: u64 = 1 << 2;
pub const ADMINISTRATOR: u64 = 1 << 3;
pub const MANAGE_CHANNELS: u64 = 1 << 4;
pub const MANAGE_GUILD: u64 = 1 << 5;
pub const ADD_REACTIONS: u64 = 1 << 6;
pub const VIEW_AUDIT_LOG: u64 = 1 << 7;
/// Camera and screen in a voice channel. Discord's page calls it "Video".
pub const STREAM: u64 = 1 << 9;
pub const VIEW_CHANNEL: u64 = 1 << 10;
pub const SEND_MESSAGES: u64 = 1 << 11;
pub const MANAGE_MESSAGES: u64 = 1 << 13;
/// Lets links in one's own messages have a card.
pub const EMBED_LINKS: u64 = 1 << 14;
pub const ATTACH_FILES: u64 = 1 << 15;
pub const READ_MESSAGE_HISTORY: u64 = 1 << 16;
pub const MENTION_EVERYONE: u64 = 1 << 17;
pub const CONNECT: u64 = 1 << 20;
pub const SPEAK: u64 = 1 << 21;
/// Decides who speaks in a stage channel. Nothing in a voice channel needs it yet.
pub const MUTE_MEMBERS: u64 = 1 << 22;
pub const MANAGE_ROLES: u64 = 1 << 28;
pub const MANAGE_WEBHOOKS: u64 = 1 << 29;
pub const MANAGE_GUILD_EXPRESSIONS: u64 = 1 << 30;
/// Raises a hand in a stage channel.
pub const REQUEST_TO_SPEAK: u64 = 1 << 32;
pub const MANAGE_EVENTS: u64 = 1 << 33;
pub const MANAGE_THREADS: u64 = 1 << 34;
pub const CREATE_PUBLIC_THREADS: u64 = 1 << 35;
pub const CREATE_PRIVATE_THREADS: u64 = 1 << 36;
pub const SEND_MESSAGES_IN_THREADS: u64 = 1 << 38;
pub const MODERATE_MEMBERS: u64 = 1 << 40;
/// Adds emoji and changes one's own. `MANAGE_GUILD_EXPRESSIONS` is for all others.
pub const CREATE_GUILD_EXPRESSIONS: u64 = 1 << 43;
pub const CREATE_EVENTS: u64 = 1 << 44;
pub const SEND_POLLS: u64 = 1 << 49;
/// Needed to pin since 23 February 2026, when Discord took it out of `MANAGE_MESSAGES`.
pub const PIN_MESSAGES: u64 = 1 << 51;
// Its own permission since 23 February 2026. On that day `MANAGE_MESSAGES`,
// `MANAGE_CHANNELS` and `MANAGE_THREADS` stopped skipping slowmode in Discord.
// They never did here.
pub const BYPASS_SLOWMODE: u64 = 1 << 52;

/// Only permissions enforced by this version may change in the role editor.
const ROLE_EDITOR_BITS: u64 = CREATE_INSTANT_INVITE
    | KICK_MEMBERS
    | BAN_MEMBERS
    | ADMINISTRATOR
    | MANAGE_CHANNELS
    | MANAGE_GUILD
    | ADD_REACTIONS
    | VIEW_AUDIT_LOG
    | STREAM
    | MUTE_MEMBERS
    | REQUEST_TO_SPEAK
    | VIEW_CHANNEL
    | SEND_MESSAGES
    | MANAGE_MESSAGES
    | ATTACH_FILES
    | READ_MESSAGE_HISTORY
    | MENTION_EVERYONE
    | CONNECT
    | SPEAK
    | MANAGE_ROLES
    | MANAGE_WEBHOOKS
    | MANAGE_GUILD_EXPRESSIONS
    | MANAGE_EVENTS
    | MANAGE_THREADS
    | CREATE_PUBLIC_THREADS
    | CREATE_PRIVATE_THREADS
    | SEND_MESSAGES_IN_THREADS
    | MODERATE_MEMBERS
    | CREATE_GUILD_EXPRESSIONS
    | CREATE_EVENTS
    | SEND_POLLS
    | PIN_MESSAGES
    | BYPASS_SLOWMODE
    | EMBED_LINKS;

// Named for later features. Nothing checks these yet.
pub const MOVE_MEMBERS: u64 = 1 << 24;
pub const USE_APPLICATION_COMMANDS: u64 = 1 << 31;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Role {
    pub id: String,
    pub name: String,
    pub position: u16,
    pub color: Option<String>,
    pub hoist: bool,
    pub permissions: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Assignment {
    pub member: String,
    pub generation: i64,
    pub role_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Overwrite {
    pub kind: String,
    pub id: String,
    pub generation: Option<i64>,
    pub allow: u64,
    pub deny: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForumTag {
    pub id: String,
    pub name: String,
    pub required: bool,
    pub restricted: bool,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ForumConfig {
    pub guidelines: String,
    pub tags: Vec<ForumTag>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Channel {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub parent_id: Option<String>,
    pub position: u16,
    pub topic: Option<String>,
    pub slowmode_seconds: u32,
    pub permissions_mode: String,
    pub overwrites: Vec<Overwrite>,
    pub forum: Option<ForumConfig>,
}

impl Channel {
    /// Whether members can be in a call here. Whatever takes a right away must
    /// end the seats in all of these.
    pub fn has_calls(&self) -> bool {
        matches!(self.kind.as_str(), "voice" | "stage")
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Config {
    pub revision: i64,
    pub roles: Vec<Role>,
    pub assignments: Vec<Assignment>,
    pub channels: Vec<Channel>,
}

impl Config {
    /// The same roles and channels, with only what a timed-out member keeps in
    /// Discord: `VIEW_CHANNEL` and `READ_MESSAGE_HISTORY`. Use it to decide what
    /// that member may do, never to store it. The owner and administrators are
    /// exempt from timeouts, so nobody whom it is for loses sight of a channel.
    pub fn for_a_timed_out_member(mut self) -> Self {
        self.keep_only(VIEW_CHANNEL | READ_MESSAGE_HISTORY);
        self
    }

    /// The same roles, with nothing beyond the permissions and channels that
    /// this bot was given. Any other channel is gone, except for the categories
    /// of these, whose rules they may follow. Use it to decide what the bot may
    /// do and to show it the community, never to store it.
    pub fn for_a_bot(mut self, permissions: u64, channels: &[String]) -> Self {
        // A bot is never an administrator, who would hold everything everywhere.
        self.keep_only(permissions & !ADMINISTRATOR);
        let given = |channel: &Channel| channels.contains(&channel.id);
        let chosen = self.channels.iter().filter(|channel| given(channel));
        let parents: Vec<_> = chosen.filter_map(|one| one.parent_id.clone()).collect();
        self.channels
            .retain(|channel| given(channel) || parents.contains(&channel.id));
        self
    }

    fn keep_only(&mut self, kept: u64) {
        for role in &mut self.roles {
            role.permissions &= kept;
        }
        for channel in &mut self.channels {
            for overwrite in &mut channel.overwrites {
                overwrite.allow &= kept;
            }
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    History,
    Send,
    ManageMessages,
    React,
    Pin,
    Connect,
    Speak,
    Stream,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum VoiceSeat {
    Listen,
    Publish,
    /// Send a camera or a screen. It needs no right to speak, as in Discord.
    Send,
    /// Receive the camera or the screen of somebody else.
    Watch,
    /// Raise a hand in a stage. It opens nothing.
    Ask,
    /// Speak in a stage after an accepted invitation. Only the gateway knows of
    /// the invitation, and this is what the member needs besides it.
    Speak,
    /// Speak in a stage by right, and decide who else does.
    Moderate,
}

/// What a seat needs in a channel of this kind, or nothing if there is no such
/// seat. So nobody publishes in a stage as in a voice channel.
pub fn seat_rights(kind: &str, seat: VoiceSeat) -> Option<u64> {
    let more = match (kind, seat) {
        ("voice", VoiceSeat::Listen | VoiceSeat::Watch) => 0,
        ("voice", VoiceSeat::Publish) => SPEAK,
        ("voice", VoiceSeat::Send) => STREAM,
        ("stage", VoiceSeat::Listen | VoiceSeat::Speak) => 0,
        ("stage", VoiceSeat::Ask) => REQUEST_TO_SPEAK,
        ("stage", VoiceSeat::Moderate) => MUTE_MEMBERS,
        _ => return None,
    };
    Some(VIEW_CHANNEL | CONNECT | more)
}

fn valid_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_member(value: &str) -> bool {
    value.len() == 45
        && value.starts_with("m_")
        && value[2..]
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_name(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= 100
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}')
                || ('\u{202a}'..='\u{202e}').contains(&character)
                || ('\u{2066}'..='\u{2069}').contains(&character)
                || matches!(character, '\u{2028}' | '\u{2029}')
        })
}

fn valid_color(value: Option<&str>) -> bool {
    value.is_none_or(|color| {
        color.len() == 7
            && color.starts_with('#')
            && color[1..].bytes().all(|byte| byte.is_ascii_hexdigit())
    })
}

pub fn validate(
    config: &Config,
    mut active_generations: impl FnMut(&str) -> Option<i64>,
) -> Result<(), &'static str> {
    if !(0..=MAX_REVISION).contains(&config.revision)
        || config.roles.is_empty()
        || config.roles.len() > MAX_ROLES
        || config.assignments.len() > MAX_ASSIGNMENTS
        || config.channels.len() > crate::channels::MAX_CHANNELS
    {
        return Err("invalid role configuration bounds");
    }

    let Some(everyone) = config.roles.iter().find(|role| role.id == "everyone") else {
        return Err("missing everyone role");
    };
    if everyone.position != 0
        || config
            .roles
            .iter()
            .filter(|role| role.position == 0)
            .count()
            != 1
    {
        return Err("everyone must be the only role at position zero");
    }
    let mut ids = std::collections::HashSet::new();
    let mut positions = std::collections::HashSet::new();
    for role in &config.roles {
        if !valid_id(&role.id)
            || !valid_name(&role.name)
            || role.position as usize >= MAX_ROLES
            || !valid_color(role.color.as_deref())
            || !ids.insert(role.id.as_str())
            || !positions.insert(role.position)
            || (role.id == "everyone") != (role.position == 0)
        {
            return Err("invalid role");
        }
    }
    let mut assignment_members = std::collections::HashSet::new();
    for assignment in &config.assignments {
        if !valid_member(&assignment.member)
            || active_generations(&assignment.member) != Some(assignment.generation)
            || !assignment_members.insert(assignment.member.as_str())
            || assignment.role_ids.len() >= config.roles.len()
        {
            return Err("invalid assignment");
        }
        let mut assigned = std::collections::HashSet::new();
        for role in &assignment.role_ids {
            if role == "everyone" || !ids.contains(role.as_str()) || !assigned.insert(role.as_str())
            {
                return Err("invalid assignment role");
            }
        }
    }
    if !config
        .channels
        .iter()
        .any(|channel| channel.id == "general" && channel.kind == "text")
    {
        return Err("general channel is required");
    }
    crate::channels::validate_metadata(&config.channels)?;
    for channel in &config.channels {
        if channel.overwrites.len() > MAX_OVERWRITES {
            return Err("invalid channel overwrite bounds");
        }
        if channel.permissions_mode == "category" && !channel.overwrites.is_empty() {
            return Err("synchronized channel has custom overwrites");
        }
        let mut overwrite_ids = std::collections::HashSet::new();
        for overwrite in &channel.overwrites {
            let valid_target = match overwrite.kind.as_str() {
                "role" => overwrite.generation.is_none() && ids.contains(overwrite.id.as_str()),
                "member" => {
                    valid_member(&overwrite.id)
                        && overwrite.generation.is_some()
                        && active_generations(&overwrite.id) == overwrite.generation
                }
                _ => false,
            };
            if !valid_target
                || overwrite.allow & overwrite.deny != 0
                || overwrite.allow & ADMINISTRATOR != 0
                || !overwrite_ids.insert((overwrite.kind.as_str(), overwrite.id.as_str()))
            {
                return Err("invalid channel overwrite");
            }
        }
    }
    Ok(())
}

/// Whether a change adds overwrites beyond the limit for all channels together.
/// A community that already has more can still change everything else.
pub fn too_many_overwrites(before: &Config, after: &Config) -> bool {
    let count = |config: &Config| {
        let channels = config.channels.iter();
        channels
            .map(|channel| channel.overwrites.len())
            .sum::<usize>()
    };
    count(after) > MAX_ALL_OVERWRITES.max(count(before))
}

/// Remove every role assignment and member overwrite for one member.
///
/// The caller must persist the updated aggregate atomically with the member
/// departure and advance the aggregate revision when this returns `true`.
pub fn remove_member(config: &mut Config, member: &str) -> bool {
    let assignments = config.assignments.len();
    config
        .assignments
        .retain(|assignment| assignment.member != member);
    let mut changed = config.assignments.len() != assignments;
    for channel in &mut config.channels {
        let overwrites = channel.overwrites.len();
        channel
            .overwrites
            .retain(|overwrite| !(overwrite.kind == "member" && overwrite.id == member));
        changed |= channel.overwrites.len() != overwrites;
    }
    changed
}

/// The overwrites that decide about a channel: its own, or those of the category
/// that it is synchronized with.
pub fn channel_overwrites<'a>(
    config: &'a Config,
    channel: &'a Channel,
) -> Result<&'a [Overwrite], &'static str> {
    if channel.permissions_mode != "category" {
        return Ok(&channel.overwrites);
    }
    let parent = channel
        .parent_id
        .as_deref()
        .ok_or("missing channel category")?;
    config
        .channels
        .iter()
        .find(|entry| entry.id == parent && entry.kind == "category")
        .map(|entry| entry.overwrites.as_slice())
        .ok_or("unknown channel category")
}

/// Resolve every permission bit a member holds in one channel. The owner and
/// administrators hold all of them.
///
/// The order matches Discord's channel permission rules and the gateway's
/// static resolver: base `@everyone` plus assigned roles, an owner or
/// `ADMINISTRATOR` full bypass, the `@everyone` overwrite, the combined
/// assigned-role overwrite tier, and finally the exact-generation member
/// overwrite. All assigned roles form one tier; an allow wins over a deny
/// regardless of role position or input order.
pub fn channel_bits(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<u64, &'static str> {
    let channel = config
        .channels
        .iter()
        .find(|entry| entry.id == channel)
        .ok_or("unknown channel")?;
    let overwrites = channel_overwrites(config, channel)?;
    let assigned = member
        .and_then(|(id, generation)| {
            config
                .assignments
                .iter()
                .find(|assignment| assignment.member == id && assignment.generation == generation)
        })
        .map(|assignment| assignment.role_ids.as_slice())
        .unwrap_or(&[]);
    let mut bits = config
        .roles
        .iter()
        .filter(|role| role.id == "everyone" || assigned.iter().any(|id| id == &role.id))
        .fold(0, |bits, role| bits | role.permissions);
    if member.is_some_and(|(id, _)| owner == Some(id)) || bits & ADMINISTRATOR != 0 {
        return Ok(u64::MAX);
    }
    if let Some(overwrite) = overwrites
        .iter()
        .find(|overwrite| overwrite.kind == "role" && overwrite.id == "everyone")
    {
        bits = (bits & !overwrite.deny) | overwrite.allow;
    }
    let (role_allow, role_deny) = overwrites
        .iter()
        .filter(|overwrite| {
            overwrite.kind == "role"
                && overwrite.id != "everyone"
                && assigned.iter().any(|id| id == &overwrite.id)
        })
        .fold((0, 0), |(allow, deny), overwrite| {
            (allow | overwrite.allow, deny | overwrite.deny)
        });
    bits = (bits & !role_deny) | role_allow;
    if let Some((id, generation)) = member {
        if let Some(overwrite) = overwrites.iter().find(|overwrite| {
            overwrite.kind == "member"
                && overwrite.id == id
                && overwrite.generation == Some(generation)
        }) {
            bits = (bits & !overwrite.deny) | overwrite.allow;
        }
    }
    Ok(bits)
}

/// Resolve the required permission bits for one channel action, in the order
/// that `channel_bits` describes.
pub fn permissions(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
    action: Action,
) -> Result<u64, &'static str> {
    let required = match action {
        Action::History => VIEW_CHANNEL | READ_MESSAGE_HISTORY,
        Action::Send => POST,
        Action::Connect => VIEW_CHANNEL | CONNECT,
        Action::Speak => VIEW_CHANNEL | CONNECT | SPEAK,
        Action::Stream => VIEW_CHANNEL | CONNECT | STREAM,
        Action::ManageMessages => VIEW_CHANNEL | READ_MESSAGE_HISTORY | MANAGE_MESSAGES,
        Action::React => VIEW_CHANNEL | READ_MESSAGE_HISTORY | ADD_REACTIONS,
        Action::Pin => VIEW_CHANNEL | READ_MESSAGE_HISTORY | PIN_MESSAGES,
    };
    Ok(channel_bits(config, member, owner, channel)? & required)
}

const POST: u64 = VIEW_CHANNEL | READ_MESSAGE_HISTORY | SEND_MESSAGES;

/// Whether a member may post messages in one channel.
///
/// An announcement channel also needs `MANAGE_MESSAGES`, so that a member who
/// may only send cannot announce. Discord asks for `SEND_MESSAGES` alone and
/// leaves it to each server to deny that. Only text and announcement channels
/// hold messages. Forums have their own posts.
pub fn can_post(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<bool, &'static str> {
    may_write(config, member, owner, channel, 0)
}

/// Whether a member may also upload files to one channel and post them there.
pub fn can_attach(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<bool, &'static str> {
    may_write(config, member, owner, channel, ATTACH_FILES)
}

/// Whether links in what a member posts in one channel may also have a card.
pub fn can_embed(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<bool, &'static str> {
    may_write(config, member, owner, channel, EMBED_LINKS)
}

/// Whether a member may also start polls in one channel.
pub fn can_poll(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<bool, &'static str> {
    may_write(config, member, owner, channel, SEND_POLLS)
}

/// Whether a member may read the messages of one channel and the files in them.
/// Only text and announcement channels hold messages, so changing a channel's
/// type closes both.
pub fn can_read(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
) -> Result<bool, &'static str> {
    let entry = config
        .channels
        .iter()
        .find(|entry| entry.id == channel)
        .ok_or("unknown channel")?;
    if !matches!(entry.kind.as_str(), "text" | "announcement") {
        return Ok(false);
    }
    let required = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
    Ok(channel_bits(config, member, owner, channel)? & required == required)
}

fn may_write(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
    extra: u64,
) -> Result<bool, &'static str> {
    let entry = config
        .channels
        .iter()
        .find(|entry| entry.id == channel)
        .ok_or("unknown channel")?;
    let required = match entry.kind.as_str() {
        "text" => POST,
        "announcement" => POST | MANAGE_MESSAGES,
        _ => return Ok(false),
    } | extra;
    Ok(channel_bits(config, member, owner, channel)? & required == required)
}

/// Add one permission wherever `beside` is granted, for example `SEND_MESSAGES`,
/// so that everyone who may post has it in a community from before that
/// permission existed. An overwrite that already denies it stays as it is.
/// Returns whether anything changed.
///
/// Run this once per community. A second run would undo later decisions.
pub fn grant_beside(config: &mut Config, beside: u64, permission: u64) -> bool {
    let grants = |bits: u64| bits & beside != 0 && bits & permission == 0;
    let mut changed = false;
    for role in &mut config.roles {
        if grants(role.permissions) {
            role.permissions |= permission;
            changed = true;
        }
    }
    for overwrite in config.channels.iter_mut().flat_map(|c| &mut c.overwrites) {
        if grants(overwrite.allow) && overwrite.deny & permission == 0 {
            overwrite.allow |= permission;
            changed = true;
        }
    }
    changed
}

/// Whether the channel's slowmode does not apply to this member: the owner,
/// administrators and members with `BYPASS_SLOWMODE` in this channel. It gives
/// no right to write there, and the burst limit still applies.
pub fn skips_slowmode(
    config: &Config,
    member: (&str, i64),
    owner: &str,
    channel: &str,
) -> Result<bool, &'static str> {
    Ok(channel_bits(config, Some(member), Some(owner), channel)? & BYPASS_SLOWMODE != 0)
}

/// Resolve admission bits for a seat in a voice or stage channel.
///
/// This checks the durable channel kind before applying the shared permission
/// resolver. It does not create a lease or authorize an SFU transport.
pub fn voice_permissions(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
    seat: VoiceSeat,
) -> Result<u64, &'static str> {
    let entry = config.channels.iter().find(|entry| entry.id == channel);
    let rights = entry
        .and_then(|entry| seat_rights(&entry.kind, seat))
        .ok_or("no such seat in this channel")?;
    Ok(channel_bits(config, member, owner, channel)? & rights)
}

/// Whether a member may have a seat. There is none for others, and none of a
/// kind that the channel does not know.
pub fn may_sit(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<&str>,
    channel: &str,
    seat: VoiceSeat,
) -> Result<bool, &'static str> {
    let entry = config.channels.iter().find(|entry| entry.id == channel);
    let Some(rights) = entry.and_then(|entry| seat_rights(&entry.kind, seat)) else {
        return Ok(false);
    };
    Ok(channel_bits(config, member, owner, channel)? & rights == rights)
}

fn assigned_role_bits(config: &Config, member: Option<(&str, i64)>) -> u64 {
    let assigned = member.and_then(|(id, generation)| {
        config
            .assignments
            .iter()
            .find(|assignment| assignment.member == id && assignment.generation == generation)
    });
    config
        .roles
        .iter()
        .filter(|role| {
            role.id == "everyone"
                || assigned
                    .is_some_and(|assignment| assignment.role_ids.iter().any(|id| id == &role.id))
        })
        .fold(0, |bits, role| bits | role.permissions)
}

/// Whether the member's assigned roles include the administrator bit.
pub fn administrator(config: &Config, member: Option<(&str, i64)>) -> bool {
    assigned_role_bits(config, member) & ADMINISTRATOR != 0
}

/// Whether an exact-generation member may perform member moderation.
///
/// The current owner is authorized only at the exact ownership generation.
/// Other members need `ADMINISTRATOR` or `MODERATE_MEMBERS` from `@everyone`
/// or an assigned role bound to their exact active generation. Role names are
/// never consulted. This says nothing about any target: use
/// [`decide_member_action`] before acting on a member.
pub fn can_moderate(
    config: &Config,
    member: Option<(&str, i64)>,
    owner: Option<(&str, i64)>,
) -> bool {
    let Some((id, generation)) = member else {
        return false;
    };
    if owner == Some((id, generation)) {
        return true;
    }
    assigned_role_bits(config, Some((id, generation))) & (ADMINISTRATOR | MODERATE_MEMBERS) != 0
}

/// Whether an exact-generation member holds a server-wide permission, as the
/// owner, through `ADMINISTRATOR` or directly.
///
/// Channel overwrites do not apply. This says nothing about any other member:
/// use [`decide_member_action`] before acting on one.
pub fn holds(config: &Config, member: (&str, i64), owner: (&str, i64), permission: u64) -> bool {
    member == owner || assigned_role_bits(config, Some(member)) & (ADMINISTRATOR | permission) != 0
}

/// Position of the highest role assigned at the exact generation, or zero.
fn highest_role_position(config: &Config, member: (&str, i64)) -> u16 {
    config
        .assignments
        .iter()
        .find(|assignment| (assignment.member.as_str(), assignment.generation) == member)
        .and_then(|assignment| {
            config
                .roles
                .iter()
                .filter(|role| assignment.role_ids.contains(&role.id))
                .map(|role| role.position)
                .max()
        })
        .unwrap_or(0)
}

pub struct RoleEditor {
    top: u16,
    pub own: u64,
}

impl RoleEditor {
    pub fn new(config: &Config, actor: (&str, i64), owner: (&str, i64)) -> Option<Self> {
        holds(config, actor, owner, MANAGE_ROLES).then(|| Self {
            top: if actor == owner {
                u16::MAX
            } else {
                highest_role_position(config, actor)
            },
            own: if actor == owner || administrator(config, Some(actor)) {
                ROLE_EDITOR_BITS
            } else {
                assigned_role_bits(config, Some(actor)) & ROLE_EDITOR_BITS
            },
        })
    }

    pub fn can_edit(&self, role: &Role) -> bool {
        role.position < self.top
    }

    pub fn can_move(&self, role: &Role, position: u16) -> bool {
        role.position == position || self.can_edit(role)
    }

    pub fn can_change_bits(&self, before: u64, after: u64) -> bool {
        (before ^ after) & !self.own == 0
    }
}

/// Whether an exact-generation member may see and lift bans. A banned person is
/// no member, so there is no rank to compare. Use [`decide_member_action`] to
/// ban someone.
pub fn can_manage_bans(config: &Config, member: (&str, i64), owner: (&str, i64)) -> bool {
    member == owner || assigned_role_bits(config, Some(member)) & (ADMINISTRATOR | BAN_MEMBERS) != 0
}

/// What one member can do to another.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MemberAction {
    Kick,
    TimeOut,
    Ban,
}

impl MemberAction {
    fn permission(self) -> u64 {
        match self {
            Self::Kick => KICK_MEMBERS,
            Self::TimeOut => MODERATE_MEMBERS,
            Self::Ban => BAN_MEMBERS,
        }
    }
}

/// The answer to one actor asking to act on one target.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
#[must_use]
pub enum MemberDecision {
    Allowed,
    /// The actor may act on this target, but the target is an administrator.
    /// A running timeout may be shortened or ended, never set or extended.
    OnlyShortenTimeout,
    /// The actor holds the permission, but not over this target. The only
    /// thing they may still get is the stored result of an exact retry.
    TargetProtected,
    /// The actor lacks the permission or named themselves.
    Denied,
}

/// Whether a running timeout has no effect on this member. As in Discord, that
/// is the owner and anyone with `ADMINISTRATOR`, also through `@everyone`.
/// It depends on the current roles, so losing the role ends the exemption.
pub fn exempt_from_timeouts(config: &Config, member: (&str, i64), owner: (&str, i64)) -> bool {
    member == owner || administrator(config, Some(member))
}

/// The one rule for acting on another member. It is a single function so that
/// no caller can apply only a part of it.
///
/// - The actor must be the owner at the exact ownership generation, or hold
///   `ADMINISTRATOR` or the permission for this action.
/// - Nobody can act on themselves or on the owner.
/// - Nobody can time out a member with `ADMINISTRATOR`, not even the owner.
///   Whoever could otherwise act on them can still shorten a running timeout.
/// - Unless the actor is the owner, their highest assigned role must be
///   strictly above the target's. `ADMINISTRATOR` does not bypass this.
///
/// Roles count only at the exact generation given for each member. The caller
/// checks that the target is active at that generation.
pub fn decide_member_action(
    config: &Config,
    action: MemberAction,
    actor: (&str, i64),
    target: (&str, i64),
    owner: (&str, i64),
) -> MemberDecision {
    let is_owner = actor == owner;
    let permitted = is_owner
        || assigned_role_bits(config, Some(actor)) & (ADMINISTRATOR | action.permission()) != 0;
    if !permitted || actor.0 == target.0 {
        return MemberDecision::Denied;
    }
    let above =
        is_owner || highest_role_position(config, actor) > highest_role_position(config, target);
    if target.0 == owner.0 || !above {
        return MemberDecision::TargetProtected;
    }
    match action {
        MemberAction::TimeOut if administrator(config, Some(target)) => {
            MemberDecision::OnlyShortenTimeout
        }
        MemberAction::Kick | MemberAction::TimeOut | MemberAction::Ban => MemberDecision::Allowed,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const MEMBER: &str = "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

    fn can_kick(
        config: &Config,
        actor: (&str, i64),
        target: (&str, i64),
        owner: (&str, i64),
    ) -> bool {
        decide_member_action(config, MemberAction::Kick, actor, target, owner)
            == MemberDecision::Allowed
    }

    fn config() -> Config {
        Config {
            revision: 1,
            roles: vec![
                Role {
                    id: "everyone".into(),
                    name: "@everyone".into(),
                    position: 0,
                    color: None,
                    hoist: false,
                    permissions: VIEW_CHANNEL | READ_MESSAGE_HISTORY,
                },
                Role {
                    id: "member".into(),
                    name: "Member".into(),
                    position: 1,
                    color: None,
                    hoist: true,
                    permissions: SEND_MESSAGES,
                },
            ],
            assignments: vec![Assignment {
                member: "m_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".into(),
                generation: 1,
                role_ids: vec!["member".into()],
            }],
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
        }
    }

    #[test]
    fn the_right_to_the_audit_log_can_be_given_by_whoever_has_it() {
        let mut config = config();
        let (member, owner) = ((MEMBER, 1), ("m_owner", 1));
        let may = |config: &Config, actor, bits| {
            RoleEditor::new(config, actor, owner)
                .unwrap()
                .can_change_bits(0, bits)
        };
        assert!(may(&config, owner, VIEW_AUDIT_LOG));
        assert!(!may(&config, owner, MUTE_MEMBERS));
        config.roles[1].permissions |= MANAGE_ROLES;
        assert!(!may(&config, member, VIEW_AUDIT_LOG));
        config.roles[1].permissions |= VIEW_AUDIT_LOG;
        assert!(may(&config, member, VIEW_AUDIT_LOG));
    }

    #[test]
    fn a_held_permission_is_exact_and_bound_to_the_generation() {
        let mut config = config();
        let member = (MEMBER, 1);
        let owner = ("m_owner", 1);
        assert!(!holds(&config, member, owner, MANAGE_CHANNELS));
        config.roles[1].permissions = MANAGE_CHANNELS;
        assert!(holds(&config, member, owner, MANAGE_CHANNELS));
        assert!(!holds(&config, member, owner, KICK_MEMBERS));
        assert!(!holds(&config, (MEMBER, 2), owner, MANAGE_CHANNELS));
        config.roles[1].permissions = ADMINISTRATOR;
        assert!(holds(&config, member, owner, KICK_MEMBERS));
        assert!(holds(&config, owner, owner, KICK_MEMBERS));
        assert!(!holds(&config, ("m_owner", 2), owner, KICK_MEMBERS));
    }

    #[test]
    fn validates_generations_and_resolves_required_bits() {
        let config = config();
        assert!(
            validate(&config, |member| (member == config.assignments[0].member)
                .then_some(1))
            .is_ok()
        );
        assert_eq!(
            permissions(
                &config,
                Some((&config.assignments[0].member, 1)),
                None,
                "general",
                Action::Send
            )
            .unwrap(),
            VIEW_CHANNEL | READ_MESSAGE_HISTORY | SEND_MESSAGES
        );
        assert_eq!(
            permissions(
                &config,
                Some((&config.assignments[0].member, 2)),
                None,
                "general",
                Action::Send
            )
            .unwrap(),
            VIEW_CHANNEL | READ_MESSAGE_HISTORY
        );
        assert!(validate(&config, |_| Some(2)).is_err());
    }

    #[test]
    fn rejects_admin_overwrites_and_duplicate_roles() {
        let mut config = config();
        config.channels[0].overwrites.push(Overwrite {
            kind: "role".into(),
            id: "everyone".into(),
            generation: None,
            allow: ADMINISTRATOR,
            deny: 0,
        });
        assert!(validate(&config, |_| Some(1)).is_err());
        config.channels[0].overwrites.clear();
        config.roles.push(config.roles[1].clone());
        assert!(validate(&config, |_| Some(1)).is_err());
    }

    #[test]
    fn bits_that_nothing_checks_are_accepted_and_grant_nothing() {
        let checked = KICK_MEMBERS
            | BAN_MEMBERS
            | ADMINISTRATOR
            | VIEW_CHANNEL
            | SEND_MESSAGES
            | MANAGE_MESSAGES
            | ATTACH_FILES
            | READ_MESSAGE_HISTORY
            | CONNECT
            | SPEAK
            | STREAM
            | MODERATE_MEMBERS
            | BYPASS_SLOWMODE
            | MANAGE_GUILD;
        let mut config = config();
        for role in &mut config.roles {
            role.permissions = !checked;
        }
        config.channels[0].overwrites = vec![role_overwrite("everyone", !checked, 0)];
        assert_eq!(validate(&config, |_| Some(1)), Ok(()));
        let member = config.assignments[0].member.clone();
        let actor = (member.as_str(), config.assignments[0].generation);
        let member = Some(actor);
        for action in [
            Action::History,
            Action::Send,
            Action::ManageMessages,
            Action::Connect,
            Action::Speak,
        ] {
            assert_eq!(permissions(&config, member, None, "general", action), Ok(0));
        }
        assert!(!administrator(&config, member));
        assert!(!can_moderate(&config, member, None));
        assert!(!can_manage_bans(&config, actor, ("m_owner", 1)));
        for action in [MemberAction::Kick, MemberAction::TimeOut, MemberAction::Ban] {
            assert_eq!(
                decide_member_action(&config, action, actor, ("m_other", 1), ("m_owner", 1)),
                MemberDecision::Denied
            );
        }
    }

    #[test]
    fn managing_messages_follows_the_channel() {
        let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        let manage = read | MANAGE_MESSAGES;
        let mut config = config();
        for (role, overwrite, expected) in [
            (SEND_MESSAGES, None, read),
            (MANAGE_MESSAGES, None, manage),
            (ADMINISTRATOR, None, manage),
            (0, Some((MANAGE_MESSAGES, 0)), manage),
            (MANAGE_MESSAGES, Some((0, MANAGE_MESSAGES)), read),
        ] {
            config.roles[0].permissions = read;
            config.roles[1].permissions = role;
            config.channels[0].overwrites = overwrite
                .map(|(allow, deny)| role_overwrite("member", allow, deny))
                .into_iter()
                .collect();
            let bits = |member, owner| {
                permissions(&config, member, owner, "general", Action::ManageMessages)
            };
            assert_eq!(bits(Some((MEMBER, 1)), None), Ok(expected), "{role}");
            // The role belongs to one exact membership. The owner needs none.
            assert_eq!(bits(Some((MEMBER, 2)), None), Ok(read), "{role}");
            assert_eq!(bits(Some((MEMBER, 2)), Some(MEMBER)), Ok(manage), "{role}");
        }
    }

    #[test]
    fn community_permissions_need_a_role_at_the_exact_generation() {
        let mut config = config();
        for role in &mut config.roles {
            role.permissions = 0;
        }
        let member = config.assignments[0].member.clone();
        let generation = config.assignments[0].generation;
        let assigned = config.assignments[0].role_ids[0].clone();
        let (exact, stale) = (
            (member.as_str(), generation),
            (member.as_str(), generation + 1),
        );
        let other = ("another member", generation);
        let holds =
            |config: &Config, who, owner| super::holds(config, who, owner, CREATE_INSTANT_INVITE);
        assert!(!holds(&config, exact, other));
        for (permissions, held) in [
            (CREATE_INSTANT_INVITE, true),
            (ADMINISTRATOR, true),
            (MANAGE_GUILD, false),
            (!(CREATE_INSTANT_INVITE | ADMINISTRATOR), false),
        ] {
            let role = config.roles.iter_mut().find(|role| role.id == assigned);
            role.unwrap().permissions = permissions;
            assert_eq!(holds(&config, exact, other), held);
            assert!(!holds(&config, stale, other));
        }
        assert!(holds(&config, exact, exact));
        assert!(!holds(&config, exact, stale));
    }

    #[test]
    fn slowmode_has_a_permission_of_its_own_in_each_channel() {
        assert_eq!(BYPASS_SLOWMODE, 1 << 52);
        let mut config = config();
        let member = (MEMBER, 1);
        let skips = |config: &Config, member, owner| {
            skips_slowmode(config, member, owner, "general").unwrap()
        };
        let manage_threads = 1 << 34;
        for (role, overwrite, expected) in [
            (0, None, false),
            (
                MANAGE_MESSAGES | MANAGE_CHANNELS | manage_threads,
                None,
                false,
            ),
            (BYPASS_SLOWMODE, None, true),
            (ADMINISTRATOR, None, true),
            (0, Some((BYPASS_SLOWMODE, 0)), true),
            (BYPASS_SLOWMODE, Some((0, BYPASS_SLOWMODE)), false),
            (ADMINISTRATOR, Some((0, BYPASS_SLOWMODE)), true),
        ] {
            config.roles[1].permissions = role;
            config.channels[0].overwrites = overwrite
                .map(|(allow, deny)| role_overwrite("member", allow, deny))
                .into_iter()
                .collect();
            assert_eq!(
                skips(&config, member, "m_owner"),
                expected,
                "{role} {overwrite:?}"
            );
        }
        config.channels[0].overwrites.clear();
        config.roles[1].permissions = BYPASS_SLOWMODE;
        assert!(!skips(&config, (MEMBER, 2), "m_owner"));
        config.roles[1].permissions = 0;
        assert!(skips(&config, member, MEMBER));
        // It does not open the channel.
        config.roles[0].permissions = 0;
        config.roles[1].permissions = BYPASS_SLOWMODE;
        assert_eq!(
            permissions(&config, Some(member), None, "general", Action::Send),
            Ok(0)
        );
    }

    #[test]
    fn announcements_need_manage_messages_as_well_as_sending() {
        let mut config = config();
        config.channels.push(Channel {
            id: "news".into(),
            kind: "announcement".into(),
            position: 1,
            ..config.channels[0].clone()
        });
        let member = Some((MEMBER, 1));
        let base = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        for (role, overwrite, expected) in [
            (SEND_MESSAGES, None, false),
            (MANAGE_MESSAGES, None, false),
            (SEND_MESSAGES | MANAGE_MESSAGES, None, true),
            (ADMINISTRATOR, None, true),
            // The channel can add or remove either permission.
            (SEND_MESSAGES, Some((MANAGE_MESSAGES, 0)), true),
            (
                SEND_MESSAGES | MANAGE_MESSAGES,
                Some((0, SEND_MESSAGES)),
                false,
            ),
            (
                SEND_MESSAGES | MANAGE_MESSAGES,
                Some((0, MANAGE_MESSAGES)),
                false,
            ),
            (
                SEND_MESSAGES | MANAGE_MESSAGES,
                Some((0, VIEW_CHANNEL)),
                false,
            ),
            (ADMINISTRATOR, Some((0, SEND_MESSAGES)), true),
        ] {
            config.roles[0].permissions = base;
            config.roles[1].permissions = role;
            config.channels[1].overwrites = overwrite
                .map(|(allow, deny)| role_overwrite("member", allow, deny))
                .into_iter()
                .collect();
            assert_eq!(
                can_post(&config, member, None, "news"),
                Ok(expected),
                "{role} {overwrite:?}"
            );
        }

        // The role belongs to one exact membership, and the owner needs none.
        config.channels[1].overwrites.clear();
        config.roles[1].permissions = SEND_MESSAGES | MANAGE_MESSAGES;
        assert_eq!(
            can_post(&config, Some((MEMBER, 2)), None, "news"),
            Ok(false)
        );
        assert_eq!(can_post(&config, None, None, "news"), Ok(false));
        config.assignments.clear();
        assert_eq!(can_post(&config, member, None, "news"), Ok(false));
        assert_eq!(can_post(&config, member, Some(MEMBER), "news"), Ok(true));
    }

    #[test]
    fn files_need_attach_files_as_well_as_posting() {
        let mut config = config();
        let member = Some((MEMBER, 1));
        for (role, overwrite, expected) in [
            (SEND_MESSAGES, None, false),
            (ATTACH_FILES, None, false),
            (SEND_MESSAGES | ATTACH_FILES, None, true),
            (ADMINISTRATOR, Some((0, ATTACH_FILES)), true),
            (SEND_MESSAGES, Some((ATTACH_FILES, 0)), true),
            (SEND_MESSAGES | ATTACH_FILES, Some((0, ATTACH_FILES)), false),
            (
                SEND_MESSAGES | ATTACH_FILES,
                Some((0, SEND_MESSAGES)),
                false,
            ),
        ] {
            config.roles[1].permissions = role;
            config.channels[0].overwrites = overwrite
                .map(|(allow, deny)| role_overwrite("member", allow, deny))
                .into_iter()
                .collect();
            assert_eq!(
                can_attach(&config, member, None, "general"),
                Ok(expected),
                "{role} {overwrite:?}"
            );
        }
        assert_eq!(
            can_attach(&config, member, Some(MEMBER), "general"),
            Ok(true)
        );
        config.channels[0].kind = "announcement".into();
        config.channels[0].overwrites.clear();
        config.roles[1].permissions = SEND_MESSAGES | ATTACH_FILES;
        assert_eq!(can_attach(&config, member, None, "general"), Ok(false));
        config.roles[1].permissions |= MANAGE_MESSAGES;
        assert_eq!(can_attach(&config, member, None, "general"), Ok(true));
        config.channels[0].kind = "forum".into();
        assert_eq!(
            can_attach(&config, member, Some(MEMBER), "general"),
            Ok(false)
        );
    }

    #[test]
    fn granting_attach_files_keeps_exactly_the_old_uploaders() {
        let member = Some((MEMBER, 1));
        let choices = [(0, 0), (SEND_MESSAGES, 0), (0, SEND_MESSAGES)];
        // Every mix of sending at the two roles and the three overwrite tiers.
        for mix in 0..4 * 27_usize {
            let mut config = config();
            for (index, role) in config.roles.iter_mut().enumerate() {
                role.permissions = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
                if mix >> index & 1 == 1 {
                    role.permissions |= SEND_MESSAGES;
                }
            }
            let tier = |place: usize| choices[mix / 4 / place % 3];
            let mut own = role_overwrite(MEMBER, tier(9).0, tier(9).1);
            own.kind = "member".into();
            own.generation = Some(1);
            config.channels[0].overwrites = vec![
                role_overwrite("everyone", tier(1).0, tier(1).1),
                role_overwrite("member", tier(3).0, tier(3).1),
                own,
            ];
            let before = can_post(&config, member, None, "general").unwrap();
            assert_eq!(can_attach(&config, member, None, "general"), Ok(false));
            grant_beside(&mut config, SEND_MESSAGES, ATTACH_FILES);
            assert_eq!(validate(&config, |_| Some(1)), Ok(()));
            assert_eq!(
                can_post(&config, member, None, "general"),
                Ok(before),
                "{mix}"
            );
            assert_eq!(
                can_attach(&config, member, None, "general"),
                Ok(before),
                "{mix}"
            );
            assert!(!grant_beside(&mut config, SEND_MESSAGES, ATTACH_FILES));
        }

        // An explicit denial stays, and roles that cannot send get nothing.
        let mut config = config();
        config.channels[0].overwrites = vec![role_overwrite("member", SEND_MESSAGES, ATTACH_FILES)];
        assert!(grant_beside(&mut config, SEND_MESSAGES, ATTACH_FILES));
        assert_eq!(config.channels[0].overwrites[0].allow, SEND_MESSAGES);
        assert_eq!(config.roles[0].permissions & ATTACH_FILES, 0);
        assert_eq!(config.roles[1].permissions, SEND_MESSAGES | ATTACH_FILES);
    }

    #[test]
    fn a_synced_channel_follows_its_category() {
        let member = Some((MEMBER, 1));
        let all = VIEW_CHANNEL | READ_MESSAGE_HISTORY | SEND_MESSAGES | ATTACH_FILES;
        let mut config = config();
        config.roles[0].permissions = all;
        config.channels[0].kind = "category".into();
        config.channels[0].id = "private".into();
        let mut channel = config.channels[0].clone();
        channel.id = "secret".into();
        channel.kind = "text".into();
        channel.position = 1;
        channel.parent_id = Some("private".into());
        channel.permissions_mode = "category".into();
        config.channels.push(channel);
        let rights = |config: &Config| {
            [can_read, can_post, can_attach].map(|rule| rule(config, member, None, "secret"))
        };
        assert_eq!(rights(&config), [Ok(true); 3]);
        for (deny, expected) in [
            (VIEW_CHANNEL, [Ok(false); 3]),
            (READ_MESSAGE_HISTORY, [Ok(false); 3]),
            (SEND_MESSAGES, [Ok(true), Ok(false), Ok(false)]),
            (ATTACH_FILES, [Ok(true), Ok(true), Ok(false)]),
        ] {
            config.channels[0].overwrites = vec![role_overwrite("everyone", 0, deny)];
            assert_eq!(rights(&config), expected, "{deny}");
            let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
            assert_eq!(
                permissions(&config, member, None, "secret", Action::History),
                Ok(read & !deny)
            );
        }
        // Once the channel has its own rules, the category's no longer apply.
        config.channels[1].permissions_mode = "custom".into();
        assert_eq!(rights(&config), [Ok(true); 3]);
        // A category that is gone opens nothing.
        config.channels[1].permissions_mode = "category".into();
        config.channels[1].parent_id = Some("gone".into());
        assert!(rights(&config).iter().all(Result::is_err));
    }

    type Rule = fn(&Config, Option<(&str, i64)>, Option<&str>, &str) -> Result<bool, &'static str>;

    /// The gateway counts a yes to posting as one to reading as well.
    #[test]
    fn whoever_may_post_in_a_channel_may_read_it() {
        let bits = [
            VIEW_CHANNEL,
            READ_MESSAGE_HISTORY,
            SEND_MESSAGES,
            MANAGE_MESSAGES,
            ADMINISTRATOR,
        ];
        let sets: Vec<u64> = (0..1_u64 << bits.len())
            .map(|set| {
                let held = bits.iter().enumerate().filter(|(n, _)| set >> n & 1 == 1);
                held.fold(0, |all, (_, bit)| all | bit)
            })
            .collect();
        let mut config = config();
        let mut posts = 0;
        for kind in [
            "text",
            "announcement",
            "forum",
            "voice",
            "stage",
            "category",
        ] {
            config.channels[0].kind = kind.into();
            for &role in &sets {
                config.roles[0].permissions = role;
                for &denied in &sets {
                    let deny = denied & !ADMINISTRATOR;
                    config.channels[0].overwrites = vec![role_overwrite("everyone", 0, deny)];
                    for (member, owner) in [(MEMBER, None), (MEMBER, Some(MEMBER))] {
                        let may = |rule: Rule| rule(&config, Some((member, 1)), owner, "general");
                        if may(can_post) == Ok(true) {
                            posts += 1;
                            assert_eq!(may(can_read), Ok(true), "{kind} {role} {deny}");
                        }
                    }
                }
            }
        }
        assert!(posts > 0);
    }

    #[test]
    fn only_text_and_announcement_channels_hold_messages() {
        let mut config = config();
        for (kind, expected) in [
            ("text", true),
            ("announcement", true),
            ("forum", false),
            ("voice", false),
            ("stage", false),
            ("category", false),
        ] {
            config.channels[0].kind = kind.into();
            for rule in [can_read, can_post, can_attach] {
                assert_eq!(
                    rule(&config, Some((MEMBER, 1)), Some(MEMBER), "general"),
                    Ok(expected),
                    "{kind}"
                );
            }
        }
        assert!(can_post(&config, Some((MEMBER, 1)), None, "missing").is_err());
    }

    #[test]
    fn permission_bits_have_discords_values() {
        for (permission, bit) in [
            (CREATE_INSTANT_INVITE, 0),
            (MANAGE_GUILD, 5),
            (BAN_MEMBERS, 2),
            (MANAGE_CHANNELS, 4),
            (ADD_REACTIONS, 6),
            (VIEW_AUDIT_LOG, 7),
            (STREAM, 9),
            (MANAGE_MESSAGES, 13),
            (EMBED_LINKS, 14),
            (ATTACH_FILES, 15),
            (MENTION_EVERYONE, 17),
            (MUTE_MEMBERS, 22),
            (MOVE_MEMBERS, 24),
            (MANAGE_ROLES, 28),
            (MANAGE_WEBHOOKS, 29),
            (MANAGE_GUILD_EXPRESSIONS, 30),
            (USE_APPLICATION_COMMANDS, 31),
            (REQUEST_TO_SPEAK, 32),
            (MANAGE_EVENTS, 33),
            (CREATE_PUBLIC_THREADS, 35),
            (CREATE_PRIVATE_THREADS, 36),
            (SEND_MESSAGES_IN_THREADS, 38),
            (CREATE_GUILD_EXPRESSIONS, 43),
            (CREATE_EVENTS, 44),
            (SEND_POLLS, 49),
            (PIN_MESSAGES, 51),
        ] {
            assert_eq!(permission, 1 << bit);
        }
    }

    fn role_overwrite(id: &str, allow: u64, deny: u64) -> Overwrite {
        Overwrite {
            kind: "role".into(),
            id: id.into(),
            generation: None,
            allow,
            deny,
        }
    }

    fn member_overwrite(generation: i64, allow: u64, deny: u64) -> Overwrite {
        Overwrite {
            kind: "member".into(),
            id: MEMBER.into(),
            generation: Some(generation),
            allow,
            deny,
        }
    }

    #[test]
    fn everyone_overwrite_and_assigned_role_tier_apply_in_order() {
        let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        let send = read | SEND_MESSAGES;
        let mut config = config();
        config.roles[1].permissions = 0;

        // @everyone allows send, but the assigned-role tier denies it.
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", SEND_MESSAGES, 0),
            role_overwrite("member", 0, SEND_MESSAGES),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );

        // @everyone denies send, but the assigned-role tier allows it.
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", 0, SEND_MESSAGES),
            role_overwrite("member", SEND_MESSAGES, 0),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            send
        );
    }

    #[test]
    fn assigned_role_overwrites_combine_allow_over_deny() {
        let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        let send = read | SEND_MESSAGES;
        let mut config = config();
        config.roles[1].permissions = 0;
        config.roles.push(Role {
            id: "granter".into(),
            name: "Granter".into(),
            position: 2,
            color: None,
            hoist: false,
            permissions: 0,
        });
        config.assignments[0].role_ids = vec!["member".into(), "granter".into()];
        config.channels[0].overwrites = vec![
            role_overwrite("member", 0, SEND_MESSAGES),
            role_overwrite("granter", SEND_MESSAGES, 0),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            send
        );

        config.channels[0].overwrites = vec![role_overwrite("member", 0, SEND_MESSAGES)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );
    }

    #[test]
    fn owner_and_administrator_bypass_channel_overwrites() {
        let required = VIEW_CHANNEL | READ_MESSAGE_HISTORY | SEND_MESSAGES;
        let mut config = config();
        config.roles[0].permissions = 0;
        config.roles[1].permissions = 0;
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", 0, required),
            role_overwrite("member", 0, required),
            member_overwrite(1, 0, required),
        ];

        assert_eq!(
            permissions(
                &config,
                Some((MEMBER, 1)),
                Some(MEMBER),
                "general",
                Action::Send
            )
            .unwrap(),
            required
        );
        assert_eq!(
            permissions(
                &config,
                Some((MEMBER, 1)),
                Some("m_other"),
                "general",
                Action::Send
            )
            .unwrap(),
            0
        );

        config.roles[1].permissions = ADMINISTRATOR;
        assert_eq!(
            permissions(
                &config,
                Some((MEMBER, 1)),
                Some("m_other"),
                "general",
                Action::Send
            )
            .unwrap(),
            required
        );

        config.roles[1].permissions = 0;
        assert_eq!(
            permissions(
                &config,
                Some((MEMBER, 1)),
                Some("m_other"),
                "general",
                Action::Send
            )
            .unwrap(),
            0
        );
    }

    #[test]
    fn resolver_conflicts_follow_documented_tier_order() {
        let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        let send = read | SEND_MESSAGES;
        let mut config = config();
        config.roles[1].permissions = SEND_MESSAGES;

        // Base @everyone plus assigned roles, then the @everyone overwrite.
        config.channels[0].overwrites = vec![role_overwrite("everyone", 0, SEND_MESSAGES)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );

        // The combined assigned-role tier overrides @everyone; an allow from
        // one assigned role wins over a deny from another.
        config.roles[1].permissions = 0;
        config.roles.push(Role {
            id: "granter".into(),
            name: "Granter".into(),
            position: 2,
            color: None,
            hoist: false,
            permissions: 0,
        });
        config.assignments[0].role_ids = vec!["member".into(), "granter".into()];
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", 0, SEND_MESSAGES),
            role_overwrite("member", 0, SEND_MESSAGES),
            role_overwrite("granter", SEND_MESSAGES, 0),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            send
        );

        // The exact-generation member overwrite overrides the role tier.
        config.channels[0]
            .overwrites
            .push(member_overwrite(1, 0, SEND_MESSAGES));
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );

        // A stale-generation member overwrite cannot override the role tier.
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", SEND_MESSAGES, 0),
            role_overwrite("member", 0, SEND_MESSAGES),
            member_overwrite(2, SEND_MESSAGES, 0),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );

        config.channels[0].overwrites.pop();
        config.channels[0]
            .overwrites
            .push(member_overwrite(1, SEND_MESSAGES, 0));
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            send
        );
    }

    #[test]
    fn member_overwrite_requires_exact_generation_and_overrides_role_tier() {
        let read = VIEW_CHANNEL | READ_MESSAGE_HISTORY;
        let send = read | SEND_MESSAGES;
        let mut config = config();
        config.roles[1].permissions = 0;

        config.channels[0].overwrites = vec![member_overwrite(2, SEND_MESSAGES, 0)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );

        config.channels[0].overwrites = vec![
            role_overwrite("member", 0, SEND_MESSAGES),
            member_overwrite(1, SEND_MESSAGES, 0),
        ];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            send
        );

        config.roles[1].permissions = SEND_MESSAGES;
        config.channels[0].overwrites = vec![member_overwrite(1, 0, SEND_MESSAGES)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Send).unwrap(),
            read
        );
    }

    #[test]
    fn voice_actions_require_connect_and_speak_with_overwrites() {
        let mut config = config();
        config.roles[0].permissions = VIEW_CHANNEL | CONNECT;
        config.roles[1].permissions = SPEAK;

        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Connect).unwrap(),
            VIEW_CHANNEL | CONNECT
        );
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Speak).unwrap(),
            VIEW_CHANNEL | CONNECT | SPEAK
        );

        config.channels[0].overwrites = vec![role_overwrite("member", 0, CONNECT)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Connect).unwrap(),
            VIEW_CHANNEL
        );
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Speak).unwrap(),
            VIEW_CHANNEL | SPEAK
        );

        config.roles[0].permissions = VIEW_CHANNEL;
        config.roles[1].permissions = 0;
        config.channels[0].overwrites = vec![role_overwrite("member", CONNECT | SPEAK, 0)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Connect).unwrap(),
            VIEW_CHANNEL | CONNECT
        );
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Speak).unwrap(),
            VIEW_CHANNEL | CONNECT | SPEAK
        );

        config.channels[0].overwrites = vec![member_overwrite(2, CONNECT | SPEAK, 0)];
        assert_eq!(
            permissions(&config, Some((MEMBER, 1)), None, "general", Action::Speak).unwrap(),
            VIEW_CHANNEL
        );
    }

    #[test]
    fn voice_permissions_require_a_voice_channel_and_select_seat_bits() {
        let mut config = config();
        config.roles[0].permissions = VIEW_CHANNEL | CONNECT;
        config.roles[1].permissions = SPEAK;
        config.channels.push(Channel {
            id: "voice".into(),
            name: "Voice".into(),
            kind: "voice".into(),
            parent_id: None,
            position: 1,
            topic: None,
            slowmode_seconds: 0,
            permissions_mode: "custom".into(),
            overwrites: vec![],
            forum: None,
        });

        assert!(validate(&config, |member| (member == MEMBER).then_some(1)).is_ok());
        assert_eq!(
            voice_permissions(&config, Some((MEMBER, 1)), None, "voice", VoiceSeat::Listen)
                .unwrap(),
            VIEW_CHANNEL | CONNECT
        );
        assert_eq!(
            voice_permissions(
                &config,
                Some((MEMBER, 1)),
                None,
                "voice",
                VoiceSeat::Publish
            )
            .unwrap(),
            VIEW_CHANNEL | CONNECT | SPEAK
        );
        assert_eq!(
            voice_permissions(
                &config,
                Some((MEMBER, 1)),
                None,
                "general",
                VoiceSeat::Listen
            ),
            Err("no such seat in this channel")
        );
    }

    #[test]
    fn each_kind_of_channel_has_its_own_seats() {
        use VoiceSeat::{Ask, Listen, Moderate, Publish, Send, Speak, Watch};
        let all = [Listen, Publish, Send, Watch, Ask, Speak, Moderate];
        let seats = |kind: &str| {
            let given = all
                .iter()
                .filter(|seat| seat_rights(kind, **seat).is_some());
            given.copied().collect::<Vec<_>>()
        };
        assert_eq!(seats("voice"), [Listen, Publish, Send, Watch]);
        // No camera or screen, and above all no seat that speaks by `SPEAK`.
        assert_eq!(seats("stage"), [Listen, Ask, Speak, Moderate]);
        for kind in ["text", "announcement", "forum", "category", "other"] {
            assert_eq!(seats(kind), []);
        }
    }

    #[test]
    fn a_stage_seat_needs_each_of_its_rights() {
        let mut config = config();
        config.channels[0].kind = "stage".into();
        config.roles[1].permissions = 0;
        let sits = |config: &Config, seat| {
            may_sit(config, Some((MEMBER, 1)), None, "general", seat).unwrap()
        };
        let all = VIEW_CHANNEL | CONNECT | SPEAK | STREAM | REQUEST_TO_SPEAK | MUTE_MEMBERS;
        for (seat, needed) in [
            (VoiceSeat::Listen, 0),
            (VoiceSeat::Speak, 0),
            (VoiceSeat::Ask, REQUEST_TO_SPEAK),
            (VoiceSeat::Moderate, MUTE_MEMBERS),
        ] {
            let needed = needed | VIEW_CHANNEL | CONNECT;
            config.channels[0].overwrites.clear();
            config.roles[0].permissions = needed;
            assert!(sits(&config, seat), "{seat:?}");
            config.roles[0].permissions = all;
            for bit in (0..64).map(|bit| 1_u64 << bit).filter(|bit| all & bit != 0) {
                config.channels[0].overwrites = vec![role_overwrite("everyone", 0, bit)];
                assert_eq!(sits(&config, seat), needed & bit == 0, "{seat:?} {bit}");
            }
        }
        // Not even the owner publishes, or shows a picture, as in a voice channel.
        let owner = |seat| may_sit(&config, Some((MEMBER, 1)), Some(MEMBER), "general", seat);
        for seat in [VoiceSeat::Publish, VoiceSeat::Send, VoiceSeat::Watch] {
            assert_eq!(owner(seat), Ok(false));
        }
        assert_eq!(owner(VoiceSeat::Moderate), Ok(true));
    }

    #[test]
    fn a_picture_needs_video_and_not_speak() {
        let mut config = config();
        config.channels[0].kind = "voice".into();
        config.channels[0].overwrites.clear();
        config.roles[1].permissions = 0;
        let bits = |config: &Config, seat| {
            voice_permissions(config, Some((MEMBER, 1)), None, "general", seat).unwrap()
        };
        let all = [VIEW_CHANNEL, CONNECT, STREAM];
        config.roles[0].permissions = all.iter().sum();
        assert_eq!(
            bits(&config, VoiceSeat::Send),
            VIEW_CHANNEL | CONNECT | STREAM
        );
        assert_eq!(bits(&config, VoiceSeat::Watch), VIEW_CHANNEL | CONNECT);
        // Each right alone missing.
        for missing in all {
            config.channels[0].overwrites = vec![role_overwrite("everyone", 0, missing)];
            assert_eq!(bits(&config, VoiceSeat::Send) & missing, 0);
            assert_eq!(
                bits(&config, VoiceSeat::Watch),
                (VIEW_CHANNEL | CONNECT) & !missing
            );
        }
    }

    #[test]
    fn moderation_requires_an_exact_role_generation_or_owner_generation() {
        let mut config = config();
        config.roles[1].permissions = 0;
        config.roles.push(Role {
            id: "named-moderator".into(),
            name: "Moderator".into(),
            position: 2,
            color: None,
            hoist: false,
            permissions: 0,
        });
        config.assignments[0].role_ids = vec!["member".into(), "named-moderator".into()];

        // A role name alone is not authority.
        assert!(!can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_owner", 1))
        ));

        config.roles[2].permissions = MODERATE_MEMBERS;
        assert!(can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_owner", 1))
        ));
        assert!(!can_moderate(
            &config,
            Some((MEMBER, 2)),
            Some(("m_owner", 1))
        ));

        config.roles[2].permissions = ADMINISTRATOR;
        assert!(can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_owner", 1))
        ));

        // The owner is recognized only by the exact owner generation.
        config.roles[2].permissions = 0;
        assert!(can_moderate(&config, Some((MEMBER, 1)), Some((MEMBER, 1))));
        assert!(!can_moderate(&config, Some((MEMBER, 1)), Some((MEMBER, 2))));
        assert!(!can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_other", 1))
        ));
        assert!(!can_moderate(&config, None, Some((MEMBER, 1))));
    }

    #[test]
    fn kicks_require_authority_and_a_strictly_higher_assigned_role() {
        const TARGET: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let owner = ("m_owner", 1);
        let actor = (MEMBER, 1);
        let target = (TARGET, 1);
        let mut config = config();
        config.roles[1].permissions = 0;
        for (id, position) in [("staff", 2), ("top", 3)] {
            config.roles.push(Role {
                id: id.into(),
                name: id.into(),
                position,
                color: None,
                hoist: false,
                permissions: 0,
            });
        }
        config.assignments[0].role_ids = vec!["staff".into(), "member".into()];
        config.assignments.push(Assignment {
            member: TARGET.into(),
            generation: 1,
            role_ids: vec!["member".into()],
        });

        // A higher position alone, or MODERATE_MEMBERS, is not authority.
        assert!(!can_kick(&config, actor, target, owner));
        config.roles[2].permissions = MODERATE_MEMBERS;
        assert!(!can_kick(&config, actor, target, owner));
        for bit in [KICK_MEMBERS, ADMINISTRATOR] {
            config.roles[2].permissions = bit;
            assert!(can_kick(&config, actor, target, owner));
            assert!(can_kick(&config, actor, ("m_roleless", 1), owner));
            // Stale actors, missing actors, self and the owner are refused.
            assert!(!can_kick(&config, (MEMBER, 2), target, owner));
            assert!(!can_kick(&config, actor, (MEMBER, 1), owner));
            assert!(!can_kick(&config, actor, (MEMBER, 2), owner));
            assert!(!can_kick(&config, actor, target, (TARGET, 1)));
            assert!(!can_kick(&config, actor, target, (TARGET, 2)));

            // Equal and higher target positions are refused.
            for role in ["staff", "top"] {
                config.assignments[1].role_ids = vec!["member".into(), role.into()];
                assert!(!can_kick(&config, actor, target, owner));
            }
            config.assignments[1].role_ids = vec!["member".into()];
        }

        // Authority received only through @everyone stays at position zero.
        config.roles[0].permissions |= KICK_MEMBERS | ADMINISTRATOR;
        assert!(!can_kick(&config, ("m_roleless", 1), target, owner));
        assert!(!can_kick(&config, ("m_roleless", 1), ("m_other", 1), owner));
        assert_eq!(KICK_MEMBERS, 1_u64 << 1);
    }

    #[test]
    fn kicks_and_timeouts_share_one_rank_rule() {
        use MemberDecision::{Allowed, Denied, TargetProtected};
        const TARGET: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let owner = ("m_owner", 2);
        let actor = (MEMBER, 1);
        let target = (TARGET, 1);
        for (action, permission, other) in [
            (MemberAction::Kick, KICK_MEMBERS, MODERATE_MEMBERS),
            (MemberAction::TimeOut, MODERATE_MEMBERS, KICK_MEMBERS),
            (
                MemberAction::Ban,
                BAN_MEMBERS,
                KICK_MEMBERS | MODERATE_MEMBERS,
            ),
        ] {
            let decide = |config: &Config, actor, target| {
                decide_member_action(config, action, actor, target, owner)
            };
            let mut config = config();
            config.roles[1].permissions = 0;
            for (id, position) in [("low", 2), ("middle", 3), ("high", 4)] {
                config.roles.push(Role {
                    id: id.into(),
                    name: id.into(),
                    position,
                    color: None,
                    hoist: false,
                    permissions: 0,
                });
            }
            config.assignments.push(Assignment {
                member: TARGET.into(),
                generation: 1,
                role_ids: vec![],
            });
            let hold = |config: &mut Config, held: &[&str]| {
                config.assignments[1].role_ids = held.iter().map(|id| (*id).to_owned()).collect();
            };

            // The permission may come from a lower role than the one that
            // decides the rank. The other action's permission is no authority.
            config.assignments[0].role_ids = vec!["low".into(), "middle".into()];
            assert_eq!(decide(&config, actor, target), Denied);
            config.roles[2].permissions = other;
            assert_eq!(decide(&config, actor, target), Denied);
            for bit in [permission, ADMINISTRATOR] {
                config.roles[2].permissions = bit;
                for (held, expected) in [
                    (&[][..], Allowed),
                    (&["member"], Allowed),
                    (&["middle"], TargetProtected),
                    (&["member", "middle"], TargetProtected),
                    (&["high"], TargetProtected),
                    (&["high", "member"], TargetProtected),
                ] {
                    hold(&mut config, held);
                    assert_eq!(decide(&config, actor, target), expected, "{held:?}");
                    // The owner outranks everyone at the exact generation only.
                    assert_eq!(decide(&config, owner, target), Allowed);
                    assert_eq!(decide(&config, ("m_owner", 1), target), Denied);
                }
                // Nobody acts on themselves or the owner, at any generation.
                for generation in [1, 2] {
                    assert_eq!(decide(&config, actor, (MEMBER, generation)), Denied);
                    assert_eq!(decide(&config, owner, ("m_owner", generation)), Denied);
                    assert_eq!(
                        decide(&config, actor, ("m_owner", generation)),
                        TargetProtected
                    );
                }
                assert_eq!(decide(&config, (MEMBER, 2), ("m_other", 1)), Denied);
            }

            // Authority received only through @everyone stays at position zero.
            config.roles[0].permissions |= permission;
            assert_eq!(
                decide(&config, ("m_roleless", 1), ("m_other", 1)),
                TargetProtected
            );
        }
    }

    #[test]
    fn administrators_can_be_kicked_by_rank_but_never_timed_out() {
        use MemberDecision::{Allowed, OnlyShortenTimeout, TargetProtected};
        const TARGET: &str = "m_bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
        let owner = ("m_owner", 1);
        let target = (TARGET, 1);
        let mut config = config();
        config.roles[1].permissions = ADMINISTRATOR;
        config.roles.push(Role {
            id: "above".into(),
            name: "above".into(),
            position: 2,
            color: None,
            hoist: false,
            permissions: KICK_MEMBERS | MODERATE_MEMBERS | BAN_MEMBERS,
        });
        config.assignments[0].role_ids = vec!["above".into()];
        config.assignments.push(Assignment {
            member: TARGET.into(),
            generation: 1,
            role_ids: vec!["member".into()],
        });
        let decide = |config: &Config, action, actor| {
            decide_member_action(config, action, actor, target, owner)
        };
        for actor in [(MEMBER, 1), owner] {
            assert_eq!(decide(&config, MemberAction::Kick, actor), Allowed);
            assert_eq!(decide(&config, MemberAction::Ban, actor), Allowed);
            assert_eq!(
                decide(&config, MemberAction::TimeOut, actor),
                OnlyShortenTimeout
            );
        }
        // An administrator is still protected from a lower or equal rank.
        for held in ["member", "above"] {
            config.assignments[1].role_ids = vec!["member".into(), held.into()];
            config.assignments[1].role_ids.dedup();
            let expected = if held == "above" {
                TargetProtected
            } else {
                OnlyShortenTimeout
            };
            assert_eq!(
                decide(&config, MemberAction::TimeOut, (MEMBER, 1)),
                expected
            );
        }
        config.assignments[1].role_ids = vec!["member".into()];
        assert!(exempt_from_timeouts(&config, target, owner));
        // The exemption follows the current role, generation and ownership.
        assert!(!exempt_from_timeouts(&config, (TARGET, 2), owner));
        assert!(!exempt_from_timeouts(&config, (MEMBER, 1), owner));
        assert!(exempt_from_timeouts(&config, owner, owner));
        assert!(!exempt_from_timeouts(&config, ("m_owner", 2), owner));
        config.roles[1].permissions = MODERATE_MEMBERS;
        assert!(!exempt_from_timeouts(&config, target, owner));
        for actor in [(MEMBER, 1), owner] {
            assert_eq!(decide(&config, MemberAction::TimeOut, actor), Allowed);
        }
        // ADMINISTRATOR for @everyone exempts everyone.
        config.roles[0].permissions |= ADMINISTRATOR;
        assert_eq!(
            decide(&config, MemberAction::TimeOut, owner),
            OnlyShortenTimeout
        );
    }

    #[test]
    fn bans_are_seen_and_lifted_with_the_permission_alone() {
        let owner = ("m_owner", 1);
        let member = (MEMBER, 1);
        let mut config = config();
        for (bits, expected) in [
            (0, false),
            (KICK_MEMBERS | MODERATE_MEMBERS, false),
            (BAN_MEMBERS, true),
            (ADMINISTRATOR, true),
        ] {
            config.roles[1].permissions = bits;
            assert_eq!(can_manage_bans(&config, member, owner), expected);
            assert!(!can_manage_bans(&config, (MEMBER, 2), owner));
            assert!(can_manage_bans(&config, owner, owner));
            assert!(!can_manage_bans(&config, ("m_owner", 2), owner));
        }
    }

    #[test]
    fn owner_kicks_only_at_the_exact_generation_and_never_themselves() {
        let mut config = config();
        config.roles[1].permissions = ADMINISTRATOR;
        let target = (MEMBER, 1);
        let owner = ("m_owner", 2);
        assert!(can_kick(&config, owner, target, owner));
        assert!(!can_kick(&config, ("m_owner", 1), target, owner));
        assert!(!can_kick(&config, owner, ("m_owner", 2), owner));
    }

    #[test]
    fn moderate_members_is_discord_bit_40_not_manage_roles_bit_28() {
        let mut config = config();
        config.roles[1].permissions = 1_u64 << 28;
        assert!(!can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_owner", 1))
        ));

        config.roles[1].permissions = 1_u64 << 40;
        assert!(can_moderate(
            &config,
            Some((MEMBER, 1)),
            Some(("m_owner", 1))
        ));
        assert_eq!(MODERATE_MEMBERS, 1_u64 << 40);
        assert_eq!(MODERATE_MEMBERS, 1_099_511_627_776);
    }

    #[test]
    fn removing_a_member_strips_assignments_and_member_overwrites() {
        let mut config = config();
        config.channels[0].overwrites = vec![
            role_overwrite("everyone", SEND_MESSAGES, 0),
            member_overwrite(1, 0, SEND_MESSAGES),
        ];
        assert!(remove_member(&mut config, MEMBER));
        assert!(config.assignments.is_empty());
        assert_eq!(config.channels[0].overwrites.len(), 1);
        assert_eq!(config.channels[0].overwrites[0].kind, "role");
        assert!(!remove_member(&mut config, MEMBER));
    }
}
