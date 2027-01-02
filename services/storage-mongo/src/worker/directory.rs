//! The member directory: roles, channels and members as one viewer may see them.
//!
//! The answer is split into sections, and each section has a digest of exactly
//! what this viewer receives. The caller sends the digests that it holds and
//! gets the sections that differ. That one exchange is the unchanged check, the
//! delta and the paging. A digest names content and never grants anything.
use super::{
    access::AnyMember,
    catalog::{
        attaches, can_post_forum, forum_value, listed, may_sit, may_stream, posts, voice_seats,
    },
    chat::exact_key,
    community_icon::BANNER,
    corrupt,
    dispatch::{member, After, Context, Feature, MemberCommand},
    forum::Access,
    grants::Grant,
    mentions::may_mention_all,
    message_reactions::may_start,
    pairwise,
    profiles::Profile,
    role_icon, rows, text_threads,
    wire::{request, Digest},
    wire_ids::scoped_id,
    DateTime, Failure, Reply,
};
use crate::Store;
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine as _};
use intercord_storage::{
    admission::{Member, Membership},
    roles::{self, Channel, Config, VoiceSeat},
};
use mongodb::{
    bson::{doc, Document},
    error::{Error, Result as MongoResult},
    sync::ClientSession,
};
use serde::{de::Error as _, Deserialize, Deserializer, Serialize};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};
use std::{
    collections::HashMap,
    sync::Arc,
    time::{Duration, Instant},
};

/// Members are grouped by the first character of their key, which is random.
const BUCKETS: usize = 64;
const ALPHABET: &[u8; BUCKETS] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
/// The head, the latest messages and the buckets.
const SECTIONS: usize = 2 + BUCKETS;
/// 96 bits in base64url.
const DIGEST_CHARS: usize = 16;
/// The digest of an empty bucket, and what a caller sends for a missing section.
const NOTHING: &str = "AAAAAAAAAAAAAAAA";
/// More active members than this fail. The gateway and client use the same limit.
const MAX_LISTED: usize = 5_000;
/// Members in one answer, in bytes of JSON. A larger list takes several calls.
const PAGE_BYTES: usize = 512 * 1024;
/// Joins and departures move a counter that is part of the cache key. The age
/// limit covers the changes that move none: a first Discord ID bound through
/// another worker, and a row that someone edits in the database by hand.
const MAX_AGE: Duration = Duration::from_secs(60);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Directory {
    pub session: Digest,
    #[serde(default, deserialize_with = "known")]
    pub known: Option<String>,
    /// A gateway that can pass names and pictures on asks for them. An older
    /// one refuses a member with fields that it doesn't know.
    #[serde(default)]
    pub profiles: bool,
    /// A gateway that can pass on the ID that a mention of a role needs asks
    /// for it, for the same reason.
    #[serde(default, rename = "roleIds")]
    pub role_ids: bool,
    /// The same for the icons of roles.
    #[serde(default, rename = "roleIcons")]
    pub role_icons: bool,
    /// And for the community's banner.
    #[serde(default)]
    pub banner: bool,
    /// What the member may do with threads in text and announcement channels, for
    /// the same reason. `ping` says that this worker knows it.
    #[serde(default, rename = "threadRights")]
    pub thread_rights: bool,
    /// Whether the member may share a camera or screen in each voice channel, in
    /// the same way.
    #[serde(default, rename = "streamRights")]
    pub stream_rights: bool,
    /// The generation of every member, for a gateway that fills it into a
    /// command such as `thread_member`. It must not pass them on: to others than
    /// moderators they would say how often somebody left.
    #[serde(default)]
    pub generations: bool,
}

request!(
    Directory,
    "directory",
    optional: ["known", "profiles", "roleIds", "roleIcons", "banner", "threadRights", "streamRights", "generations"],
    example: { "session": "b".repeat(64), "known": NOTHING.repeat(SECTIONS), "profiles": true,
        "roleIds": true, "roleIcons": true, "banner": true, "threadRights": true, "streamRights": true,
        "generations": true }
);

fn known<'de, D: Deserializer<'de>>(input: D) -> Result<Option<String>, D::Error> {
    let raw = String::deserialize(input)?;
    if raw.len() == SECTIONS * DIGEST_CHARS && raw.bytes().all(|b| ALPHABET.contains(&b)) {
        Ok(Some(raw))
    } else {
        Err(D::Error::custom("invalid directory digests"))
    }
}

