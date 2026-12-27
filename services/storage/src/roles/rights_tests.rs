//! One member's part of a configuration must give the same answers as all of
//! it. These tests compare the two over many random configurations.
use super::*;
use std::collections::BTreeMap;

const MEMBERS: [&str; 6] = ["a", "b", "c", "d", "e", "f"];
const BITS: [u64; 13] = [
    CREATE_INSTANT_INVITE,
    MANAGE_GUILD,
    VIEW_CHANNEL,
    READ_MESSAGE_HISTORY,
    SEND_MESSAGES,
    MANAGE_MESSAGES,
    BYPASS_SLOWMODE,
    CONNECT,
    SPEAK,
    MODERATE_MEMBERS,
    KICK_MEMBERS,
    MANAGE_CHANNELS,
    // Without a name here. Every bit counts.
    1 << 63,
];

/// The same numbers in every run (xorshift), so a failure can be repeated.
struct Dice(u64);

impl Dice {
    fn below(&mut self, limit: usize) -> usize {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as usize % limit
    }

    fn one_in(&mut self, times: usize) -> bool {
        self.below(times) == 0
    }

    fn bits(&mut self, times: usize) -> u64 {
        BITS.iter()
            .filter(|_| self.one_in(times))
            .fold(0, |bits, bit| bits | bit)
    }
}

fn id(letter: &str) -> String {
    format!("m_{}", letter.repeat(43))
}

struct World {
    config: Config,
    /// The current generation of every member.
    active: BTreeMap<String, i64>,
    owner: (String, i64),
}

fn overwrites(dice: &mut Dice, roles: &[Role], active: &BTreeMap<String, i64>) -> Vec<Overwrite> {
    let mut found = Vec::new();
    let mut add = |dice: &mut Dice, kind: &str, id: &str, generation| {
        let allow = dice.bits(3);
        found.push(Overwrite {
            kind: kind.into(),
            id: id.into(),
            generation,
            allow,
            deny: dice.bits(3) & !allow,
        });
    };
    for role in roles {
        if dice.one_in(3) {
            add(dice, "role", &role.id, None);
        }
    }
    for (member, generation) in active {
        if dice.one_in(3) {
            add(dice, "member", member, Some(*generation));
        }
    }
    // The stored order must not matter.
    if dice.one_in(2) {
        found.reverse();
    }
    found
}

fn world(dice: &mut Dice) -> World {
    let active = MEMBERS
        .iter()
        .map(|letter| (id(letter), 1 + dice.below(4) as i64))
        .collect::<BTreeMap<_, _>>();
    let roles = (0..1 + dice.below(5))
        .map(|position| Role {
            id: match position {
                0 => "everyone".into(),
                n => format!("role-{n}"),
            },
            name: format!("Role {position}"),
            position: position as u16,
            color: None,
            hoist: false,
            permissions: dice.bits(3) | if dice.one_in(20) { ADMINISTRATOR } else { 0 },
        })
        .collect::<Vec<_>>();
    let mut assignments = Vec::new();
    for (member, generation) in &active {
        if dice.one_in(4) {
            continue;
        }
        assignments.push(Assignment {
            member: member.clone(),
            generation: *generation,
            role_ids: roles[1..]
                .iter()
                .filter(|_| dice.one_in(2))
                .map(|role| role.id.clone())
                .collect(),
        });
    }
    let categories = dice.below(3);
    let count = categories + 1 + dice.below(7);
    let mut channels = Vec::new();
    for n in 0..count {
        let kind = match n {
            n if n < categories => "category",
            n if n == categories => "text",
            _ => ["text", "announcement", "voice", "forum"][dice.below(4)],
        };
        let parent_id = (kind != "category" && categories > 0 && !dice.one_in(4))
            .then(|| format!("channel-{}", dice.below(categories)));
        let synchronized = parent_id.is_some() && dice.one_in(2);
        channels.push(Channel {
            id: match n {
                n if n == categories => "general".into(),
                n => format!("channel-{n}"),
            },
            name: format!("Channel {n}"),
            kind: kind.into(),
            parent_id,
            position: n as u16,
            topic: None,
            slowmode_seconds: if matches!(kind, "voice" | "category") {
                0
            } else {
                dice.below(30) as u32
            },
            permissions_mode: if synchronized { "category" } else { "custom" }.into(),
            overwrites: if synchronized {
                vec![]
            } else {
                overwrites(dice, &roles, &active)
            },
            forum: (kind == "forum").then(|| ForumConfig {
                guidelines: "Be kind.".into(),
                tags: vec![ForumTag {
                    id: "bug".into(),
                    name: "Bug".into(),
                    required: false,
                    restricted: false,
                }],
            }),
        });
    }
    let turn = dice.below(count);
    channels.rotate_left(turn);
    let owner = id(MEMBERS[dice.below(MEMBERS.len())]);
    // Now and then the ownership names an earlier membership.
    let generation = active[&owner] + i64::from(dice.one_in(4));
    World {
        config: Config {
            revision: dice.below(1_000) as i64,
            roles,
            assignments,
            channels,
        },
        active,
        owner: (owner, generation),
    }
}

