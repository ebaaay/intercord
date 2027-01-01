//! Durable public and private forum threads. A post, its starter message,
//! nonce receipt, audit event and outbox event commit together. Exact retries
//! never advance the scope counter. All forum IDs are host-local strings.
use super::chat::{self, valid_content, MessageId};
use super::{
    audit_log, changed, corrupt, forum_numbers, pairwise, rows, Channel, ClientSession, Config,
    DateTime, Document, Failure, Layout, MongoResult, Reply, Store,
};
use super::{
    message_changes::Change,
    text_threads,
    thread_archive::{self, AutoArchive},
    thread_members::AT_ONCE,
};
use intercord_storage::roles::{self, Action};
use mongodb::{
    bson::{doc, Bson},
    sync::SessionCursor,
};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};

mod page;

pub(super) const DEFAULT_LIMIT: usize = 20;
pub(super) const MAX_LIMIT: usize = 50;
const DETAIL_MESSAGES: i64 = 200;
const MAX_CURSOR_CHARS: usize = 1024;
const MAX_TITLE_CHARS: usize = 100;
pub(super) const POST_CREATED: &str = "forum_post_created";
pub(super) const REPLY_CREATED: &str = "forum_reply_created";
pub(super) const THREAD_UPDATED: &str = "forum_thread_updated";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Sort {
    Latest,
    Created,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Visibility {
    Public,
    Private,
}

impl Visibility {
    pub(super) fn parse(value: Option<&str>) -> Option<Self> {
        match value.unwrap_or("public") {
            "public" => Some(Self::Public),
            "private" => Some(Self::Private),
            _ => None,
        }
    }

    pub(super) fn parse_exact(value: &str) -> Option<Self> {
        match value {
            "public" => Some(Self::Public),
            "private" => Some(Self::Private),
            _ => None,
        }
    }

    pub(super) fn as_str(self) -> &'static str {
        match self {
            Self::Public => "public",
            Self::Private => "private",
        }
    }
}

impl Sort {
    pub(super) fn parse(value: Option<&str>) -> Option<Self> {
        match value.unwrap_or("latest") {
            "latest" => Some(Self::Latest),
            "created" => Some(Self::Created),
            _ => None,
        }
    }

    fn code(self) -> u8 {
        match self {
            Self::Latest => 0,
            Self::Created => 1,
        }
    }

    fn from_code(code: u8) -> Option<Self> {
        match code {
            0 => Some(Self::Latest),
            1 => Some(Self::Created),
            _ => None,
        }
    }

    fn field(self) -> &'static str {
        match self {
            Self::Latest => "activityOrder",
            Self::Created => "createdOrder",
        }
    }
}

pub(super) struct Access<'a> {
    pub(super) config: &'a Config,
    pub(super) owner: &'a str,
    pub(super) owner_generation: i64,
    pub(super) member: &'a str,
    pub(super) generation: i64,
}

impl Access<'_> {
    pub(super) fn is_moderator(&self) -> bool {
        roles::can_moderate(
            self.config,
            Some((self.member, self.generation)),
            Some((self.owner, self.owner_generation)),
        )
    }

    /// The same rule as in text channels.
    fn bypasses_slowmode(&self, channel: &str) -> MongoResult<bool> {
        let member = (self.member, self.generation);
        roles::skips_slowmode(self.config, member, self.owner, channel).map_err(|_| corrupt())
    }
}

pub(super) struct PostRequest<'a> {
    pub(super) channel: &'a str,
    pub(super) nonce: &'a str,
    pub(super) title: &'a str,
    pub(super) tags: &'a [String],
    pub(super) content: &'a str,
    pub(super) visibility: Visibility,
    pub(super) source: Option<MessageId>,
    pub(super) invitable: Option<bool>,
    pub(super) auto_archive: Option<i64>,
}

pub(super) struct ListRequest<'a> {
    pub(super) channel: &'a str,
    pub(super) tag: Option<&'a str>,
    pub(super) sort: Sort,
    pub(super) limit: usize,
    pub(super) cursor: Option<&'a str>,
    pub(super) archived: bool,
    pub(super) visibility: Visibility,
}

pub(super) struct ReplyRequest<'a> {
    pub(super) thread: &'a str,
    pub(super) nonce: &'a str,
    pub(super) content: &'a str,
}

pub(super) struct UpdateRequest<'a> {
    pub(super) thread: &'a str,
    pub(super) nonce: &'a str,
    pub(super) pinned: Option<bool>,
    pub(super) locked: Option<bool>,
    pub(super) archived: Option<bool>,
    pub(super) invitable: Option<bool>,
    pub(super) auto_archive: Option<i64>,
}

pub(super) fn valid_title(value: &str) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= MAX_TITLE_CHARS
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}')
                || ('\u{202a}'..='\u{202e}').contains(&character)
                || ('\u{2066}'..='\u{2069}').contains(&character)
                || matches!(character, '\u{2028}' | '\u{2029}')
        })
}

pub(super) fn valid_thread_id(value: &str) -> bool {
    positive_local_id(value, "thread-")
}

fn positive_local_id(value: &str, prefix: &str) -> bool {
    let Some(digits) = value.strip_prefix(prefix) else {
        return false;
    };
    !digits.is_empty()
        && digits.len() <= 19
        && !digits.starts_with('0')
        && digits.bytes().all(|byte| byte.is_ascii_digit())
        && digits.parse::<i64>().is_ok_and(|number| number > 0)
}

fn valid_message_id(value: &str) -> bool {
    positive_local_id(value, "fmsg-")
}

fn basic_tags_valid(tags: &[String]) -> bool {
    if tags.len() > 20 {
        return false;
    }
    let mut seen = HashSet::new();
    tags.iter()
        .all(|tag| super::valid_id(tag) && seen.insert(tag.as_str()))
}

fn canonical_tags(tags: &[String]) -> Vec<String> {
    let mut canonical = tags.to_vec();
    canonical.sort();
    canonical
}

fn channel_entry<'a>(config: &'a Config, id: &str) -> Option<&'a Channel> {
    config.channels.iter().find(|entry| entry.id == id)
}

fn permissions(
    config: &Config,
    access: &Access<'_>,
    channel: &str,
    action: Action,
) -> MongoResult<u64> {
    roles::permissions(
        config,
        Some((access.member, access.generation)),
        Some(access.owner),
        channel,
        action,
    )
    .map_err(|_| corrupt())
}

pub(super) fn can_read(
    config: &Config,
    access: &Access<'_>,
    channel: &Channel,
) -> MongoResult<bool> {
    let bits = permissions(config, access, &channel.id, Action::History)?;
    Ok(bits & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY)
        == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY))
}

fn can_send(config: &Config, access: &Access<'_>, channel: &Channel) -> MongoResult<bool> {
    let bits = permissions(config, access, &channel.id, Action::Send)?;
    Ok(
        bits & (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES)
            == (roles::VIEW_CHANNEL | roles::READ_MESSAGE_HISTORY | roles::SEND_MESSAGES),
    )
}

pub(super) struct ThreadRow {
    pub(super) id: String,
    pub(super) channel: String,
    pub(super) visibility: Visibility,
    pub(super) text: bool,
    pub(super) source: Option<MessageId>,
    /// Only a private thread of a text channel has it: whether everyone in it may
    /// add others.
    pub(super) invitable: Option<bool>,
    title: String,
    pub(super) author: String,
    tags: Vec<String>,
    pub(super) starter_seq: i64,
    pinned: bool,
    pub(super) locked: bool,
    archived: bool,
    /// Never in a forum, nor in a thread from before `--upgrade`.
    pub(super) auto_archive: Option<AutoArchive>,
    pub(super) created_order: i64,
    pub(super) activity_order: i64,
    pub(super) created_at: DateTime,
    pub(super) activity_at: DateTime,
    pub(super) revision: i64,
}

pub(super) struct MessageRow {
    id: String,
    pub(super) author: String,
    content: String,
    pub(super) created_at: DateTime,
    starter: bool,
}

impl ThreadRow {
    /// Show the thread as it is at this time. What the row says about it only
    /// changes with the next write.
    pub(super) fn close_by(&mut self, now: DateTime) {
        self.archived |= self.auto_archive.is_some_and(|auto| auto.passed(now));
    }

    fn restart(&mut self, now: DateTime) {
        let minutes = self.auto_archive.map(|auto| auto.minutes);
        self.auto_archive = minutes.map(|minutes| AutoArchive::after(minutes, now));
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
struct Cursor {
    pinned: bool,
    archived: bool,
    visibility: Visibility,
    order: i64,
    channel: String,
    sort: Sort,
    tag: Option<String>,
    thread: String,
}
fn exact_key(row: &Document, expected: &Document) -> MongoResult<()> {
    if row
        .get_document("_id")
        .is_ok_and(|found| found.iter().eq(expected))
    {
        Ok(())
    } else {
        Err(corrupt())
    }
}

fn rows_of(
    mut cursor: SessionCursor<Document>,
    session: &mut ClientSession,
) -> MongoResult<Vec<Document>> {
    cursor.iter(session).collect()
}

fn string_field<'a>(row: &'a Document, name: &str) -> MongoResult<&'a str> {
    row.get_str(name).map_err(|_| corrupt())
}