pub(super) struct Person {
    pub(super) id: String,
    pub(super) discord_id: Option<String>,
    pub(super) generation: i64,
    pub(super) profile: Option<Profile>,
}

/// The member sections for one role revision. They do not depend on the viewer
/// except for the generations, which only some viewers receive.
struct Buckets {
    revision: i64,
    digests: Vec<String>,
    members: Vec<Vec<Value>>,
    bytes: Vec<usize>,
}

/// The active members at one point in the community's history.
struct Roster {
    joins: i64,
    departures: i64,
    read: Instant,
    people: Vec<Person>,
}

/// What the worker remembers between directory reads, kept only after the
/// transaction that read it has committed. Each transaction reads the counters
/// again, so a join, departure, role change or message is never missed, also
/// from another worker. `MAX_AGE` names the changes that can show up late.
#[derive(Clone, Default)]
pub(super) struct Cache {
    roster: Option<Arc<Roster>>,
    /// Without and with generations, then the same with profiles.
    buckets: [Option<Arc<Buckets>>; 4],
    /// Every accepted message moves this counter.
    messages: i64,
    latest: HashMap<String, Option<(i64, DateTime)>>,
    /// Sign-ins so far. A read that began before one is not kept.
    sign_ins: u64,
}

impl Cache {
    pub(super) fn refresh_messages(&mut self, messages: i64) {
        if self.messages != messages {
            self.latest.clear();
            self.messages = messages;
        }
    }

    pub(super) fn last_message(
        &mut self,
        store: &Store<'_>,
        session: &mut ClientSession,
        channel: &str,
    ) -> MongoResult<Option<(i64, DateTime)>> {
        if let Some(latest) = self.latest.get(channel) {
            return Ok(*latest);
        }
        let latest = store
            .newest_live_row(session, channel)?
            .map(|(seq, row)| super::chat::message_time(&row).map(|at| (seq, at)))
            .transpose()?;
        self.latest.insert(channel.to_owned(), latest);
        Ok(latest)
    }

    /// Sign-in can add a Discord ID to an older member row. No counter moves
    /// then, so this clears the cache of the worker that handled the sign-in.
    pub(super) fn bound(&mut self, grant: &Grant) {
        self.sign_ins += 1;
        let (member, discord_id) = (&grant.member, grant.discord_id.as_deref());
        let stale = self.roster.as_ref().is_some_and(|roster| {
            roster
                .people
                .iter()
                .any(|person| person.id == *member && person.discord_id.as_deref() != discord_id)
        });
        if stale && discord_id.is_some() {
            *self = Self {
                sign_ins: self.sign_ins,
                ..Self::default()
            };
        }
    }

    /// Commands can overlap once one has passed its deadline. A read that began
    /// before a sign-in may miss the Discord ID that the sign-in stored.
    pub(super) fn keep(&mut self, read: Self) {
        if read.sign_ins == self.sign_ins {
            *self = read;
        }
    }
}

fn bucket(member: &str) -> MongoResult<usize> {
    let first = member.as_bytes().get(2).ok_or_else(corrupt)?;
    ALPHABET
        .iter()
        .position(|letter| letter == first)
        .ok_or_else(corrupt)
}