impl World {
    fn valid(&self) -> bool {
        validate(&self.config, |id| self.active.get(id).copied()).is_ok()
    }

    fn owner(&self) -> (&str, i64) {
        (&self.owner.0, self.owner.1)
    }

    fn channels(&self) -> Vec<Option<String>> {
        let ids = self
            .config
            .channels
            .iter()
            .map(|entry| Some(entry.id.clone()));
        ids.chain([None, Some("missing".into())]).collect()
    }

    fn rights(&self, member: &str, channel: Option<&str>) -> Result<MemberRights, &'static str> {
        MemberRights::new(
            part_of(&self.config, member, channel),
            (member, self.active[member]),
            self.owner(),
            channel,
        )
    }
}

/// Everything that a caller can ask.
#[derive(Debug, PartialEq)]
struct Answers {
    channel: Option<(String, String, u32, Option<ForumConfig>)>,
    bits: Result<u64, &'static str>,
    actions: Vec<Result<u64, &'static str>>,
    seats: Vec<Result<u64, &'static str>>,
    can_post: Result<bool, &'static str>,
    skips_slowmode: Result<bool, &'static str>,
    can_moderate: bool,
    exempt: bool,
    holds: Vec<bool>,
    owns: bool,
    names_owner: bool,
}

const HELD: [u64; 3] = [CREATE_INSTANT_INVITE, MANAGE_GUILD, 1 << 63];
const ACTIONS: [Action; 4] = [
    Action::History,
    Action::Send,
    Action::Connect,
    Action::Speak,
];
const SEATS: [VoiceSeat; 2] = [VoiceSeat::Listen, VoiceSeat::Publish];

fn shown(channel: &Channel) -> (String, String, u32, Option<ForumConfig>) {
    let (id, kind) = (channel.id.clone(), channel.kind.clone());
    (id, kind, channel.slowmode_seconds, channel.forum.clone())
}

/// From the whole configuration, as before.
fn from_all(config: &Config, world: &World, member: &str, channel: Option<&str>) -> Answers {
    let actor = (member, world.active[member]);
    let (some, owner) = (Some(actor), Some(world.owner.0.as_str()));
    let name = channel.unwrap_or_default();
    Answers {
        channel: config
            .channels
            .iter()
            .find(|entry| entry.id == name)
            .map(shown),
        bits: channel_bits(config, some, owner, name),
        actions: ACTIONS
            .map(|action| permissions(config, some, owner, name, action))
            .into(),
        seats: SEATS
            .map(|seat| voice_permissions(config, some, owner, name, seat))
            .into(),
        can_post: can_post(config, some, owner, name),
        skips_slowmode: skips_slowmode(config, actor, &world.owner.0, name),
        can_moderate: can_moderate(config, some, Some(world.owner())),
        exempt: exempt_from_timeouts(config, actor, world.owner()),
        holds: HELD
            .map(|bit| holds(config, actor, world.owner(), bit))
            .into(),
        owns: actor == world.owner(),
        names_owner: member == world.owner.0,
    }
}

fn from_part(rights: &MemberRights) -> Answers {
    Answers {
        channel: rights.channel().map(shown),
        bits: channel_bits(
            &rights.part,
            Some(rights.member()),
            Some(&rights.owner),
            rights.channel_id(),
        ),
        actions: ACTIONS.map(|action| rights.permissions(action)).into(),
        seats: SEATS.map(|seat| rights.voice_permissions(seat)).into(),
        can_post: rights.can_post(),
        skips_slowmode: rights.skips_slowmode(),
        can_moderate: rights.can_moderate(),
        exempt: rights.exempt_from_timeouts(),
        holds: HELD.map(|bit| rights.holds(bit)).into(),
        owns: rights.owns(),
        names_owner: rights.names_owner(),
    }
}

