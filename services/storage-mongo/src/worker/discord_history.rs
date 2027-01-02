//! Project a text channel's history inside the transaction that grants access.
use super::{
    access::{Access, Policy},
    chat::{exact_key, field, message_time, Message, PAGE},
    chat_commands::TextChannel,
    corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    rows,
    wire::{optional_non_null, request, Digest},
    wire_ids::{person, scoped_id, MessageIds},
    ClientSession, Document, Failure, Member, MongoResult, Reply, Scope, Store,
};
use crate::valid_discord_id;
use intercord_storage::{admission::Membership, roles::Config};
use mongodb::bson::doc;
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<DiscordMessages>()],
    collections: &[],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct DiscordMessages {
    session: Digest,
    channel: String,
    limit: i64,
    #[serde(default, deserialize_with = "optional_non_null")]
    before: Option<String>,
    /// A gateway that can pass on whom a message mentions asks for it. An older
    /// one gets the empty fields that it knows.
    #[serde(default)]
    mentions: bool,
    /// The same for stickers.
    #[serde(default)]
    stickers: bool,
}

request!(DiscordMessages, "discord_messages", optional: ["before", "mentions", "stickers"],
    example: {"session":"b".repeat(64), "channel":"123", "limit":4, "before":"456", "mentions":true, "stickers":true});

pub(super) struct DiscordChannel(String);

impl Policy for DiscordChannel {
    const ACCESS: Access = Access::Permission;
    type Granted = (String, Config);

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(String, Config), Failure>> {
        let config = ctx.roles()?;
        let mut matched = config
            .channels
            .iter()
            .filter(|entry| scoped_id(ctx.store.scope, "channel", &entry.id) == self.0);
        // An unknown or ambiguous ID goes through the same reads as a hidden
        // channel. No channel has an empty ID, so it is denied after them.
        let channel = match (matched.next(), matched.next()) {
            (Some(entry), None) => entry.id.clone(),
            _ => String::new(),
        };
        Ok(TextChannel::read(&channel)
            .check_channel(ctx, config)?
            .map(|granted| (channel, granted.config)))
    }
}

impl MemberCommand for DiscordMessages {
    type Input = Self;
    type Policy = DiscordChannel;
    // The response is a snapshot of this transaction and cannot revoke access.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;
    const FOR_BOTS: bool = true;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !valid_discord_id(&self.channel)
            || !(1..=PAGE).contains(&self.limit)
            || self
                .before
                .as_deref()
                .is_some_and(|id| !valid_discord_id(id))
        {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> DiscordChannel {
        DiscordChannel(input.channel.clone())
    }

    fn run(
        input: &Self,
        ctx: &mut Context<'_>,
        (channel, config): (String, Config),
    ) -> MongoResult<Reply> {
        let ids = MessageIds::new(ctx.store.scope, &channel);
        let before = match &input.before {
            Some(raw) => {
                let id = raw.parse().map_err(|_| corrupt())?;
                let Some(seq) = ctx.store.before_seq(ctx.session, &channel, &ids, id)? else {
                    return Ok(Err(Failure::NotFound));
                };
                Some(seq)
            }
            None => None,
        };
        let mut page = ctx
            .store
            .newest_messages(ctx.session, &channel, before, input.limit)?;
        if input.mentions {
            let numbered = page.iter_mut().map(|(seq, message)| (*seq, message));
            ctx.store
                .add_mentions(ctx.session, &channel, &config, numbered.collect())?;
        }
        if input.stickers {
            let messages = page.iter_mut().map(|(_, message)| message);
            ctx.store.add_stickers(ctx.session, &channel, messages)?;
        }
        let mentioned = page
            .iter()
            .filter_map(|(_, message)| message.mentions.as_ref())
            .flat_map(|mentions| &mentions.members)
            .map(String::as_str);
        let people = page.iter().map(|(_, message)| message.author_id.as_str());
        let people = people.chain(mentioned).collect();
        let people = ctx.store.discord_people(ctx.session, people)?;
        let parents = ctx
            .store
            .discord_parents(ctx.session, &channel, &ids, &page)?;
        let sequences = page.iter().map(|(seq, _)| *seq).collect();
        let pinned = ctx.store.pinned_among(ctx.session, &channel, &sequences)?;
        let messages = page
            .into_iter()
            .map(|(seq, mut message)| {
                message.pinned = pinned.contains(&seq);
                let parent = message
                    .reply_to
                    .map(|parent| parents.get(&parent.0).copied().ok_or_else(corrupt))
                    .transpose()?;
                let id = ids.id(message.created, seq)?;
                discord_message(
                    ctx.store.scope,
                    &input.channel,
                    id,
                    message,
                    &people,
                    parent,
                )
            })
            .collect::<MongoResult<Vec<_>>>()?;
        Ok(Ok(json!({"ok":true, "messages":messages})))
    }
}

impl Store<'_> {
    fn before_seq(
        &self,
        session: &mut ClientSession,
        channel: &str,
        ids: &MessageIds,
        id: u64,
    ) -> MongoResult<Option<i64>> {
        let Some((latest, _)) = self.channel_latest(session, channel)? else {
            return Ok(None);
        };
        let mut tombstone = None;
        let mut ambiguous = false;
        for seq in ids.candidates(id, latest) {
            let key = self.message_key(channel, seq);
            let Some(row) = self.read(session, "messages", key.clone())? else {
                continue;
            };
            exact_key(&row, key)?;
            if ids.id(message_time(&row)?, seq)? == id {
                return Ok(Some(seq));
            }
            // The cursor may predate a deletion by a worker that dropped createdAt.
            if row.contains_key("deletedAt") {
                ambiguous |= tombstone.replace(seq).is_some();
            }
        }
        Ok(tombstone.filter(|_| !ambiguous))
    }