impl Store<'_> {
    /// The digest and size of one section. The scope is part of it, so that two
    /// communities with the same rows never have the same digests.
    pub(super) fn section(
        &self,
        name: &str,
        content: &impl Serialize,
    ) -> MongoResult<(String, usize)> {
        let scope = (self.scope.origin, self.scope.community_id, name);
        let mut hash = Sha256::new();
        hash.update(serde_json::to_vec(&scope).map_err(|_| corrupt())?);
        let body = serde_json::to_vec(content).map_err(|_| corrupt())?;
        hash.update(&body);
        let mut digest = URL_SAFE_NO_PAD.encode(hash.finalize());
        digest.truncate(DIGEST_CHARS);
        if digest == NOTHING {
            return Err(corrupt());
        }
        Ok((digest, body.len()))
    }

    pub(super) fn active_people(&self, session: &mut ClientSession) -> MongoResult<Vec<Person>> {
        // A range over the whole key uses the `_id` index. A filter on its
        // inner fields would read every row of every community.
        let bound = |member: &str| {
            let mut key = rows::key(self.scope);
            key.insert("member", member);
            key
        };
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(doc! {"_id":{"$gte":bound("m_"),"$lt":bound("m`")}, "active":true})
            .sort(doc! {"_id":1})
            .limit(MAX_LISTED as i64 + 1)
            .session(&mut *session)
            .run()?;
        let mut people = Vec::new();
        for row in cursor.iter(session) {
            let row = row?;
            let id = row
                .get_document("_id")
                .and_then(|key| key.get_str("member"))
                .map_err(|_| corrupt())?;
            let member = Member {
                scope: self.scope,
                id,
            };
            exact_key(&row, rows::member_key(member))?;
            let Membership::Active { generation, .. } =
                rows::membership(member, Some(&row)).map_err(Error::custom)?
            else {
                return Err(corrupt());
            };
            if !pairwise(id) || people.len() >= MAX_LISTED {
                return Err(corrupt());
            }
            people.push(Person {
                id: id.to_owned(),
                discord_id: rows::discord_id(&row).map_err(Error::custom)?,
                generation,
                profile: None,
            });
        }
        Ok(people)
    }

    fn roster_now(
        &self,
        session: &mut ClientSession,
        cache: &mut Cache,
        departures: i64,
    ) -> MongoResult<Arc<Roster>> {
        let policy = self
            .read(session, "policies", rows::key(self.scope))?
            .ok_or_else(corrupt)?;
        let (_, joins) = rows::policy(self.scope, &policy).map_err(Error::custom)?;
        if let Some(roster) = &cache.roster {
            if roster.joins == joins
                && roster.departures == departures
                && roster.read.elapsed() < MAX_AGE
            {
                return Ok(roster.clone());
            }
        }
        let read = Instant::now();
        let mut people = self.active_people(session)?;
        let keys = people.iter().map(|person| {
            let id = &person.id;
            rows::member_key(Member {
                scope: self.scope,
                id,
            })
        });
        let mut profiles = self.profiles(session, keys.collect())?;
        for person in &mut people {
            // A row of an earlier membership says nothing about this one.
            let found = profiles.remove(&person.id);
            person.profile =
                found.and_then(|(of, profile)| (of == person.generation).then_some(profile));
        }
        let roster = Arc::new(Roster {
            joins,
            departures,
            read,
            people,
        });
        cache.roster = Some(roster.clone());
        cache.buckets = [None, None, None, None];
        Ok(roster)
    }

    fn buckets(
        &self,
        roster: &Roster,
        config: &Config,
        generations: bool,
        profiles: bool,
    ) -> MongoResult<Buckets> {
        let positions: HashMap<&str, u16> = config
            .roles
            .iter()
            .map(|role| (role.id.as_str(), role.position))
            .collect();
        let assigned: HashMap<(&str, i64), &[String]> = config
            .assignments
            .iter()
            .map(|entry| {
                let member = (entry.member.as_str(), entry.generation);
                (member, entry.role_ids.as_slice())
            })
            .collect();
        let mut members = vec![Vec::new(); BUCKETS];
        for person in &roster.people {
            let mut held: Vec<&str> = assigned
                .get(&(person.id.as_str(), person.generation))
                .map(|ids| ids.iter().map(String::as_str).collect())
                .unwrap_or_default();
            // The stored order means nothing, so it must not change a digest.
            held.sort_by_key(|id| std::cmp::Reverse(positions.get(id)));
            let mut row = json!({"id": person.id, "roleIds": held});
            if let Some(discord_id) = &person.discord_id {
                row["discordId"] = json!(discord_id);
            }
            if generations {
                row["generation"] = json!(person.generation);
            }
            if let Some(profile) = person.profile.as_ref().filter(|_| profiles) {
                profile.show(&mut row);
            }
            members[bucket(&person.id)?].push(row);
        }
        let mut digests = Vec::with_capacity(BUCKETS);
        let mut bytes = Vec::with_capacity(BUCKETS);
        for (index, rows) in members.iter().enumerate() {
            if rows.is_empty() {
                digests.push(NOTHING.to_owned());
                bytes.push(0);
            } else {
                let (digest, size) = self.section(&format!("members.{index}"), rows)?;
                digests.push(digest);
                bytes.push(size);
            }
        }
        Ok(Buckets {
            revision: config.revision,
            digests,
            members,
            bytes,
        })
    }

    /// Newest message per channel. Only channels that this viewer may read are
    /// passed in, and the counter itself is never sent: it also moves for
    /// channels that the viewer cannot see.
    fn latest_messages(
        &self,
        session: &mut ClientSession,
        cache: &mut Cache,
        messages: i64,
        channels: &[&Channel],
    ) -> MongoResult<Value> {
        cache.refresh_messages(messages);
        let mut latest = json!({});
        for channel in channels {
            if !matches!(channel.kind.as_str(), "text" | "announcement") {
                continue;
            }
            if let Some((seq, _)) = cache.last_message(self, session, &channel.id)? {
                latest[&channel.id] = json!(format!("msg-{seq}"));
            }
        }
        Ok(latest)
    }
}