#[test]
fn the_part_gives_the_same_answers_as_the_whole() {
    let mut dice = Dice(0x5eed_0001);
    // How often each rule decides, so that the comparison means something.
    let mut seen = BTreeMap::<&str, usize>::new();
    for round in 0..2_000 {
        let world = world(&mut dice);
        assert!(world.valid(), "round {round}");
        for member in world.active.keys() {
            for channel in world.channels() {
                let channel = channel.as_deref();
                let expected = from_all(&world.config, &world, member, channel);
                let rights = world.rights(member, channel).unwrap();
                assert_eq!(
                    from_part(&rights),
                    expected,
                    "round {round}, {member}, {channel:?}, {:?}",
                    world.config
                );

                // Would a part without this piece have been noticed? A sample is
                // enough, and copying configurations takes most of the time.
                if round % 20 != 0 {
                    continue;
                }
                let mut count = |what, changed: bool| {
                    *seen.entry(what).or_default() += usize::from(changed);
                };
                let differs = |change: fn(&mut Config, &str, Option<&str>)| {
                    let mut other = world.config.clone();
                    change(&mut other, member, channel);
                    from_all(&other, &world, member, channel) != expected
                };
                count(
                    "category",
                    differs(|config, _, _| {
                        for entry in &mut config.channels {
                            if entry.kind == "category" {
                                entry.overwrites.clear();
                            }
                        }
                    }),
                );
                count(
                    "member overwrite",
                    differs(|config, member, _| {
                        for entry in &mut config.channels {
                            entry.overwrites.retain(|overwrite| overwrite.id != member);
                        }
                    }),
                );
                count(
                    "assigned roles",
                    differs(|config, member, _| {
                        config.assignments.retain(|entry| entry.member != member);
                    }),
                );
                count(
                    "administrator",
                    differs(|config, _, _| {
                        for role in &mut config.roles {
                            role.permissions &= !ADMINISTRATOR;
                        }
                    }),
                );
                count("owner", expected.owns);
                count(
                    "former membership of the owner",
                    expected.names_owner && !expected.owns,
                );
            }
        }
    }
    for what in [
        "category",
        "member overwrite",
        "assigned roles",
        "administrator",
        "owner",
        "former membership of the owner",
    ] {
        assert!(seen[what] > 100, "{what}: {}", seen[what]);
    }
}

/// Another member's entry can be broken without an effect on this one. It is
/// refused wherever the whole configuration is checked.
#[test]
fn a_broken_entry_of_somebody_else_changes_no_answer() {
    type Damage = fn(&mut World, &str);
    let damages: [(&str, Damage); 6] = [
        ("wrong generation", |world, other| {
            let mut entries = world.config.assignments.iter_mut();
            if let Some(entry) = entries.find(|entry| entry.member == other) {
                entry.generation += 1;
            }
        }),
        ("no longer a member", |world, other| {
            world.active.remove(other);
        }),
        ("two assignments", |world, other| {
            let entries = &world.config.assignments;
            let twice = entries.iter().find(|entry| entry.member == other).cloned();
            world.config.assignments.extend(twice);
        }),
        ("unknown role", |world, other| {
            let mut entries = world.config.assignments.iter_mut();
            if let Some(entry) = entries.find(|entry| entry.member == other) {
                entry.role_ids = vec!["gone".into()];
            }
        }),
        ("old overwrite", |world, other| {
            for entry in &mut world.config.channels {
                for overwrite in &mut entry.overwrites {
                    if overwrite.id == other {
                        overwrite.generation = Some(99);
                    }
                }
            }
        }),
        ("administrator by overwrite", |world, other| {
            for entry in &mut world.config.channels {
                for overwrite in &mut entry.overwrites {
                    if overwrite.id == other {
                        overwrite.allow = ADMINISTRATOR;
                        overwrite.deny = 0;
                    }
                }
            }
        }),
    ];
    let mut dice = Dice(0x5eed_0002);
    let mut broken = [0; 6];
    for _ in 0..150 {
        let sound = world(&mut dice);
        let other = id(MEMBERS[dice.below(MEMBERS.len())]);
        for (n, (name, damage)) in damages.iter().enumerate() {
            let mut world = World {
                config: sound.config.clone(),
                active: sound.active.clone(),
                owner: sound.owner.clone(),
            };
            damage(&mut world, &other);
            if world.valid() {
                continue;
            }
            broken[n] += 1;
            for member in sound.active.keys().filter(|member| **member != other) {
                for channel in sound.channels() {
                    let channel = channel.as_deref();
                    let rights = world.rights(member, channel);
                    assert_eq!(
                        from_part(&rights.unwrap()),
                        from_all(&sound.config, &sound, member, channel),
                        "{name}"
                    );
                }
            }
        }
    }
    assert!(broken.iter().all(|count| *count > 20), "{broken:?}");
}

