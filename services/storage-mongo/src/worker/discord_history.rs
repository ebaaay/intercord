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
use intercord_storage::admission::Membership;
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
}

request!(DiscordMessages, "discord_messages", optional: ["before"],
    example: {"session":"b".repeat(64), "channel":"123", "limit":4, "before":"456"});

pub(super) struct DiscordChannel(String);

impl Policy for DiscordChannel {
    const ACCESS: Access = Access::Permission;
    type Granted = String;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<String, Failure>> {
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
            .map(|_| channel))
    }
}

impl MemberCommand for DiscordMessages {
    type Input = Self;
    type Policy = DiscordChannel;
    // The response is a snapshot of this transaction and cannot revoke access.
    const NEEDS_SETTLED: bool = false;
    const MAY_TAKE_RIGHTS: bool = false;
    const DURING_TIMEOUT: bool = true;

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

    fn run(input: &Self, ctx: &mut Context<'_>, channel: String) -> MongoResult<Reply> {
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
        let page = ctx
            .store
            .newest_messages(ctx.session, &channel, before, input.limit)?;
        let authors = ctx.store.discord_authors(ctx.session, &page)?;
        let parents = ctx
            .store
            .discord_parents(ctx.session, &channel, &ids, &page)?;
        let messages = page
            .into_iter()
            .map(|(seq, message)| {
                let author = authors.get(&message.author_id).ok_or_else(corrupt)?;
                let parent = message
                    .reply_to
                    .map(|parent| parents.get(&parent.0).copied().ok_or_else(corrupt))
                    .transpose()?;
                let id = ids.id(message.created, seq)?;
                Ok(discord_message(
                    ctx.store.scope,
                    &input.channel,
                    id,
                    message,
                    author,
                    parent,
                ))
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

    fn discord_authors(
        &self,
        session: &mut ClientSession,
        page: &[(i64, Message)],
    ) -> MongoResult<BTreeMap<String, Value>> {
        let authors: BTreeSet<_> = page
            .iter()
            .map(|(_, message)| message.author_id.as_str())
            .collect();
        let keys: Vec<_> = authors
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
    author: &Value,
    parent: Option<(u64, bool)>,
) -> Value {
    let attachments: Vec<_> = message.attachments.iter().map(|file| json!({
        "id":scoped_id(scope, "attachment", &file.id), "filename":file.filename,
        "size":file.size, "content_type":file.content_type, "intercord_id":file.id,
        "url":format!("{}/v1/communities/{}/attachments/{}", scope.origin, scope.community_id, file.id)
    })).collect();
    let mut row = json!({"id":id.to_string(), "channel_id":channel, "author":author,
        "content":message.content, "timestamp":message.created_at, "edited_timestamp":message.edited_at,
        "tts":false, "type":0, "flags":0, "pinned":false, "mentions":[], "mention_roles":[],
        "mention_everyone":false, "embeds":[], "attachments":attachments, "intercord_id":message.id});
    if let Some((parent_id, deleted)) = parent {
        row["type"] = json!(19);
        row["message_reference"] = json!({"type":0, "guild_id":scoped_id(scope, "community", scope.community_id),
            "channel_id":channel, "message_id":parent_id.to_string(), "intercord_id":message.reply_to});
        if deleted {
            row["referenced_message"] = Value::Null;
        }
    }
    row
}

#[cfg(test)]
#[test]
fn widest_discord_page_fits_under_900_kib() {
    use super::{
        attachment,
        chat::{MessageId, MAX_CONTENT_CHARS},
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
    let author = person(
        scope,
        &format!("m_{}", "a".repeat(43)),
        Some(u64::MAX.to_string()),
        Some(&widest),
    );
    let messages: Vec<_> = (0..PAGE).map(|n| {
        let seq = i64::MAX - n;
        let at = "2154-05-15T07:35:11.999Z";
        let message = Message {
            id:format!("msg-{seq}"), author_id:String::new(), content:"🟩".repeat(MAX_CONTENT_CHARS),
            created_at:at.into(), created:DateTime::from_millis(0), edited_at:Some(at.into()),
            reply_to:Some(MessageId(seq - 1)), parent_deleted:true, reactions:vec![], pinned:false, mentions:None, poll:None,
            attachments:(0..attachment::MAX_REFERENCES).map(|file| attachment::Reference::from_document(&doc! {
                "id":format!("att-{file:0>64}"), "filename":"🟩".repeat(attachment::MAX_FILENAME),
                "contentType":"🟩".repeat(attachment::MAX_CONTENT_TYPE), "size":attachment::MAX_BYTES as i64,
                "sha256":"f".repeat(64)
            }).unwrap()).collect(),
        };
        discord_message(scope, "1152921504606846976", u64::MAX, message, &author, Some((u64::MAX, true)))
    }).collect();
    let bytes = serde_json::to_vec(&json!({"ok":true, "messages":messages}))
        .unwrap()
        .len();
    assert!(bytes < 900 * 1024, "{bytes} bytes");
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