pub(super) fn visible_channels<'a>(
    config: &'a Config,
    grant: &Grant,
    owner: (&str, i64),
) -> Vec<&'a Channel> {
    let mut channels: Vec<_> = config
        .channels
        .iter()
        .filter(|channel| shown(config, grant, owner, channel))
        .collect();
    channels.sort_by_key(|channel| channel.position);
    channels
}

/// Whether the directory gives a channel or category to this viewer.
pub(super) fn shown(config: &Config, grant: &Grant, owner: (&str, i64), channel: &Channel) -> bool {
    if channel.kind != "category" {
        return listed(config, grant, owner.0, channel);
    }
    sees_empty(config, grant, owner, channel)
        || config.channels.iter().any(|child| {
            child.parent_id.as_deref() == Some(channel.id.as_str())
                && listed(config, grant, owner.0, child)
        })
}

/// Whether a viewer sees a category that shows them no channel. Discord does
/// this for people who manage channels, if they may see the category itself.
fn sees_empty(config: &Config, grant: &Grant, owner: (&str, i64), category: &Channel) -> bool {
    let viewer = Some((grant.member.as_str(), grant.revision));
    roles::holds(
        config,
        (&grant.member, grant.revision),
        owner,
        roles::MANAGE_CHANNELS,
    ) && roles::permissions(
        config,
        viewer,
        Some(owner.0),
        &category.id,
        roles::Action::History,
    )
    .is_ok_and(|bits| bits & roles::VIEW_CHANNEL != 0)
}

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<Directory>()],
    collections: &[],
};

/// Every active member may ask. The answer holds only what they may see.
impl MemberCommand for Directory {
    type Input = Self;
    type Policy = AnyMember;
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        Ok((self.session, self))
    }

    fn policy(_: &Self) -> AnyMember {
        AnyMember
    }

    fn run(input: &Self, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        let mut cache = ctx.directory_cache.lock().unwrap().clone();
        let nothing = NOTHING.repeat(SECTIONS);
        let known = input.known.as_deref().unwrap_or(&nothing);
        let reply = directory_response(ctx, known, input, &mut cache)?;
        ctx.after = After::KeepDirectory(cache);
        Ok(Ok(reply))
    }
}