/// Whatever is broken in the member's own part refuses them everything.
#[test]
fn a_broken_own_part_is_refused() {
    let everything = World {
        config: Config {
            revision: 3,
            roles: vec![role("everyone", 0), role("role-1", 1)],
            assignments: vec![assignment("a", 2), assignment("b", 1)],
            channels: vec![
                channel("cat", "category", None, "custom", 0),
                channel("general", "text", Some("cat"), "custom", 1),
                channel("synced", "text", Some("cat"), "category", 2),
            ],
        },
        active: [(id("a"), 2), (id("b"), 1)].into(),
        owner: (id("b"), 1),
    };
    assert!(everything.valid());
    let member = id("a");
    let refused = |channel: Option<&str>, damage: fn(&mut Config)| {
        let mut part = part_of(&everything.config, &member, channel);
        let rights =
            |part: Config| MemberRights::new(part, (&member, 2), everything.owner(), channel).err();
        assert_eq!(rights(part.clone()), None);
        damage(&mut part);
        rights(part).is_some()
    };
    let every: [fn(&mut Config); 9] = [
        |part| part.revision = -1,
        |part| part.roles.clear(),
        |part| part.roles[1].position = 0,
        |part| part.assignments[0].generation = 1,
        |part| part.assignments[0].role_ids = vec!["gone".into()],
        |part| part.assignments[0].role_ids = vec!["everyone".into()],
        |part| part.assignments.push(part.assignments[0].clone()),
        // More than this member's part: the caller selected the wrong rows.
        |part| part.assignments[0].member = id("b"),
        |part| part.assignments.push(assignment("b", 1)),
    ];
    for (n, damage) in every.into_iter().enumerate() {
        for channel in [None, Some("general"), Some("synced")] {
            assert!(refused(channel, damage), "{n} {channel:?}");
        }
    }
    let in_channels: [fn(&mut Config); 8] = [
        |part| part.channels.retain(|entry| entry.kind != "category"),
        |part| part.channels.retain(|entry| entry.kind == "category"),
        |part| part.channels.push(part.channels[0].clone()),
        |part| {
            part.channels
                .push(channel("other", "text", None, "custom", 3))
        },
        |part| part.channels[0].kind = "text".into(),
        |part| part.channels[0].overwrites[0].generation = Some(1),
        |part| part.channels[0].overwrites[0].id = id("b"),
        |part| part.channels[0].overwrites[0].kind = "unknown".into(),
    ];
    for (n, damage) in in_channels.into_iter().enumerate() {
        for channel in ["general", "synced"] {
            assert!(refused(Some(channel), damage), "{n} {channel}");
        }
    }
    // The current membership counts, not the one that the entry names.
    let part = part_of(&everything.config, &member, None);
    assert!(MemberRights::new(part, (&member, 3), everything.owner(), None).is_err());
}

fn role(id: &str, position: u16) -> Role {
    Role {
        id: id.into(),
        name: id.into(),
        position,
        color: None,
        hoist: false,
        permissions: VIEW_CHANNEL,
    }
}

fn assignment(letter: &str, generation: i64) -> Assignment {
    Assignment {
        member: id(letter),
        generation,
        role_ids: vec!["role-1".into()],
    }
}

fn channel(name: &str, kind: &str, parent: Option<&str>, mode: &str, position: u16) -> Channel {
    let overwrite = Overwrite {
        kind: "member".into(),
        id: id("a"),
        generation: Some(2),
        allow: SEND_MESSAGES,
        deny: 0,
    };
    Channel {
        id: name.into(),
        name: name.into(),
        kind: kind.into(),
        parent_id: parent.map(Into::into),
        position,
        topic: None,
        slowmode_seconds: 0,
        permissions_mode: mode.into(),
        overwrites: if mode == "category" {
            vec![]
        } else {
            vec![overwrite]
        },
        forum: None,
    }
}