fn timestamp(value: DateTime) -> MongoResult<String> {
    chat::timestamp(value)
}

fn canonical_string(value: &Value) -> MongoResult<String> {
    let serialized = serde_json::to_string(value).map_err(|_| corrupt())?;
    let decoded: Value = serde_json::from_str(&serialized).map_err(|_| corrupt())?;
    if &decoded != value {
        return Err(corrupt());
    }
    Ok(serialized)
}

/// The request hash, the stored text and the parsed response of a
/// `forum_nonces` row.
pub(super) fn parse_receipt(row: &Document) -> MongoResult<(String, String, Value)> {
    if row.len() != 3 {
        return Err(corrupt());
    }
    let hash = string_field(row, "hash")?.to_owned();
    if hash.len() != 64
        || hash
            .bytes()
            .any(|byte| !byte.is_ascii_hexdigit() || byte.is_ascii_uppercase())
    {
        return Err(corrupt());
    }
    let stored = string_field(row, "response")?.to_owned();
    let response: Value = serde_json::from_str(&stored).map_err(|_| corrupt())?;
    if canonical_string(&response)? != stored {
        return Err(corrupt());
    }
    Ok((hash, stored, response))
}

fn request_hash(value: &Value) -> MongoResult<String> {
    let bytes = serde_json::to_vec(value).map_err(|_| corrupt())?;
    Ok(hex::encode(Sha256::digest(bytes)))
}

/// The hash of a request for a new thread. It depends on the order of the
/// fields, so that must never change. Receipts from before private threads
/// do not name a visibility.
#[allow(clippy::too_many_arguments)]
pub(super) fn post_hash(
    channel: &str,
    content: &str,
    tags: &[String],
    title: &str,
    visibility: Option<Visibility>,
    source: Option<MessageId>,
    invitable: Option<bool>,
    auto_archive: Option<i64>,
) -> MongoResult<String> {
    let mut request = json!({
        "channel": channel,
        "content": content,
        "tags": canonical_tags(tags),
        "title": title
    });
    if let Some(visibility) = visibility {
        request["visibility"] = json!(visibility.as_str());
    }
    if let Some(source) = source {
        request["source"] = json!(source);
    }
    if let Some(invitable) = invitable {
        request["invitable"] = json!(invitable);
    }
    if let Some(minutes) = auto_archive {
        request["autoArchive"] = json!(minutes);
    }
    request_hash(&request)
}

pub(super) fn reply_hash(thread: &str, content: &str) -> MongoResult<String> {
    request_hash(&json!({"content": content, "thread": thread}))
}

/// Only what the request changes is part of its hash.
pub(super) fn update_hash(
    thread: &str,
    pinned: Option<bool>,
    locked: Option<bool>,
    archived: Option<bool>,
    invitable: Option<bool>,
    auto_archive: Option<i64>,
) -> MongoResult<String> {
    let mut request = Map::new();
    request.insert("thread".to_owned(), json!(thread));
    for (name, value) in [
        ("pinned", pinned),
        ("locked", locked),
        ("archived", archived),
        ("invitable", invitable),
    ] {
        if let Some(value) = value {
            request.insert(name.to_owned(), json!(value));
        }
    }
    if let Some(minutes) = auto_archive {
        request.insert("autoArchive".to_owned(), json!(minutes));
    }
    request_hash(&Value::Object(request))
}

fn with_replay(mut response: Value, replay: bool) -> MongoResult<Value> {
    let object = response.as_object_mut().ok_or_else(corrupt)?;
    if object.get("ok") != Some(&json!(true)) || object.contains_key("replay") {
        return Err(corrupt());
    }
    object.insert("replay".to_owned(), json!(replay));
    Ok(response)
}

fn normalize_replayed_thread(
    response: &mut Value,
    thread: &ThreadRow,
    allow_legacy: bool,
) -> MongoResult<()> {
    let object = response
        .get_mut("thread")
        .and_then(Value::as_object_mut)
        .ok_or_else(corrupt)?;
    if object.get("sourceId") != thread.source.map(|source| json!(source)).as_ref() {
        return Err(corrupt());
    }
    let expected = thread.visibility.as_str();
    match object.get("visibility") {
        Some(value) if value.as_str() == Some(expected) => Ok(()),
        Some(_) => Err(corrupt()),
        None if allow_legacy && thread.visibility == Visibility::Public && object.len() == 11 => {
            object.insert("visibility".to_owned(), json!("public"));
            Ok(())
        }
        None => Err(corrupt()),
    }
}

fn read_bytes<'a>(bytes: &'a [u8], position: &mut usize, length: usize) -> Option<&'a [u8]> {
    let end = position.checked_add(length)?;
    let value = bytes.get(*position..end)?;
    *position = end;
    Some(value)
}

fn read_u8(bytes: &[u8], position: &mut usize) -> Option<u8> {
    read_bytes(bytes, position, 1).map(|value| value[0])
}

fn encode_cursor(cursor: &Cursor) -> Option<String> {
    if !sort_binding_valid(cursor) {
        return None;
    }
    let order = u64::try_from(cursor.order).ok()?;
    let channel = cursor.channel.as_bytes();
    let tag = cursor.tag.as_deref().map(str::as_bytes);
    let thread = cursor.thread.as_bytes();
    let mut payload =
        Vec::with_capacity(13 + channel.len() + tag.map_or(0, <[u8]>::len) + thread.len());
    payload.push(u8::from(cursor.pinned));
    payload.push(
        u8::from(cursor.archived) | (u8::from(cursor.visibility == Visibility::Private) << 1),
    );
    payload.extend_from_slice(&order.to_be_bytes());
    payload.push(u8::try_from(channel.len()).ok()?);
    payload.extend_from_slice(channel);
    payload.push(cursor.sort.code());
    let tag = tag.unwrap_or(&[]);
    payload.push(u8::try_from(tag.len()).ok()?);
    payload.extend_from_slice(tag);
    payload.push(u8::try_from(thread.len()).ok()?);
    payload.extend_from_slice(thread);
    Some(format!("vfc1.{}", hex::encode(payload)))
}

fn sort_binding_valid(cursor: &Cursor) -> bool {
    (1..=128).contains(&cursor.channel.len())
        && super::valid_id(&cursor.channel)
        && cursor.tag.as_deref().is_none_or(super::valid_id)
        && valid_thread_id(&cursor.thread)
        && cursor.order >= 1
}

fn decode_cursor_bytes(token: &str) -> Option<Vec<u8>> {
    if token.len() > MAX_CURSOR_CHARS || !token.starts_with("vfc1.") {
        return None;
    }
    let encoded = token.strip_prefix("vfc1.")?;
    if encoded.is_empty()
        || encoded.len() % 2 != 0
        || !encoded
            .bytes()
            .all(|byte| byte.is_ascii_digit() || (b'a'..=b'f').contains(&byte))
    {
        return None;
    }
    hex::decode(encoded).ok()
}

fn decode_cursor(token: &str) -> Option<Cursor> {
    let bytes = decode_cursor_bytes(token)?;
    // Cursors issued before archive and visibility flags were added used the
    // original layout without a flags byte and always meant an open public
    // list. Keep decoding that layout so previously issued cursors still work.
    decode_current_cursor(&bytes, token).or_else(|| decode_legacy_cursor(&bytes))
}

fn decode_current_cursor(bytes: &[u8], token: &str) -> Option<Cursor> {
    let mut position = 0;
    let pinned = read_cursor_pinned(bytes, &mut position)?;
    let flags = read_u8(bytes, &mut position)?;
    if flags > 3 {
        return None;
    }
    let archived = flags & 1 != 0;
    let visibility = if flags & 2 != 0 {
        Visibility::Private
    } else {
        Visibility::Public
    };
    let cursor = read_cursor_tail(bytes, &mut position, pinned, archived, visibility)?;
    (encode_cursor(&cursor).as_deref() == Some(token)).then_some(cursor)
}

fn decode_legacy_cursor(bytes: &[u8]) -> Option<Cursor> {
    let mut position = 0;
    let pinned = read_cursor_pinned(bytes, &mut position)?;
    read_cursor_tail(bytes, &mut position, pinned, false, Visibility::Public)
}

fn read_cursor_pinned(bytes: &[u8], position: &mut usize) -> Option<bool> {
    match read_u8(bytes, position)? {
        0 => Some(false),
        1 => Some(true),
        _ => None,
    }
}