fn directory_response(
    ctx: &mut Context<'_>,
    known: &str,
    &Directory {
        profiles,
        role_ids,
        thread_rights,
        stream_rights,
        role_icons,
        banner,
        generations,
        ..
    }: &Directory,
    cache: &mut Cache,
) -> MongoResult<Value> {
    let config = ctx.roles()?;
    let (store, grant) = (ctx.store, ctx.actor);
    let session = &mut *ctx.session;
    let (owner, owner_generation) = store.ownership_binding(session)?;
    let (messages, departures) = store.counters(session)?;
    let bound = (owner.as_str(), owner_generation);
    let viewer = Some((grant.member.as_str(), grant.revision));
    let moderate = roles::can_moderate(&config, viewer, Some(bound));
    let holds =
        |permission| roles::holds(&config, (&grant.member, grant.revision), bound, permission);
    let kick = holds(roles::KICK_MEMBERS);
    let ban = holds(roles::BAN_MEMBERS);
    // Nobody can time out an administrator. A moderator sees which roles make
    // one, so that their client does not offer what would be refused.
    let acts = moderate || kick || ban;
    // The legacy full replacement and its revision still belong to the owner.
    let owns = viewer == Some(bound);
    let edit_roles = ctx.timed_out_until.is_none() && holds(roles::MANAGE_ROLES);

    let channels = visible_channels(&config, grant, bound);
    let access = Access {
        config: &config,
        owner: &owner,
        owner_generation,
        member: &grant.member,
        generation: grant.revision,
    };
    let icons = if role_icons {
        store.role_icons(session, &config)?
    } else {
        HashMap::new()
    };
    let mut head = json!({
        "owner": owner,
        "can": {"manageCommunity": holds(roles::MANAGE_GUILD), "manageRoles": owns,
            "editRoles": edit_roles,
            "viewAuditLog": holds(roles::VIEW_AUDIT_LOG),
            // Clients from before `editChannels` refuse the whole directory if
            // this is true without a revision. So it stays the owner's.
            "manageChannels": owns,
            "editChannels": holds(roles::MANAGE_CHANNELS),
            "managePermissions": holds(roles::MANAGE_CHANNELS) && holds(roles::MANAGE_ROLES),
            "moderate": moderate, "kick": kick, "ban": ban},
        "roles": config.roles.iter().map(|role| {
            let mut value = json!({"id": role.id, "name": role.name, "position": role.position,
                "color": role.color, "hoist": role.hoist});
            if owns {
                value["permissions"] = json!(role.permissions.to_string());
            }
            if role_ids {
                value["discordId"] = json!(scoped_id(store.scope, "role", &role.id));
            }
            if role_icons {
                let [icon, emoji] = role_icon::shown(icons.get(&role.id).map(String::as_str));
                value["icon"] = json!(icon);
                value["emoji"] = json!(emoji);
            }
            if acts {
                value["administrator"] = json!(role.permissions & roles::ADMINISTRATOR != 0);
            }
            value
        }).collect::<Vec<_>>(),
        "channels": channels.iter()
            .map(|channel| {
                let mut value = directory_channel(&config, grant, &owner, moderate, channel)?;
                // Asked for together with the IDs that such a mention needs.
                if role_ids && matches!(channel.kind.as_str(), "text" | "announcement") {
                    let all = may_mention_all(&config, (&grant.member, grant.revision), &owner, &channel.id)?;
                    value["canMentionAll"] = json!(all);
                }
                if thread_rights && text_threads::parent(channel) {
                    for (name, given) in text_threads::rights(&access, channel)? {
                        value[name] = json!(given);
                    }
                }
                if stream_rights && channel.kind == "voice" {
                    let may = may_stream(&config, grant, &owner, &channel.id);
                    value["canStream"] = json!(may.ok_or_else(corrupt)?);
                }
                Ok(value)
            })
            .collect::<MongoResult<Vec<_>>>()?,
    });
    if owns {
        // Needed to save roles. For others it would reveal hidden changes.
        head["revision"] = json!(config.revision);
    }
    // Only for a gateway that knows them. Any other one refuses the directory.
    if role_icons {
        let free = ctx.timed_out_until.is_none();
        head["can"]["createExpressions"] = json!(free && holds(roles::CREATE_GUILD_EXPRESSIONS));
        head["can"]["manageExpressions"] = json!(free && holds(roles::MANAGE_GUILD_EXPRESSIONS));
    }
    if banner {
        head["banner"] = json!(store.picture_hash(session, BANNER)?);
    }
    // Only for the member themselves, and only while it runs. A gateway from
    // before this field refuses this one member's directory until it is updated.
    if let Some(until) = ctx.timed_out_until {
        head["timedOutUntil"] = json!(until);
    }
    let latest = store.latest_messages(session, cache, messages, &channels)?;

    let roster = store.roster_now(session, cache, departures)?;
    let generations = generations || owns || moderate || kick || edit_roles;
    let slot = &mut cache.buckets[usize::from(generations) + 2 * usize::from(profiles)];
    let buckets = match slot {
        Some(buckets) if buckets.revision == config.revision => buckets.clone(),
        _ => {
            let fresh = Arc::new(store.buckets(&roster, &config, generations, profiles)?);
            *slot = Some(fresh.clone());
            fresh
        }
    };

    let mut digests = store.section("head", &head)?.0 + &store.section("latest", &latest)?.0;
    digests.extend(buckets.digests.iter().map(String::as_str));
    if digests == known {
        return Ok(json!({"ok": true, "version": 1, "unchanged": true}));
    }
    let differs = |section: usize| {
        let at = section * DIGEST_CHARS..(section + 1) * DIGEST_CHARS;
        digests[at.clone()] != known[at]
    };
    let mut reply = json!({"ok": true, "version": 1, "digests": digests});
    if differs(0) {
        reply["head"] = head;
    }
    if differs(1) {
        reply["latest"] = latest;
    }
    let mut size = 0;
    let mut pages = Vec::new();
    for (index, members) in buckets.members.iter().enumerate() {
        // An empty section needs no page: its digest already says so.
        if members.is_empty() || !differs(2 + index) {
            continue;
        }
        if !pages.is_empty() && size + buckets.bytes[index] > PAGE_BYTES {
            break;
        }
        size += buckets.bytes[index];
        pages.push(json!({"index": index, "members": members}));
    }
    reply["buckets"] = json!(pages);
    Ok(reply)
}