    /// Members in Discord's form, also those who have left.
    pub(super) fn discord_people(
        &self,
        session: &mut ClientSession,
        members: BTreeSet<&str>,
    ) -> MongoResult<BTreeMap<String, Value>> {
        let keys: Vec<_> = members
            .iter()
            .map(|id| {
                rows::member_key(Member {
                    scope: self.scope,
                    id,
                })
            })
            .collect();
        let mut people = BTreeMap::new();
        if keys.is_empty() {
            return Ok(people);
        }
        let profiles = self.profiles(session, keys.clone())?;
        let mut cursor = self
            .db
            .collection::<Document>("members")
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let row = row?;
            let id = field(row.get_document("_id").map_err(|_| corrupt())?, "member")?;
            let member = Member {
                scope: self.scope,
                id,
            };
            exact_key(&row, rows::member_key(member))?;
            let membership = rows::membership(member, Some(&row)).map_err(|_| corrupt())?;
            let canonical = rows::discord_id(&row).map_err(|_| corrupt())?;
            // A profile belongs to one membership. Who has left shows none.
            let profile = match membership {
                Membership::Active { generation, .. } => profiles
                    .get(id)
                    .filter(|(of, _)| *of == generation)
                    .map(|(_, profile)| profile),
                Membership::Inactive { .. } => None,
            };
            people.insert(id.to_owned(), person(self.scope, id, canonical, profile));
        }
        Ok(people)
    }

    fn discord_parents(
        &self,
        session: &mut ClientSession,
        channel: &str,
        ids: &MessageIds,
        page: &[(i64, Message)],
    ) -> MongoResult<BTreeMap<i64, (u64, bool)>> {
        let parents: BTreeSet<_> = page
            .iter()
            .filter_map(|(_, message)| message.reply_to)
            .collect();
        let keys: Vec<_> = parents
            .into_iter()
            .map(|id| self.message_key(channel, id.0))
            .collect();
        let mut references = BTreeMap::new();
        if keys.is_empty() {
            return Ok(references);
        }
        let mut cursor = self
            .db
            .collection::<Document>("messages")
            .find(doc! {"_id":{"$in":keys}})
            .projection(doc! {"_id":1, "createdAt":1, "deletedAt":1})
            .session(&mut *session)
            .run()?;
        for row in cursor.iter(session) {
            let row = row?;
            let seq = row
                .get_document("_id")
                .and_then(|key| key.get_i64("seq"))
                .map_err(|_| corrupt())?;
            exact_key(&row, self.message_key(channel, seq))?;
            references.insert(
                seq,
                (
                    ids.id(message_time(&row)?, seq)?,
                    row.contains_key("deletedAt"),
                ),
            );
        }
        Ok(references)
    }
}

fn discord_message(
    scope: Scope<'_>,
    channel: &str,
    id: u64,
    message: Message,
    people: &BTreeMap<String, Value>,
    parent: Option<(u64, bool)>,
) -> MongoResult<Value> {
    let person = |id: &String| people.get(id).ok_or_else(corrupt);
    let author = person(&message.author_id)?;
    let named = message.mentions.unwrap_or_default();
    let mentions = named.members.iter().map(person);
    let mentions = mentions.collect::<MongoResult<Vec<_>>>()?;
    let roles = named
        .roles
        .iter()
        .map(|role| scoped_id(scope, "role", role));
    let roles: Vec<_> = roles.collect();
    let attachments: Vec<_> = message.attachments.iter().map(|file| json!({
        "id":scoped_id(scope, "attachment", &file.id), "filename":file.filename,
        "size":file.size, "content_type":file.content_type, "intercord_id":file.id,
        "url":format!("{}/v1/communities/{}/attachments/{}", scope.origin, scope.community_id, file.id)
    })).collect();
    let mut row = json!({"id":id.to_string(), "channel_id":channel, "author":author,
        "content":message.content, "timestamp":message.created_at, "edited_timestamp":message.edited_at,
        "tts":false, "type":0, "flags":0, "pinned":message.pinned, "mentions":mentions, "mention_roles":roles,
        "mention_everyone":named.everyone, "embeds":[], "attachments":attachments, "intercord_id":message.id});
    if !message.stickers.is_empty() {
        // Every one is still. The format of a JPEG has no number of its own.
        let items = message.stickers.iter();
        row["sticker_items"] = items
            .map(|one| json!({"id":one.id, "name":one.name, "format_type":1}))
            .collect();
    }
    if let Some((parent_id, deleted)) = parent {
        row["type"] = json!(19);
        row["message_reference"] = json!({"type":0, "guild_id":scoped_id(scope, "community", scope.community_id),
            "channel_id":channel, "message_id":parent_id.to_string(), "intercord_id":message.reply_to});
        if deleted {
            row["referenced_message"] = Value::Null;
        }
    }
    Ok(row)
}