fn read_cursor_tail(
    bytes: &[u8],
    position: &mut usize,
    pinned: bool,
    archived: bool,
    visibility: Visibility,
) -> Option<Cursor> {
    let raw_order = read_bytes(bytes, position, 8)?;
    let order = i64::try_from(u64::from_be_bytes(raw_order.try_into().ok()?)).ok()?;
    if order < 1 {
        return None;
    }
    let channel_length = usize::from(read_u8(bytes, position)?);
    if !(1..=128).contains(&channel_length) {
        return None;
    }
    let channel = std::str::from_utf8(read_bytes(bytes, position, channel_length)?).ok()?;
    if !super::valid_id(channel) {
        return None;
    }
    let sort = Sort::from_code(read_u8(bytes, position)?)?;
    let tag_length = usize::from(read_u8(bytes, position)?);
    if tag_length > 128 {
        return None;
    }
    let tag = if tag_length == 0 {
        None
    } else {
        let raw = std::str::from_utf8(read_bytes(bytes, position, tag_length)?).ok()?;
        if !super::valid_id(raw) {
            return None;
        }
        Some(raw.to_owned())
    };
    let thread_length = usize::from(read_u8(bytes, position)?);
    if !(1..=128).contains(&thread_length) {
        return None;
    }
    let thread = std::str::from_utf8(read_bytes(bytes, position, thread_length)?).ok()?;
    if !valid_thread_id(thread) || *position != bytes.len() {
        return None;
    }
    let cursor = Cursor {
        pinned,
        archived,
        visibility,
        order,
        channel: channel.to_owned(),
        sort,
        tag,
        thread: thread.to_owned(),
    };
    sort_binding_valid(&cursor).then_some(cursor)
}

fn cursor_binds(
    cursor: &Cursor,
    channel: &str,
    sort: Sort,
    tag: Option<&str>,
    archived: bool,
    visibility: Visibility,
) -> bool {
    cursor.channel == channel
        && cursor.sort == sort
        && cursor.tag.as_deref() == tag
        && cursor.archived == archived
        && cursor.visibility == visibility
}

fn decode_cursor_for(
    token: &str,
    channel: &str,
    sort: Sort,
    tag: Option<&str>,
    archived: bool,
    visibility: Visibility,
) -> Option<Cursor> {
    let cursor = decode_cursor(token)?;
    if cursor_binds(&cursor, channel, sort, tag, archived, visibility) {
        return Some(cursor);
    }
    // Some legacy cursors also form a canonical current-layout token. If the
    // current interpretation does not bind to this request, retry the legacy
    // layout before rejecting the cursor.
    let bytes = decode_cursor_bytes(token)?;
    decode_legacy_cursor(&bytes)
        .filter(|cursor| cursor_binds(cursor, channel, sort, tag, archived, visibility))
}

fn order_tail(field: &str, cursor: &Cursor) -> Bson {
    let mut less = Document::new();
    less.insert(field, doc! { "$lt": cursor.order });
    let mut equal = Document::new();
    equal.insert(field, cursor.order);
    equal.insert("_id.thread", doc! { "$lt": &cursor.thread });
    Bson::Array(vec![Bson::Document(less), Bson::Document(equal)])
}

fn keyset(cursor: &Cursor, sort: Sort) -> Document {
    if cursor.pinned {
        let mut within = Document::new();
        within.insert("pinned", true);
        within.insert("$or", order_tail(sort.field(), cursor));
        let mut result = Document::new();
        result.insert(
            "$or",
            Bson::Array(vec![
                Bson::Document(within),
                Bson::Document(doc! { "pinned": false }),
            ]),
        );
        result
    } else {
        let mut result = Document::new();
        result.insert("pinned", false);
        result.insert("$or", order_tail(sort.field(), cursor));
        result
    }
}
impl Layout<'_> {
    fn forum_key(&self) -> Document {
        rows::key(self.scope)
    }

    pub(super) fn thread_key(&self, thread: &str) -> Document {
        let mut key = self.forum_key();
        key.insert("thread", thread);
        key
    }

    fn forum_message_key(&self, thread: &str, seq: i64) -> Document {
        let mut key = self.thread_key(thread);
        key.insert("seq", seq);
        key
    }

    fn nonce_key(&self, operation: &str, target: &str, author: &str, nonce: &str) -> Document {
        let mut key = self.forum_key();
        key.insert("operation", operation);
        key.insert("target", target);
        key.insert("author", author);
        key.insert("nonce", nonce);
        key
    }

    pub(super) fn parse_thread(&self, row: &Document, thread: &str) -> MongoResult<ThreadRow> {
        exact_key(row, &self.thread_key(thread))?;
        if !valid_thread_id(thread) {
            return Err(corrupt());
        }
        let text = row.contains_key("source");
        let source = match row.get("source") {
            None | Some(Bson::Null) => None,
            Some(Bson::Int64(seq)) if *seq > 0 => Some(MessageId(*seq)),
            _ => return Err(corrupt()),
        };
        let invitable = match row.get("invitable") {
            None => None,
            Some(Bson::Boolean(invitable)) => Some(*invitable),
            _ => return Err(corrupt()),
        };
        let auto_archive = AutoArchive::stored(row)?;
        let visibility = match row.len() - 2 * usize::from(auto_archive.is_some()) {
            17 if text
                && source.is_none()
                && invitable.is_some()
                && row.get_str("visibility") == Ok("private") =>
            {
                Visibility::Private
            }
            16 if text && row.get_str("visibility") == Ok("public") => Visibility::Public,
            14 if !text => Visibility::Public,
            15 if !text => {
                Visibility::parse_exact(row.get_str("visibility").map_err(|_| corrupt())?)
                    .ok_or_else(corrupt)?
            }
            _ => return Err(corrupt()),
        };
        let channel = string_field(row, "channel")?.to_owned();
        let title = string_field(row, "title")?.to_owned();
        let author = string_field(row, "author")?.to_owned();
        let tags = row
            .get_array("tags")
            .map_err(|_| corrupt())?
            .iter()
            .map(|value| {
                let tag = value.as_str().ok_or_else(corrupt)?.to_owned();
                if !super::valid_id(&tag) {
                    return Err(corrupt());
                }
                Ok(tag)
            })
            .collect::<MongoResult<Vec<_>>>()?;
        let unique = tags.iter().collect::<HashSet<_>>();
        let starter_seq = row.get_i64("starterSeq").map_err(|_| corrupt())?;
        let pinned = row.get_bool("pinned").map_err(|_| corrupt())?;
        let locked = row.get_bool("locked").map_err(|_| corrupt())?;
        let archived = row.get_bool("archived").map_err(|_| corrupt())?;
        let created_order = row.get_i64("createdOrder").map_err(|_| corrupt())?;
        let activity_order = row.get_i64("activityOrder").map_err(|_| corrupt())?;
        let created_at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        let activity_at = *row.get_datetime("activityAt").map_err(|_| corrupt())?;
        let revision = row.get_i64("revision").map_err(|_| corrupt())?;
        if !super::valid_id(&channel)
            || !valid_title(&title)
            || !pairwise(&author)
            || tags.len() > 20
            || unique.len() != tags.len()
            || !valid_message_id(&format!("fmsg-{starter_seq}"))
            || (text && (pinned || !tags.is_empty()))
            || (!text && auto_archive.is_some())
            || created_order < 1
            || starter_seq != created_order.checked_add(1).unwrap_or(i64::MIN)
            || activity_order < starter_seq
            || revision < 0
            || created_at.timestamp_millis() < 0
            || activity_at.timestamp_millis() < created_at.timestamp_millis()
        {
            return Err(corrupt());
        }
        Ok(ThreadRow {
            id: thread.to_owned(),
            channel,
            visibility,
            text,
            source,
            invitable,
            title,
            author,
            tags,
            starter_seq,
            pinned,
            locked,
            archived,
            auto_archive,
            created_order,
            activity_order,
            created_at,
            activity_at,
            revision,
        })
    }

    pub(super) fn parse_message(
        &self,
        row: &Document,
        thread: &str,
        seq: i64,
        starter: bool,
    ) -> MongoResult<MessageRow> {
        exact_key(row, &self.forum_message_key(thread, seq))?;
        let author = string_field(row, "author")?.to_owned();
        let content = string_field(row, "content")?.to_owned();
        let created_at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
        let stored_starter = row.get_bool("starter").map_err(|_| corrupt())?;
        if row.len() != 5
            || seq < 1
            || !pairwise(&author)
            || !valid_content(&content)
            || created_at.timestamp_millis() < 0
            || stored_starter != starter
        {
            return Err(corrupt());
        }
        Ok(MessageRow {
            id: format!("fmsg-{seq}"),
            author,
            content,
            created_at,
            starter,
        })
    }

    pub(super) fn message_value(&self, message: &MessageRow) -> MongoResult<Value> {
        Ok(json!({
            "id": message.id,
            "authorId": message.author,
            "content": message.content,
            "createdAt": timestamp(message.created_at)?
        }))
    }

    pub(super) fn thread_value(&self, thread: &ThreadRow) -> MongoResult<Value> {
        let mut value = json!({
            "id": thread.id,
            "channelId": thread.channel,
            "visibility": thread.visibility.as_str(),
            "title": thread.title,
            "authorId": thread.author,
            "tags": thread.tags,
            "starterId": format!("fmsg-{}", thread.starter_seq),
            "pinned": thread.pinned,
            "locked": thread.locked,
            "archived": thread.archived,
            "createdAt": timestamp(thread.created_at)?,
            "activityAt": timestamp(thread.activity_at)?
        });
        if let Some(source) = thread.source {
            value["sourceId"] = json!(source);
        }
        if let Some(invitable) = thread.invitable {
            value["invitable"] = json!(invitable);
        }
        if let Some(auto) = thread.auto_archive {
            value["autoArchive"] = json!(auto.minutes);
        }
        Ok(value)
    }
}