fn directory_channel(
    config: &Config,
    grant: &Grant,
    owner: &str,
    moderate: bool,
    channel: &Channel,
) -> MongoResult<Value> {
    let mut value = json!({"id": channel.id, "name": channel.name, "type": channel.kind});
    if channel.kind == "category" {
        return Ok(value);
    }
    value["categoryId"] = json!(channel.parent_id);
    value["topic"] = json!(channel.topic);
    value["slowmode"] = json!(channel.slowmode_seconds);
    match channel.kind.as_str() {
        "voice" => {
            let (connect, speak) =
                voice_seats(config, grant, owner, &channel.id).ok_or_else(corrupt)?;
            value["canConnect"] = json!(connect);
            value["canSpeak"] = json!(speak);
        }
        "stage" => {
            let seats = [VoiceSeat::Listen, VoiceSeat::Ask, VoiceSeat::Moderate];
            let [connect, ask, moderate] = may_sit(config, grant, owner, &channel.id, seats)?;
            value["canConnect"] = json!(connect);
            value["canRequestToSpeak"] = json!(ask);
            value["canModerateStage"] = json!(moderate);
        }
        "forum" => {
            let forum = channel.forum.as_ref().ok_or_else(corrupt)?;
            value["canPost"] = json!(can_post_forum(config, grant, owner, &channel.id));
            value["canModerate"] = json!(moderate);
            value["forum"] = forum_value(forum);
        }
        _ => {
            value["canSend"] = json!(posts(config, grant, owner, channel));
            value["canAttach"] = json!(attaches(config, grant, owner, channel));
            let viewer = (grant.member.as_str(), grant.revision);
            value["canReact"] = json!(may_start(config, viewer, owner, &channel.id)?);
        }
    }
    Ok(value)
}

#[cfg(test)]
mod tests {
    use super::super::grants::Grants;
    use super::*;

    #[test]
    fn known_digests_have_one_exact_form() {
        let read = |known: Value| {
            serde_json::from_value::<Directory>(json!({"session": "b".repeat(64), "known": known}))
                .map(|command| command.known)
        };
        let good = NOTHING.repeat(SECTIONS);
        assert_eq!(good.len(), 1056);
        assert_eq!(read(json!(good)).unwrap(), Some(good.clone()));
        for bad in [
            Value::Null,
            json!(""),
            json!(good[1..]),
            json!(format!("{good}A")),
            json!(format!("{}=", &good[1..])),
            json!(format!("{}\u{e9}", &good[2..])),
            json!([good]),
        ] {
            assert!(read(bad).is_err());
        }
    }

    /// Another command can still be running when somebody signs in.
    #[test]
    fn a_read_from_before_a_sign_in_is_not_kept() {
        let mut grants = Grants::default();
        let grant = grants.insert([1; 32], "a".into(), Some("1".into()), 1);
        let grant = grant.unwrap();
        let read = |cache: &Cache, discord_id: Option<&str>| {
            let mut read = cache.clone();
            read.roster = Some(Arc::new(Roster {
                joins: 1,
                departures: 0,
                read: Instant::now(),
                people: vec![Person {
                    id: "a".into(),
                    discord_id: discord_id.map(Into::into),
                    generation: 1,
                    profile: None,
                }],
            }));
            read
        };
        let mut cache = Cache::default();
        let early = read(&cache, None);
        cache.bound(grant);
        cache.keep(early);
        assert!(cache.roster.is_none());

        cache.keep(read(&cache, Some("1")));
        assert!(cache.roster.is_some());
        cache.bound(grant);
        assert!(cache.roster.is_some(), "this sign-in changed nothing");

        cache.keep(read(&cache, None));
        cache.bound(grant);
        assert!(cache.roster.is_none());
        cache.keep(read(&cache, Some("1")));
        assert!(cache.roster.is_some());
    }

    #[test]
    fn members_are_grouped_by_the_first_character_of_their_key() {
        for (index, letter) in ALPHABET.iter().enumerate() {
            let id = format!("m_{}{}", *letter as char, "a".repeat(42));
            assert_eq!(bucket(&id).unwrap(), index);
        }
        assert!(bucket("m_").is_err());
        assert!(bucket("m_.").is_err());
    }
}