#[cfg(test)]
#[test]
fn widest_discord_page_fits_its_reply_limits() {
    use super::{
        attachment,
        chat::{MessageId, MAX_CONTENT_CHARS},
        mentions::Mentions,
        message_stickers::Sent,
        DateTime,
    };

    let origin = format!(
        "https://{}.{}.{}.{}",
        "a".repeat(63),
        "a".repeat(63),
        "a".repeat(63),
        "a".repeat(61)
    );
    let scope = Scope {
        origin: &origin,
        community_id: &"a".repeat(128),
    };
    let widest = serde_json::from_value(json!({"username":"a".repeat(32),
        "global_name":"🟩".repeat(32), "avatar":format!("a_{}", "0".repeat(32))}))
    .unwrap();
    let member = format!("m_{}", "a".repeat(43));
    let person = person(scope, &member, Some(u64::MAX.to_string()), Some(&widest));
    let people = BTreeMap::from([(member.clone(), person)]);
    // Discord's IDs have 17 digits or more, so `<@id>` takes 20 characters. A
    // reply mentions one more member.
    let members = MAX_CONTENT_CHARS / 20 + 1;
    let page = |named: usize| {
        (0..PAGE).map(|n| {
        let seq = i64::MAX - n;
        let at = "2154-05-15T07:35:11.999Z";
        let message = Message {
            id:format!("msg-{seq}"), author_id:member.clone(), content:"🟩".repeat(MAX_CONTENT_CHARS),
            created_at:at.into(), created:DateTime::from_millis(0), edited_at:Some(at.into()),
            reply_to:Some(MessageId(seq - 1)), parent_deleted:true, reactions:vec![], pinned:false, poll:None, embeds:vec![], thread:None, stickers:Sent::widest(),
            mentions:Some(Mentions { everyone:true, members:vec![member.clone(); named], roles:vec![] }),
            attachments:(0..attachment::MAX_REFERENCES).map(|file| attachment::Reference::from_document(&doc! {
                "id":format!("att-{file:0>64}"), "filename":"🟩".repeat(attachment::MAX_FILENAME),
                "contentType":"🟩".repeat(attachment::MAX_CONTENT_TYPE), "size":attachment::MAX_BYTES as i64,
                "sha256":"f".repeat(64)
            }).unwrap()).collect(),
        };
        discord_message(scope, "1152921504606846976", u64::MAX, message, &people, Some((u64::MAX, true))).unwrap()
    }).collect::<Vec<_>>()
    };
    // A gateway that does not ask for mentions takes 1 MiB, others take 5 MiB.
    for (named, limit) in [(0, 900 * 1024), (members, 3 * 1024 * 1024)] {
        let reply = json!({"ok":true, "messages":page(named)});
        let bytes = serde_json::to_vec(&reply).unwrap().len();
        assert!(bytes < limit, "{bytes} bytes with {named} mentions");
    }
}

#[cfg(test)]
#[test]
fn discord_page_write_limits_match_the_size_proof() {
    use super::{
        attachment,
        chat::{valid_content, MAX_CONTENT_CHARS},
    };

    assert_eq!((PAGE, MAX_CONTENT_CHARS), (50, 2_000));
    assert_eq!(
        (
            attachment::MAX_REFERENCES,
            attachment::MAX_FILENAME,
            attachment::MAX_CONTENT_TYPE,
            attachment::MAX_BYTES
        ),
        (4, 255, 128, 8_388_608)
    );
    // JSON escapes these characters as two bytes. Four-byte Unicode scalars
    // are wider. Every other ASCII control is rejected in these strings.
    assert_eq!(serde_json::to_vec("\"\\\t\n\r").unwrap().len(), 12);
    for byte in 0_u8..=31 {
        let content = format!("{}x", char::from(byte));
        assert_eq!(valid_content(&content), matches!(byte, 9 | 10 | 13));
        assert!(!attachment::valid_text(&content, attachment::MAX_FILENAME));
    }
}