impl Store<'_> {
    fn load_thread(
        &self,
        session: &mut ClientSession,
        thread: &str,
    ) -> MongoResult<Option<ThreadRow>> {
        if !valid_thread_id(thread) {
            return Ok(None);
        }
        let Some(row) = self.read(session, "forum_threads", self.thread_key(thread))? else {
            return Ok(None);
        };
        Ok(Some(self.parse_thread(&row, thread)?))
    }

    pub(super) fn visible_thread(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        thread: &str,
    ) -> MongoResult<Result<ThreadRow, Failure>> {
        let Some(mut thread) = self.load_thread(session, thread)? else {
            return Ok(Err(Failure::NotFound));
        };
        thread.close_by(DateTime::now());
        // A thread does not exist for someone who cannot read its channel.
        let readable = self.found_channel(access.config, &thread.channel, access, false)?;
        let entry = match readable {
            Ok(entry) if text_threads::parent(entry) == thread.text => entry,
            _ => return Ok(Err(Failure::NotFound)),
        };
        let seen = match thread.visibility {
            Visibility::Public => true,
            Visibility::Private if thread.text => {
                self.sees_private(session, access, entry, &thread)?
            }
            Visibility::Private => thread.author == access.member || access.is_moderator(),
        };
        Ok(if seen {
            Ok(thread)
        } else {
            Err(Failure::NotFound)
        })
    }

    fn load_forum_message(
        &self,
        session: &mut ClientSession,
        thread: &ThreadRow,
        seq: i64,
    ) -> MongoResult<MessageRow> {
        let starter = seq == thread.starter_seq;
        let row = self
            .read(
                session,
                "forum_messages",
                self.forum_message_key(&thread.id, seq),
            )?
            .ok_or_else(corrupt)?;
        self.parse_message(&row, &thread.id, seq, starter)
    }

    fn starter(&self, session: &mut ClientSession, thread: &ThreadRow) -> MongoResult<MessageRow> {
        let starter = self.load_forum_message(session, thread, thread.starter_seq)?;
        if !starter.starter
            || starter.author != thread.author
            || starter.created_at.timestamp_millis() != thread.created_at.timestamp_millis()
        {
            return Err(corrupt());
        }
        Ok(starter)
    }

    fn list_starters(
        &self,
        session: &mut ClientSession,
        threads: &[ThreadRow],
    ) -> MongoResult<HashMap<String, Document>> {
        let keys = threads
            .iter()
            .map(|thread| self.forum_message_key(&thread.id, thread.starter_seq))
            .collect::<Vec<_>>();
        let mut cursor = self
            .db
            .collection::<Document>("forum_messages")
            .find(doc! {"_id": {"$in": keys}})
            .session(&mut *session)
            .run()?;
        let mut starters = HashMap::new();
        while let Some(row) = cursor.next(session) {
            let row = row?;
            let id = string_field(row.get_document("_id").map_err(|_| corrupt())?, "thread")?;
            starters.insert(id.to_owned(), row);
        }
        Ok(starters)
    }

    pub(super) fn found_channel<'a>(
        &self,
        config: &'a Config,
        channel: &str,
        access: &Access<'_>,
        send: bool,
    ) -> MongoResult<Result<&'a Channel, Failure>> {
        let Some(entry) = channel_entry(config, channel) else {
            return Ok(Err(Failure::Denied));
        };
        let permitted = if text_threads::parent(entry) {
            if send {
                text_threads::may_write(access, entry)?
            } else {
                can_read(config, access, entry)?
            }
        } else if entry.forum.is_none() || entry.kind != "forum" {
            false
        } else if send {
            can_send(config, access, entry)?
        } else {
            can_read(config, access, entry)?
        };
        Ok(if permitted {
            Ok(entry)
        } else {
            Err(Failure::Denied)
        })
    }

    fn read_receipt(
        &self,
        session: &mut ClientSession,
        key: Document,
    ) -> MongoResult<Option<(String, String, Value)>> {
        let Some(row) = self.read(session, "forum_nonces", key)? else {
            return Ok(None);
        };
        parse_receipt(&row).map(Some)
    }

    pub(super) fn verify_receipt_shape(response: &Value, keys: &[&str]) -> MongoResult<()> {
        let object = response.as_object().ok_or_else(corrupt)?;
        if object.get("ok") != Some(&json!(true))
            || object.contains_key("replay")
            || object.len() != keys.len() + 1
            || keys.iter().any(|key| !object.contains_key(*key))
        {
            return Err(corrupt());
        }
        Ok(())
    }

    fn write_nonce(
        &self,
        session: &mut ClientSession,
        key: Document,
        hash: &str,
        response: &Value,
    ) -> MongoResult<()> {
        let stored = canonical_string(response)?;
        self.db
            .collection::<Document>("forum_nonces")
            .insert_one(doc! { "_id": key, "hash": hash, "response": stored })
            .session(&mut *session)
            .run()?;
        Ok(())
    }

    /// `clock` is the real time and `now` the event time, which is never before
    /// the thread's last activity. The write limits read the audit row, so a
    /// thread stamped by a fast clock must not carry its time into it.
    #[allow(clippy::too_many_arguments)]
    fn write_audit_outbox(
        &self,
        session: &mut ClientSession,
        id: Document,
        event: &str,
        order: i64,
        actor: &str,
        generation: i64,
        channel: &str,
        thread: &str,
        detail: Document,
        clock: DateTime,
        now: DateTime,
    ) -> MongoResult<()> {
        let mut audit = doc! {
            "_id": &id,
            "event": event,
            "actor": actor,
            "actorGeneration": generation,
            "channel": channel,
            "thread": thread,
            "createdAt": clock
        };
        let mut outbox = doc! {
            "_id": &id,
            "type": event,
            "order": order,
            "actor": actor,
            "actorGeneration": generation,
            "channel": channel,
            "thread": thread,
            "createdAt": now
        };
        for (key, value) in detail.iter() {
            audit.insert(key.clone(), value.clone());
            outbox.insert(key.clone(), value.clone());
        }
        self.db
            .collection::<Document>("audit")
            .insert_one(audit)
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("outbox")
            .insert_one(outbox)
            .session(&mut *session)
            .run()?;
        Ok(())
    }

    /// Posts and replies in one forum channel share one allowance per member.
    /// A stored forum message does not name its channel, but the audit row
    /// committed with every accepted write does. Lifecycle updates and exact
    /// retries never count.
    fn forum_write_limited(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        now: DateTime,
    ) -> MongoResult<Option<chat::RateLimit>> {
        let written = doc! {
            "_id.origin": self.scope.origin,
            "_id.community": self.scope.community_id,
            "channel": &entry.id,
            "actor": access.member,
            "event": {"$in": [POST_CREATED, REPLY_CREATED]}
        };
        let slowmode_seconds = if access.bypasses_slowmode(&entry.id)? {
            0
        } else {
            entry.slowmode_seconds
        };
        self.write_limited(session, "audit", &written, slowmode_seconds, now)
    }

    fn normalize_tags(
        &self,
        entry: &Channel,
        requested: &[String],
        moderator: bool,
    ) -> Result<Vec<String>, Failure> {
        let forum = entry.forum.as_ref().ok_or(Failure::Denied)?;
        if requested.len() > forum.tags.len() || !basic_tags_valid(requested) {
            return Err(Failure::Invalid);
        }
        let seen = requested.iter().map(String::as_str).collect::<HashSet<_>>();
        for tag in requested {
            let Some(config) = forum.tags.iter().find(|config| config.id == *tag) else {
                return Err(Failure::Invalid);
            };
            if config.restricted && !moderator {
                return Err(Failure::Denied);
            }
        }
        if forum
            .tags
            .iter()
            .any(|tag| tag.required && !seen.contains(tag.id.as_str()))
        {
            return Err(Failure::Invalid);
        }
        Ok(forum
            .tags
            .iter()
            .filter(|tag| seen.contains(tag.id.as_str()))
            .map(|tag| tag.id.clone())
            .collect())
    }

    fn thread_doc(&self, thread: &ThreadRow) -> Document {
        let mut row = doc! {
            "_id": self.thread_key(&thread.id),
            "channel": &thread.channel,
            "visibility": thread.visibility.as_str(),
            "title": &thread.title,
            "author": &thread.author,
            "tags": &thread.tags,
            "starterSeq": thread.starter_seq,
            "pinned": thread.pinned,
            "locked": thread.locked,
            "archived": thread.archived,
            "createdOrder": thread.created_order,
            "activityOrder": thread.activity_order,
            "createdAt": thread.created_at,
            "activityAt": thread.activity_at,
            "revision": thread.revision
        };
        if thread.text {
            row.insert(
                "source",
                thread
                    .source
                    .map_or(Bson::Null, |source| Bson::Int64(source.0)),
            );
        }
        if let Some(invitable) = thread.invitable {
            row.insert("invitable", invitable);
        }
        row.extend(
            thread
                .auto_archive
                .map_or_else(Document::new, AutoArchive::fields),
        );
        row
    }

    pub(super) fn forum_post(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        request: PostRequest<'_>,
    ) -> MongoResult<Reply> {
        if !super::valid_id(request.nonce)
            || !valid_title(request.title)
            || !valid_content(request.content)
            || !basic_tags_valid(request.tags)
        {
            return Ok(Err(Failure::Invalid));
        }
        let text = text_threads::parent(entry);
        let private = text && request.visibility == Visibility::Private;
        if request.invitable.is_some() && !private
            || request.source.is_some() && (private || !text)
            || text && !request.tags.is_empty()
            || request
                .auto_archive
                .is_some_and(|minutes| !text || !thread_archive::valid(minutes))
        {
            return Ok(Err(Failure::Invalid));
        }
        if text && !text_threads::may_start(access, entry, private)? {
            return Ok(Err(Failure::Denied));
        }
        let invitable = private.then(|| request.invitable.unwrap_or(true));
        let hashed = |visibility| {
            post_hash(
                request.channel,
                request.content,
                request.tags,
                request.title,
                visibility,
                request.source,
                invitable,
                request.auto_archive,
            )
        };
        let hash = hashed(Some(request.visibility))?;
        let nonce_key = self.nonce_key("post", request.channel, access.member, request.nonce);
        let seen = self.counter(session)?;
        if let Some((stored_hash, _stored, mut response)) =
            self.read_receipt(session, nonce_key.clone())?
        {
            Self::verify_receipt_shape(&response, &["thread", "starter"])?;
            // Receipts written before visibility was introduced hashed the
            // same post without the visibility field. Only a public request
            // can match such a receipt.
            let legacy_receipt = stored_hash != hash;
            if legacy_receipt
                && (request.visibility != Visibility::Public || stored_hash != hashed(None)?)
            {
                return Ok(Err(Failure::Conflict));
            }
            let thread_id = response["thread"]["id"].as_str().ok_or_else(corrupt)?;
            let thread = self.load_thread(session, thread_id)?.ok_or_else(corrupt)?;
            // Whoever left the thread, or the community since, has lost it.
            if thread.invitable.is_some() && !self.sees_private(session, access, entry, &thread)? {
                return Ok(Err(Failure::NotFound));
            }
            let starter = self.starter(session, &thread)?;
            let stored_tags = thread
                .tags
                .iter()
                .map(String::as_str)
                .collect::<HashSet<_>>();
            let expected_tags = request
                .tags
                .iter()
                .map(String::as_str)
                .collect::<HashSet<_>>();
            normalize_replayed_thread(&mut response, &thread, legacy_receipt)?;
            if thread.text != text {
                return Ok(Err(Failure::Conflict));
            }
            if thread.source != request.source
                || thread.channel != request.channel
                || thread.author != access.member
                || thread.title != request.title
                || thread.visibility != request.visibility
                || stored_tags != expected_tags
                || starter.content != request.content
                || response["thread"]["channelId"].as_str() != Some(request.channel)
                || response["thread"]["authorId"].as_str() != Some(access.member)
                || response["thread"]["title"].as_str() != Some(request.title)
                || response["thread"]["visibility"].as_str() != Some(request.visibility.as_str())
                || response["starter"]["id"].as_str() != Some(starter.id.as_str())
                || response["starter"]["authorId"].as_str() != Some(access.member)
                || response["starter"]["content"].as_str() != Some(request.content)
            {
                return Err(corrupt());
            }
            return Ok(Ok(with_replay(response, true)?));
        }
        if entry.kind == "announcement" && request.source.is_none() {
            return Ok(Err(Failure::Invalid));
        }
        let source_key = match request.source {
            Some(source) => match self.available_source(session, &entry.id, source)? {
                Ok(key) => Some(key),
                Err(error) => return Ok(Err(error)),
            },
            None => None,
        };
        let minutes = if text {
            self.minutes_for_new(session, request.auto_archive)?
        } else {
            None
        };
        if minutes.is_none() && request.auto_archive.is_some() {
            return Ok(Err(Failure::Invalid));
        }
        let tags = match if text {
            if !self.thread_has_room(session, &entry.id, private.then_some(access))? {
                return Ok(Err(Failure::TooMany));
            }
            Ok(Vec::new())
        } else {
            self.normalize_tags(entry, request.tags, access.is_moderator())
        } {
            Ok(tags) => tags,
            Err(error) => return Ok(Err(error)),
        };
        let now = DateTime::now();
        if let Some(limit) = self.forum_write_limited(session, access, entry, now)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let author = (access.member, access.generation);
        if let Some(refusal) = self.automod(
            session,
            author,
            &entry.id,
            &[request.title, request.content],
        )? {
            return Ok(Err(refusal));
        }
        let created_order = forum_numbers::next(seen, now)?;
        let starter_seq = created_order.checked_add(1).ok_or_else(corrupt)?;
        let thread_id = format!("thread-{created_order}");
        let starter = MessageRow {
            id: format!("fmsg-{starter_seq}"),
            author: access.member.to_owned(),
            content: request.content.to_owned(),
            created_at: now,
            starter: true,
        };
        let thread = ThreadRow {
            id: thread_id.clone(),
            channel: entry.id.clone(),
            visibility: request.visibility,
            text,
            source: request.source,
            invitable,
            title: request.title.to_owned(),
            author: access.member.to_owned(),
            tags,
            starter_seq,
            pinned: false,
            locked: false,
            archived: false,
            auto_archive: minutes.map(|minutes| AutoArchive::after(minutes, now)),
            created_order,
            activity_order: starter_seq,
            created_at: now,
            activity_at: now,
            revision: 0,
        };
        let summary = self.thread_value(&thread)?;
        let starter_value = self.message_value(&starter)?;
        let core = json!({"ok": true, "thread": summary, "starter": starter_value});
        self.advance(session, seen, doc! {"next": starter_seq - seen})?;
        if let Some((key, seq)) = source_key.zip(request.source) {
            self.db
                .collection::<Document>(text_threads::SOURCES)
                .insert_one(doc! {"_id": key, "thread": &thread_id})
                .session(&mut *session)
                .run()?;
            // Whoever shows the message learns of its thread as of an edit.
            self.record_change(session, &entry.id, seq.0, Change::Update, now)?;
        }
        self.db
            .collection::<Document>("forum_threads")
            .insert_one(self.thread_doc(&thread))
            .session(&mut *session)
            .run()?;
        self.db
            .collection::<Document>("forum_messages")
            .insert_one(doc! {
                "_id": self.forum_message_key(&thread_id, starter_seq),
                "author": &starter.author,
                "content": &starter.content,
                "createdAt": now,
                "starter": true
            })
            .session(&mut *session)
            .run()?;
        self.write_nonce(session, nonce_key, &hash, &core)?;
        let mut detail = doc! {
            "starterId": &starter.id, "visibility": request.visibility.as_str()
        };
        if let Some(invitable) = invitable {
            self.open_private(session, access, entry, &thread, &starter.content, now)?;
            detail.insert("invitable", invitable);
        }
        if let Some(minutes) = minutes {
            detail.insert("autoArchive", minutes);
        }
        let mut audit_id = self.forum_key();
        audit_id.insert("event", POST_CREATED);
        audit_id.insert("thread", &thread_id);
        self.write_audit_outbox(
            session,
            audit_id,
            POST_CREATED,
            created_order,
            access.member,
            access.generation,
            &entry.id,
            &thread_id,
            detail,
            now,
            now,
        )?;
        Ok(Ok(with_replay(core, false)?))
    }

    pub(super) fn forum_list(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        request: ListRequest<'_>,
    ) -> MongoResult<Reply> {
        if !(1..=MAX_LIMIT).contains(&request.limit)
            || request.tag.is_some_and(|tag| !super::valid_id(tag))
        {
            return Ok(Err(Failure::Invalid));
        }
        let text = text_threads::parent(entry);
        if let Some(tag) = request.tag {
            if !entry
                .forum
                .as_ref()
                .is_some_and(|forum| forum.tags.iter().any(|item| item.id == tag))
            {
                return Ok(Err(Failure::Invalid));
            }
        }
        let cursor = match request.cursor {
            Some(token) => {
                match decode_cursor_for(
                    token,
                    request.channel,
                    request.sort,
                    request.tag,
                    request.archived,
                    request.visibility,
                ) {
                    Some(cursor) => Some(cursor),
                    None => return Ok(Err(Failure::Invalid)),
                }
            }
            None => None,
        };
        let private = request.visibility == Visibility::Private;
        let private_author_only = private && !text && !access.is_moderator();
        let joined =
            if private && text && !text_threads::holds(access, entry, roles::MANAGE_THREADS)? {
                Some(self.joined_threads(session, access, &entry.id)?)
            } else {
                None
            };
        let visibility = match request.visibility {
            Visibility::Public => doc! {"$or": [
                {"visibility": "public"},
                {"visibility": {"$exists": false}}
            ]},
            Visibility::Private => doc! {"visibility": "private"},
        };
        let _ = self.counter(session)?;
        let mut conditions = vec![
            self.scope_filter(),
            doc! {"channel": request.channel, "source": {"$exists": text}},
            visibility,
        ];
        if private_author_only {
            conditions.push(doc! {"author": access.member});
        }
        if let Some(tag) = request.tag {
            conditions.push(doc! {"tags": tag});
        }
        if let Some(cursor) = &cursor {
            conditions.push(keyset(cursor, request.sort));
        }
        let now = DateTime::now();
        let states = match (text, request.archived) {
            (false, archived) => vec![doc! {"archived": archived}],
            (true, false) => vec![thread_archive::open(now)],
            (true, true) => thread_archive::closed(now).to_vec(),
        };
        let parts: Vec<_> = match &joined {
            // Among many, the first ones are found along the index of the list,
            // which holds the ID too.
            Some(joined) if joined.len() > AT_ONCE => joined
                .chunks(100 * AT_ONCE)
                .map(|ids| doc! {"_id.thread": {"$in": ids}})
                .collect(),
            Some(joined) => {
                let keys: Vec<_> = joined.iter().map(|id| self.thread_key(id)).collect();
                vec![doc! {"_id": {"$in": keys}}]
            }
            None => vec![doc! {}],
        };
        let mut found = Vec::new();
        let parts = parts.iter();
        for (part, state) in parts.flat_map(|part| states.iter().map(move |state| (part, state))) {
            let mut conditions = conditions.clone();
            conditions.extend([part.clone(), state.clone()]);
            let cursor = self
                .db
                .collection::<Document>("forum_threads")
                .find(doc! {"$and": conditions})
                .sort(doc! {
                    "pinned": -1,
                    request.sort.field(): -1,
                    "_id.thread": -1
                })
                .limit(i64::try_from(request.limit + 1).map_err(|_| corrupt())?)
                .session(&mut *session)
                .run()?;
            found.extend(rows_of(cursor, session)?);
        }
        let mut thread_rows = Vec::new();
        for row in found {
            let key = row
                .get_document("_id")
                .map_err(|_| corrupt())?
                .get_str("thread")
                .map_err(|_| corrupt())?
                .to_owned();
            let mut thread = self.parse_thread(&row, &key)?;
            thread.close_by(now);
            if thread.text != text
                || thread.archived != request.archived
                || thread.channel != request.channel
                || thread.visibility != request.visibility
                || private_author_only && thread.author != access.member
            {
                return Err(corrupt());
            }
            thread_rows.push(thread);
        }
        if text {
            // Text threads are never pinned.
            thread_rows.sort_by(|a, b| {
                let place = |thread: &ThreadRow| match request.sort {
                    Sort::Latest => thread.activity_order,
                    Sort::Created => thread.created_order,
                };
                (place(b), &b.id).cmp(&(place(a), &a.id))
            });
        }
        let has_more = thread_rows.len() > request.limit;
        thread_rows.truncate(request.limit);
        let mut starters = self.list_starters(session, &thread_rows)?;
        let threads = thread_rows.iter().map(|thread| {
            let row = starters.remove(&thread.id).ok_or_else(corrupt)?;
            let starter = self.parse_message(&row, &thread.id, thread.starter_seq, true)?;
            if starter.author != thread.author || starter.created_at != thread.created_at {
                return Err(corrupt());
            }
            Ok(json!({"thread": self.thread_value(thread)?, "starter": self.message_value(&starter)?}))
        }).collect::<MongoResult<Vec<_>>>()?;
        let next_cursor = if has_more {
            let last = thread_rows.pop().ok_or_else(corrupt)?;
            let value = Cursor {
                pinned: last.pinned,
                archived: request.archived,
                visibility: request.visibility,
                order: match request.sort {
                    Sort::Latest => last.activity_order,
                    Sort::Created => last.created_order,
                },
                channel: request.channel.to_owned(),
                sort: request.sort,
                tag: request.tag.map(str::to_owned),
                thread: last.id,
            };
            Some(encode_cursor(&value).ok_or_else(corrupt)?)
        } else {
            None
        };
        Ok(Ok(with_replay(
            json!({
                "ok": true,
                "threads": threads,
                "nextCursor": next_cursor
            }),
            false,
        )?))
    }

    /// The first messages of a thread, for clients from before pages. Longer
    /// threads need `forum_thread_page`.
    pub(super) fn forum_thread(
        &self,
        session: &mut ClientSession,
        thread: &ThreadRow,
    ) -> MongoResult<Reply> {
        let _ = self.counter(session)?;
        let mut cursor = self
            .db
            .collection::<Document>("forum_messages")
            .find(doc! {"_id": {
                "$gte": self.forum_message_key(&thread.id, 1),
                "$lte": self.forum_message_key(&thread.id, i64::MAX)
            }})
            .sort(doc! {"_id": 1})
            .limit(DETAIL_MESSAGES)
            .session(&mut *session)
            .run()?;
        let mut messages = Vec::new();
        let mut previous = 0_i64;
        while let Some(row) = cursor.next(session) {
            let row = row?;
            let seq = row
                .get_document("_id")
                .map_err(|_| corrupt())?
                .get_i64("seq")
                .map_err(|_| corrupt())?;
            if previous != 0 && seq <= previous {
                return Err(corrupt());
            }
            previous = seq;
            let message = self.parse_message(&row, &thread.id, seq, seq == thread.starter_seq)?;
            messages.push(self.message_value(&message)?);
        }
        if messages.is_empty() {
            return Err(corrupt());
        }
        let starter = self.starter(session, thread)?;
        if messages[0]["id"].as_str() != Some(starter.id.as_str()) {
            return Err(corrupt());
        }
        Ok(Ok(json!({
            "ok": true,
            "thread": self.thread_value(thread)?,
            "messages": messages
        })))
    }

    pub(super) fn forum_reply(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        mut thread: ThreadRow,
        request: ReplyRequest<'_>,
    ) -> MongoResult<Reply> {
        if !valid_thread_id(request.thread)
            || !super::valid_id(request.nonce)
            || !valid_content(request.content)
        {
            return Ok(Err(Failure::Invalid));
        }
        let hash = reply_hash(request.thread, request.content)?;
        let nonce_key = self.nonce_key("reply", request.thread, access.member, request.nonce);
        let seen = self.counter(session)?;
        if let Some((stored_hash, _stored, mut response)) =
            self.read_receipt(session, nonce_key.clone())?
        {
            Self::verify_receipt_shape(&response, &["thread", "message"])?;
            if stored_hash != hash {
                return Ok(Err(Failure::Conflict));
            }
            normalize_replayed_thread(&mut response, &thread, true)?;
            if response["thread"]["id"].as_str() != Some(request.thread)
                || response["message"]["authorId"].as_str() != Some(access.member)
            {
                return Err(corrupt());
            }
            let message_id = response["message"]["id"].as_str().ok_or_else(corrupt)?;
            let seq = message_id
                .strip_prefix("fmsg-")
                .and_then(|digits| digits.parse::<i64>().ok())
                .filter(|seq| *seq > 0)
                .ok_or_else(corrupt)?;
            let message = self.load_forum_message(session, &thread, seq)?;
            if message.starter
                || message.author != access.member
                || message.content != request.content
                || response["thread"]["id"].as_str() != Some(request.thread)
                || response["thread"]["channelId"].as_str() != Some(thread.channel.as_str())
                || response["thread"]["visibility"].as_str() != Some(thread.visibility.as_str())
                || response["message"]["id"].as_str() != Some(message.id.as_str())
                || response["message"]["authorId"].as_str() != Some(access.member)
                || response["message"]["content"].as_str() != Some(request.content)
            {
                return Err(corrupt());
            }
            return Ok(Ok(with_replay(response, true)?));
        }
        if thread.locked || thread.archived && !thread.text {
            return Ok(Err(Failure::Denied));
        }
        if thread.archived {
            if !self.can_reopen(session, access, &thread)? {
                return Ok(Err(Failure::TooMany));
            }
            thread.archived = false;
        }
        // Compare against the real clock. `activity_at` can be ahead of it, and
        // would make this member's earlier writes look older than they are.
        let clock = DateTime::now();
        if let Some(limit) = self.forum_write_limited(session, access, entry, clock)? {
            return Ok(Err(Failure::RateLimited(limit)));
        }
        let author = (access.member, access.generation);
        if let Some(refusal) = self.automod(session, author, &entry.id, &[request.content])? {
            return Ok(Err(refusal));
        }
        let seq = forum_numbers::next(seen, clock)?;
        let previous_revision = thread.revision;
        let now = DateTime::from_millis(
            clock
                .timestamp_millis()
                .max(thread.activity_at.timestamp_millis()),
        );
        thread.activity_order = seq;
        thread.activity_at = now;
        thread.restart(now);
        thread.revision = thread.revision.checked_add(1).ok_or_else(corrupt)?;
        let message = MessageRow {
            id: format!("fmsg-{seq}"),
            author: access.member.to_owned(),
            content: request.content.to_owned(),
            created_at: now,
            starter: false,
        };
        let summary = self.thread_value(&thread)?;
        let message_value = self.message_value(&message)?;
        let core = json!({"ok": true, "thread": summary, "message": message_value});
        self.advance(session, seen, doc! {"next": seq - seen})?;
        changed(
            self.db
                .collection::<Document>("forum_threads")
                .replace_one(
                    doc! {
                        "_id": self.thread_key(&thread.id),
                        "revision": previous_revision
                    },
                    self.thread_doc(&thread),
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.db
            .collection::<Document>("forum_messages")
            .insert_one(doc! {
                "_id": self.forum_message_key(&thread.id, seq),
                "author": &message.author,
                "content": &message.content,
                "createdAt": now,
                "starter": false
            })
            .session(&mut *session)
            .run()?;
        self.write_nonce(session, nonce_key, &hash, &core)?;
        self.add_mentioned(session, access, entry, &thread, request.content, clock)?;
        let mut audit_id = self.forum_key();
        audit_id.insert("event", REPLY_CREATED);
        audit_id.insert("thread", &thread.id);
        audit_id.insert("message", &message.id);
        self.write_audit_outbox(
            session,
            audit_id,
            REPLY_CREATED,
            seq,
            access.member,
            access.generation,
            &entry.id,
            &thread.id,
            doc! {"messageId": &message.id, "visibility": thread.visibility.as_str()},
            clock,
            now,
        )?;
        Ok(Ok(with_replay(core, false)?))
    }

    pub(super) fn forum_update(
        &self,
        session: &mut ClientSession,
        access: &Access<'_>,
        entry: &Channel,
        mut thread: ThreadRow,
        request: UpdateRequest<'_>,
    ) -> MongoResult<Reply> {
        if !valid_thread_id(request.thread)
            || !super::valid_id(request.nonce)
            || (request.pinned.is_none()
                && request.locked.is_none()
                && request.archived.is_none()
                && request.invitable.is_none()
                && request.auto_archive.is_none())
        {
            return Ok(Err(Failure::Invalid));
        }
        if request.invitable.is_some() && thread.invitable.is_none()
            || request
                .auto_archive
                .is_some_and(|minutes| !thread.text || !thread_archive::valid(minutes))
        {
            return Ok(Err(Failure::Invalid));
        }
        let mut manages = false;
        if thread.text {
            if request.pinned.is_some() {
                return Ok(Err(Failure::Invalid));
            }
            manages = text_threads::may_manage(access, entry)?;
            let moderates = request.locked.is_some() || request.invitable.is_some();
            if !manages && (moderates || thread.author != access.member) {
                return Ok(Err(Failure::Denied));
            }
        }
        let hash = update_hash(
            request.thread,
            request.pinned,
            request.locked,
            request.archived,
            request.invitable,
            request.auto_archive,
        )?;
        let nonce_key = self.nonce_key("update", request.thread, access.member, request.nonce);
        let seen = self.counter(session)?;
        if let Some((stored_hash, _stored, mut response)) =
            self.read_receipt(session, nonce_key.clone())?
        {
            Self::verify_receipt_shape(&response, &["thread"])?;
            if stored_hash != hash {
                return Ok(Err(Failure::Conflict));
            }
            let stored_id = response["thread"]["id"].as_str().ok_or_else(corrupt)?;
            if stored_id != request.thread {
                return Err(corrupt());
            }
            let stored_thread = self.load_thread(session, stored_id)?.ok_or_else(corrupt)?;
            normalize_replayed_thread(&mut response, &stored_thread, true)?;
            if response["thread"]["channelId"].as_str() != Some(stored_thread.channel.as_str())
                || response["thread"]["visibility"].as_str()
                    != Some(stored_thread.visibility.as_str())
                || request
                    .pinned
                    .is_some_and(|value| response["thread"]["pinned"].as_bool() != Some(value))
                || request
                    .locked
                    .is_some_and(|value| response["thread"]["locked"].as_bool() != Some(value))
                || request
                    .archived
                    .is_some_and(|value| response["thread"]["archived"].as_bool() != Some(value))
                || request
                    .invitable
                    .is_some_and(|value| response["thread"]["invitable"].as_bool() != Some(value))
                || request
                    .auto_archive
                    .is_some_and(|value| response["thread"]["autoArchive"].as_i64() != Some(value))
            {
                return Err(corrupt());
            }
            return Ok(Ok(with_replay(response, true)?));
        }

        if request.auto_archive.is_some() && !self.archives_threads(session)? {
            return Ok(Err(Failure::Invalid));
        }
        let previous_revision = thread.revision;
        if thread.text && thread.locked && !manages {
            return Ok(Err(Failure::Denied));
        }
        if thread.text
            && thread.archived
            && request.archived == Some(false)
            && !self.can_reopen(session, access, &thread)?
        {
            return Ok(Err(Failure::TooMany));
        }
        if thread.text && !manages {
            let now = DateTime::now();
            if let Some(limit) = self.changes_limited(session, &entry.id, access.member, now)? {
                return Ok(Err(Failure::RateLimited(limit)));
            }
            self.count_change(session, &entry.id, access.member, now)?;
        }
        let before = [thread.pinned, thread.locked, thread.archived];
        if let Some(pinned) = request.pinned {
            thread.pinned = pinned;
        }
        if let Some(locked) = request.locked {
            thread.locked = locked;
        }
        if let Some(archived) = request.archived {
            thread.archived = archived;
        }
        let invited = thread.invitable;
        thread.invitable = request.invitable.or(thread.invitable);
        thread.revision = thread.revision.checked_add(1).ok_or_else(corrupt)?;
        let order = seen.checked_add(1).ok_or_else(corrupt)?;
        let clock = DateTime::now();
        let now = DateTime::from_millis(
            clock
                .timestamp_millis()
                .max(thread.activity_at.timestamp_millis()),
        );
        let old_minutes = thread.auto_archive.map(|auto| auto.minutes);
        let minutes = request.auto_archive.or(old_minutes);
        if minutes != old_minutes || before[2] && !thread.archived {
            thread.auto_archive = minutes.map(|minutes| AutoArchive::after(minutes, now));
        }
        let summary = self.thread_value(&thread)?;
        let core = json!({"ok": true, "thread": summary});
        self.advance(session, seen, doc! {"next": 1_i64})?;
        changed(
            self.db
                .collection::<Document>("forum_threads")
                .replace_one(
                    doc! {
                        "_id": self.thread_key(&thread.id),
                        "revision": previous_revision
                    },
                    self.thread_doc(&thread),
                )
                .session(&mut *session)
                .run()?,
        )?;
        self.write_nonce(session, nonce_key, &hash, &core)?;
        let mut audit_id = self.forum_key();
        audit_id.insert("event", THREAD_UPDATED);
        audit_id.insert("thread", &thread.id);
        audit_id.insert("revision", thread.revision);
        let mut detail = doc! {
            "pinned": thread.pinned,
            "locked": thread.locked,
            "archived": thread.archived,
            "visibility": thread.visibility.as_str()
        };
        if let Some(invitable) = thread.invitable {
            detail.insert("invitable", invitable);
        }
        detail.extend(
            thread
                .auto_archive
                .map_or_else(Document::new, AutoArchive::fields),
        );
        self.write_audit_outbox(
            session,
            audit_id,
            THREAD_UPDATED,
            order,
            access.member,
            access.generation,
            &entry.id,
            &thread.id,
            detail,
            clock,
            now,
        )?;
        let after = [thread.pinned, thread.locked, thread.archived];
        let mut changes = ["pinned", "locked", "archived"]
            .into_iter()
            .zip(before.into_iter().zip(after))
            .filter(|(_, (old, new))| old != new)
            .map(|(key, (old, new))| audit_log::Change::new(key, Some(old), Some(new)))
            .collect::<Vec<_>>();
        if minutes != old_minutes {
            let change = audit_log::Change::new("auto_archive_duration", old_minutes, minutes);
            changes.push(change);
        }
        if thread.invitable.is_some() {
            if thread.invitable != invited {
                changes.push(audit_log::Change::new(
                    "invitable",
                    invited,
                    thread.invitable,
                ));
            }
            if manages && thread.author != access.member {
                let place = (entry.id.as_str(), thread.id.as_str());
                self.log_private(session, access.member, place, changes)?;
            }
        } else if !changes.is_empty() {
            let entry = audit_log::Entry {
                action: audit_log::Action::ThreadUpdate,
                actor: Some(access.member),
                target: Some(&thread.id),
                channel: Some(&entry.id),
                reason: None,
                count: None,
                changes,
            };
            self.log(session, entry)?;
        }
        Ok(Ok(with_replay(core, false)?))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn legacy_cursor(
        pinned: bool,
        order: i64,
        channel: &str,
        sort: Sort,
        tag: Option<&str>,
        thread: &str,
    ) -> String {
        let mut payload = vec![u8::from(pinned)];
        payload.extend_from_slice(&u64::try_from(order).unwrap().to_be_bytes());
        payload.push(u8::try_from(channel.len()).unwrap());
        payload.extend_from_slice(channel.as_bytes());
        payload.push(sort.code());
        let tag = tag.unwrap_or("").as_bytes();
        payload.push(u8::try_from(tag.len()).unwrap());
        payload.extend_from_slice(tag);
        payload.push(u8::try_from(thread.len()).unwrap());
        payload.extend_from_slice(thread.as_bytes());
        format!("vfc1.{}", hex::encode(payload))
    }

    #[test]
    fn host_local_identifiers_are_bounded_and_never_snowflakes() {
        assert!(valid_thread_id("thread-1"));
        assert!(valid_thread_id("thread-9223372036854775807"));
        assert!(valid_message_id("fmsg-1"));
        for bad in [
            "",
            "thread-0",
            "thread-01",
            "thread-9223372036854775808",
            "thread--1",
            "thread-1a",
            "123456789012345678",
            "fmsg-1",
        ] {
            assert!(!valid_thread_id(bad), "accepted {bad}");
        }
        for bad in [
            "",
            "fmsg-0",
            "fmsg-01",
            "fmsg-9223372036854775808",
            "thread-1",
        ] {
            assert!(!valid_message_id(bad), "accepted {bad}");
        }
        assert!(!valid_message_id(&format!("fmsg-{}", "9".repeat(20))));
    }

    #[test]
    fn title_bounds_control_characters_and_bidi() {
        assert!(valid_title("A question"));
        assert!(valid_title(&"x".repeat(100)));
        assert!(!valid_title(&"x".repeat(101)));
        assert!(!valid_title(" \t\n "));
        for bad in ["a\u{0}b", "a\nb", "a\u{202e}b", "a\u{2066}b", "a\u{2028}b"] {
            assert!(!valid_title(bad), "accepted {bad:?}");
        }
    }

    #[test]
    fn cursors_round_trip_and_bind_the_query() {
        let cursor = Cursor {
            pinned: true,
            archived: true,
            visibility: Visibility::Private,
            order: 42,
            channel: "help".into(),
            sort: Sort::Latest,
            tag: Some("bug".into()),
            thread: "thread-7".into(),
        };
        let encoded = encode_cursor(&cursor).unwrap();
        assert!(encoded.starts_with("vfc1."));
        assert_eq!(decode_cursor(&encoded), Some(cursor.clone()));
        assert_eq!(
            decode_cursor_for(
                &encoded,
                "help",
                Sort::Latest,
                Some("bug"),
                true,
                Visibility::Private,
            ),
            Some(cursor.clone())
        );
        assert!(decode_cursor_for(
            &encoded,
            "other",
            Sort::Latest,
            Some("bug"),
            true,
            Visibility::Private,
        )
        .is_none());
        assert!(decode_cursor_for(
            &encoded,
            "help",
            Sort::Created,
            Some("bug"),
            true,
            Visibility::Private,
        )
        .is_none());
        assert!(decode_cursor_for(
            &encoded,
            "help",
            Sort::Latest,
            None,
            true,
            Visibility::Private,
        )
        .is_none());
        assert!(decode_cursor_for(
            &encoded,
            "help",
            Sort::Latest,
            Some("bug"),
            false,
            Visibility::Private,
        )
        .is_none());
        assert!(decode_cursor_for(
            &encoded,
            "help",
            Sort::Latest,
            Some("bug"),
            true,
            Visibility::Public,
        )
        .is_none());
        assert!(decode_cursor(&encoded.replace("vfc1.", "VFC1.")).is_none());
        assert!(decode_cursor(&encoded.to_uppercase()).is_none());
        assert!(decode_cursor("vfc1.").is_none());
        assert!(decode_cursor("vfc1.00").is_none());
        let invalid = Cursor {
            order: 0,
            ..cursor.clone()
        };
        assert!(encode_cursor(&invalid).is_none());
        let public = Cursor {
            visibility: Visibility::Public,
            ..cursor
        };
        let public_encoded = encode_cursor(&public).unwrap();
        assert_eq!(public_encoded.len(), encoded.len());
        assert_ne!(public_encoded, encoded);
        assert_eq!(decode_cursor(&public_encoded), Some(public));
        let flags_offset = "vfc1.".len() + 2; // prefix, then the pinned byte
        let mut tampered = public_encoded.into_bytes();
        let flags = u8::from_str_radix(
            std::str::from_utf8(&tampered[flags_offset..flags_offset + 2]).unwrap(),
            16,
        )
        .unwrap();
        tampered[flags_offset..flags_offset + 2]
            .copy_from_slice(format!("{:02x}", flags | 0x04).as_bytes());
        assert!(decode_cursor(std::str::from_utf8(&tampered).unwrap()).is_none());
        let ambiguous_channel = "a".repeat(98);
        let ambiguous = legacy_cursor(false, 1, &ambiguous_channel, Sort::Latest, None, "thread-1");
        assert_eq!(
            decode_cursor_for(
                &ambiguous,
                &ambiguous_channel,
                Sort::Latest,
                None,
                false,
                Visibility::Public,
            )
            .map(|cursor| cursor.channel),
            Some(ambiguous_channel.clone())
        );
        assert!(decode_cursor_for(
            &ambiguous,
            &ambiguous_channel,
            Sort::Latest,
            None,
            true,
            Visibility::Public,
        )
        .is_none());
        assert!(decode_cursor_for(
            &ambiguous,
            &ambiguous_channel,
            Sort::Latest,
            None,
            false,
            Visibility::Private,
        )
        .is_none());
        let legacy = legacy_cursor(true, 42, "help", Sort::Latest, Some("bug"), "thread-7");
        let legacy_value = Cursor {
            pinned: true,
            archived: false,
            visibility: Visibility::Public,
            order: 42,
            channel: "help".into(),
            sort: Sort::Latest,
            tag: Some("bug".into()),
            thread: "thread-7".into(),
        };
        assert_eq!(decode_cursor(&legacy), Some(legacy_value.clone()));
        assert_eq!(
            decode_cursor_for(
                &legacy,
                "help",
                Sort::Latest,
                Some("bug"),
                false,
                Visibility::Public,
            ),
            Some(legacy_value.clone())
        );
        assert!(decode_cursor_for(
            &legacy,
            "help",
            Sort::Latest,
            Some("bug"),
            true,
            Visibility::Public,
        )
        .is_none());
        assert!(decode_cursor_for(
            &legacy,
            "help",
            Sort::Latest,
            Some("bug"),
            false,
            Visibility::Private,
        )
        .is_none());
        assert!(decode_cursor(&(legacy.clone() + "00")).is_none());
        assert_eq!(Visibility::parse(None), Some(Visibility::Public));
        assert_eq!(
            Visibility::parse(Some("private")),
            Some(Visibility::Private)
        );
        assert!(Visibility::parse(Some("secret")).is_none());
        assert_eq!(Sort::parse(None), Some(Sort::Latest));
        assert_eq!(Sort::parse(Some("created")), Some(Sort::Created));
        assert!(Sort::parse(Some("oldest")).is_none());
    }

    #[test]
    fn keyset_moves_strictly_after_pinned_and_unpinned_rows() {
        let pinned = Cursor {
            pinned: true,
            archived: false,
            visibility: Visibility::Public,
            order: 7,
            channel: "help".into(),
            sort: Sort::Latest,
            tag: None,
            thread: "thread-2".into(),
        };
        assert_eq!(
            keyset(&pinned, Sort::Latest),
            doc! { "$or": [
                { "pinned": true, "$or": [
                    { "activityOrder": { "$lt": 7_i64 } },
                    { "activityOrder": 7_i64, "_id.thread": { "$lt": "thread-2" } }
                ]},
                { "pinned": false }
            ]}
        );
        let unpinned = Cursor {
            pinned: false,
            sort: Sort::Created,
            ..pinned
        };
        assert_eq!(
            keyset(&unpinned, Sort::Created),
            doc! {
                "pinned": false,
                "$or": [
                    { "createdOrder": { "$lt": 7_i64 } },
                    { "createdOrder": 7_i64, "_id.thread": { "$lt": "thread-2" } }
                ]
            }
        );
    }

    #[test]
    fn requested_tags_are_unique_and_canonicalized_as_a_set() {
        assert!(basic_tags_valid(&["bug".into(), "help".into()]));
        assert!(!basic_tags_valid(&["bug".into(), "bug".into()]));
        assert!(!basic_tags_valid(&["bad id".into()]));
        assert!(!basic_tags_valid(&vec!["tag".to_owned(); 21]));
        assert_eq!(
            canonical_tags(&["help".into(), "bug".into()]),
            vec!["bug".to_owned(), "help".to_owned()]
        );
    }
}
