//! One function for each collection, in alphabetical order. Each is named in
//! the table in schema.rs.
use super::{
    Answer, Change, Consent, Details, ForumMessage, ForumWrite, Hash, Invited, Message,
    MessageReceipt, Origin, Owner, Person, Shown, State, Survey, Thread, Transfer, Upload,
    UploadReceipt,
};
use crate::{
    rows,
    worker::{
        attachment, chat, corrupt,
        forum::{self, Visibility, POST_CREATED, REPLY_CREATED, THREAD_UPDATED},
        invites, pairwise, valid_id, MAX_GENERATION,
    },
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::admission::{InviteDigest, Member, Membership, MAX_INVITE_MS};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

const UNKNOWN_EVENT: &str = "events that this version does not know";

fn text<'a>(row: &'a Document, field: &str) -> MongoResult<&'a str> {
    row.get_str(field).map_err(|_| corrupt())
}

fn number(row: &Document, field: &str) -> MongoResult<i64> {
    row.get_i64(field).map_err(|_| corrupt())
}

fn time(row: &Document, field: &str) -> MongoResult<DateTime> {
    let time = *row.get_datetime(field).map_err(|_| corrupt())?;
    chat::timestamp(time)?;
    Ok(time)
}

fn id(row: &Document) -> MongoResult<&Document> {
    row.get_document("_id").map_err(|_| corrupt())
}

fn flag(row: &Document, field: &str) -> MongoResult<bool> {
    row.get_bool(field).map_err(|_| corrupt())
}

fn state(row: &Document) -> MongoResult<State> {
    Ok(State {
        pinned: flag(row, "pinned")?,
        locked: flag(row, "locked")?,
        archived: flag(row, "archived")?,
    })
}

/// A hash of a part of a forum receipt. Its fields can be in any order.
fn facts(value: Value) -> MongoResult<Hash> {
    let Value::Object(fields) = value else {
        return Err(corrupt());
    };
    let sorted: BTreeMap<_, _> = fields.into_iter().collect();
    let bytes = serde_json::to_vec(&sorted).map_err(|_| corrupt())?;
    Ok(Sha256::digest(bytes).into())
}

/// A thread as a forum receipt describes it: what never changes about it, and
/// its state after the write.
fn thread_facts(thread: &Value) -> MongoResult<(Hash, State)> {
    let mut thread = thread.as_object().ok_or_else(corrupt)?.clone();
    let mut flag = |name| {
        let value = thread.remove(name).and_then(|value| value.as_bool());
        value.ok_or_else(corrupt)
    };
    let state = State {
        pinned: flag("pinned")?,
        locked: flag("locked")?,
        archived: flag("archived")?,
    };
    thread.remove("activityAt").ok_or_else(corrupt)?;
    // Receipts from before private threads do not name a visibility.
    thread
        .entry("visibility")
        .or_insert_with(|| json!(Visibility::Public.as_str()));
    Ok((facts(Value::Object(thread))?, state))
}

fn require(valid: bool) -> MongoResult<()> {
    if valid {
        Ok(())
    } else {
        Err(corrupt())
    }
}

/// The key must have exactly these fields, in this order.
fn exact(row: &Document, key: &Document) -> MongoResult<()> {
    require(id(row)?.iter().eq(key.iter()))
}

fn hash(value: &str) -> MongoResult<Hash> {
    require(attachment::digest_text(value))?;
    let mut hash = Hash::default();
    hex::decode_to_slice(value, &mut hash).map_err(|_| corrupt())?;
    Ok(hash)
}

/// The number in a forum ID such as `thread-12`.
fn local(value: &str, prefix: &str) -> MongoResult<i64> {
    let number = value
        .strip_prefix(prefix)
        .and_then(|digits| digits.parse::<i64>().ok())
        .ok_or_else(corrupt)?;
    require(number > 0 && value == format!("{prefix}{number}"))?;
    Ok(number)
}

pub(in crate::worker) fn attachment_nonces(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (author, nonce) = (text(id(row)?, "member")?, text(id(row)?, "nonce")?);
    let key = survey.key(&[("member", author.into()), ("nonce", nonce.into())]);
    exact(row, &key)?;
    require(pairwise(author) && valid_id(nonce))?;
    let (file, hash) = attachment::nonce_receipt(row)?;
    survey.upload_receipts.push(UploadReceipt {
        author: author.to_owned(),
        nonce: nonce.to_owned(),
        file,
        hash,
    });
    Ok(())
}

pub(in crate::worker) fn attachments(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let file = text(id(row)?, "attachment")?;
    exact(row, &survey.key(&[("attachment", file.into())]))?;
    let (author, nonce) = (text(row, "author")?, text(row, "nonce")?);
    let channel = text(row, "channel")?;
    let details = Details {
        filename: text(row, "filename")?.to_owned(),
        content_type: text(row, "contentType")?.to_owned(),
        size: number(row, "size")?,
        sha256: text(row, "sha256")?.to_owned(),
    };
    let created_at = time(row, "createdAt")?;
    require(
        row.len() == 11
            && attachment::attachment_id(file)
            && pairwise(author)
            && valid_id(nonce)
            && valid_id(channel)
            && attachment::valid_text(&details.filename, attachment::MAX_FILENAME)
            && attachment::valid_text(&details.content_type, attachment::MAX_CONTENT_TYPE)
            && attachment::digest_text(&details.sha256)
            && (1..=attachment::MAX_BYTES as i64).contains(&details.size),
    )?;
    let in_file = row.contains_key("storage");
    let named_by_content = file.strip_prefix("att-") == Some(details.sha256.as_str());
    let mut upload = Upload {
        author: survey.name(author),
        nonce: nonce.to_owned(),
        channel: channel.to_owned(),
        details,
        in_file,
        named_by_content,
        revoked: flag(row, "revoked")?,
        created_at,
        requests: None,
    };
    // Also if nobody has posted there yet.
    survey.name(channel);
    survey.upload_or_thread(created_at);
    if in_file {
        // The file itself is read later.
        require(text(row, "storage")? == attachment::OBJECT_STORAGE)?;
    } else {
        let data = text(row, "data")?;
        let bytes = STANDARD.decode(data).map_err(|_| corrupt())?;
        if bytes.len() as i64 == upload.details.size
            && hex::encode(Sha256::digest(&bytes)) == upload.details.sha256
        {
            upload.requests = Some(upload.requests(data)?);
        } else {
            survey.problem("attachments", "files whose content changed");
        }
    }
    survey.uploads.insert(file.to_owned(), upload);
    Ok(())
}

pub(in crate::worker) fn audit(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (key, scope) = (id(row)?, survey.layout.scope);
    match text(row, "event")? {
        event @ ("joined" | "left" | "kicked") => {
            let member = text(key.get_document("member").map_err(|_| corrupt())?, "member")?;
            let generation = number(key, "generation")?;
            let key = rows::member_key(Member { scope, id: member });
            exact(row, &doc! { "member": key, "generation": generation })?;
            require(row.len() == 2 && pairwise(member) && generation > 0)?;
            let change = match event {
                "joined" => Change::Joined,
                "left" => Change::Left,
                _ => Change::Kicked,
            };
            let member = survey.name(member);
            survey.changes.insert((member, generation), change);
        }
        "ownership_transferred" => {
            let revision = number(key, "revision")?;
            exact(
                row,
                &doc! { "scope": rows::key(scope), "revision": revision },
            )?;
            let (from, to) = (text(row, "from")?, text(row, "to")?);
            let from_generation = number(row, "fromGeneration")?;
            let to_generation = number(row, "toGeneration")?;
            require(
                row.len() == 6
                    && revision > 0
                    && pairwise(from)
                    && pairwise(to)
                    && from_generation > 0
                    && to_generation > 0,
            )?;
            let transfer = Transfer {
                from: (survey.name(from), from_generation),
                to: (survey.name(to), to_generation),
            };
            survey.transfers.insert(revision, transfer);
        }
        "ownership_transfer_receipt" => {
            let receipt = rows::transfer_receipt(scope, text(key, "request")?, row);
            let receipt = receipt.map_err(Error::custom)?;
            let transfer = Transfer {
                from: (survey.name(&receipt.actor), receipt.actor_generation),
                to: (survey.name(&receipt.target), receipt.target_generation),
            };
            let made = receipt.expected_revision + 1;
            survey.transfer_receipts.push((made, transfer));
        }
        "roles" => {
            let revision = number(key, "revision")?;
            let key = survey.key(&[("event", "roles".into()), ("revision", revision.into())]);
            exact(row, &key)?;
            require(row.len() == 2 && revision > 0)?;
            survey.role_changes.insert(revision);
        }
        "timeout_applied" => {
            let request = text(key, "request")?;
            let receipt = rows::timeout_receipt(scope, request, row).map_err(Error::custom)?;
            survey.timeout_receipts.insert(request.to_owned(), receipt);
        }
        "member_kicked" => {
            let receipt = rows::kick_receipt(scope, text(key, "request")?, row);
            survey.kicks.push(receipt.map_err(Error::custom)?);
        }
        event @ (invites::CREATED | invites::REVOKED) => invite_event(survey, row, event)?,
        event @ (POST_CREATED | REPLY_CREATED | THREAD_UPDATED) => {
            let (write, origin) = forum_write(survey, row, event, None)?;
            survey.audited.insert(write, origin);
        }
        _ => survey.problem("audit", UNKNOWN_EVENT),
    }
    Ok(())
}

fn invite_event(survey: &mut Survey<'_>, row: &Document, event: &str) -> MongoResult<()> {
    let request = text(id(row)?, "request")?;
    let key = survey.key(&[("event", event.into()), ("request", request.into())]);
    exact(row, &key)?;
    let (actor, generation) = (text(row, "actor")?, number(row, "actorGeneration")?);
    let created = time(row, "createdAt")?.timestamp_millis();
    let invite = text(row, "invite")?.to_owned();
    require(valid_id(request) && pairwise(actor) && generation > 0)?;
    if event == invites::REVOKED {
        // An invite that an operator made by hand has no inviter.
        let inviter = row.get("inviter").ok_or_else(corrupt)?;
        let made = *inviter != Bson::Null;
        require(
            row.len() == 7
                && rows::valid_invite_id(&invite)
                && (!made || inviter.as_str().is_some_and(pairwise)),
        )?;
        survey.invites_revoked.insert(invite, made);
        return Ok(());
    }
    let max_age = number(row, "maxAge")?;
    let max_uses = row.get_i32("maxUses").map_err(|_| corrupt())?;
    require(
        row.len() == 8
            && invite == invites::requested_id(survey.layout.scope, request)
            && (invites::MIN_AGE_SECONDS..=MAX_INVITE_MS / 1_000).contains(&max_age)
            && (1..=rows::MAX_INVITE_USES).contains(&max_uses),
    )?;
    let invited = Invited {
        inviter: survey.name(actor),
        max_uses,
        created,
        expires: created + max_age * 1_000,
    };
    survey.invites_created.insert(invite, (invited, generation));
    Ok(())
}

/// What an audit row, or an outbox row with an order, says about a forum write.
fn forum_write(
    survey: &mut Survey<'_>,
    row: &Document,
    event: &str,
    order: Option<i64>,
) -> MongoResult<(ForumWrite, Origin)> {
    let key = id(row)?;
    let name = text(key, "thread")?;
    let thread = local(name, "thread-")?;
    let mut fields = vec![("event", event.into()), ("thread", name.into())];
    let mut after = None;
    // The write, its fields and the order it must have.
    let (write, details, place) = match event {
        POST_CREATED => {
            // One write takes a number for the thread and the next for its text.
            require(text(row, "starterId")? == format!("fmsg-{}", thread.saturating_add(1)))?;
            (ForumWrite::Post { thread }, 1, Some(thread))
        }
        REPLY_CREATED => {
            let name = text(key, "message")?;
            let message = local(name, "fmsg-")?;
            require(text(row, "messageId")? == name)?;
            fields.push(("message", name.into()));
            (ForumWrite::Reply { thread, message }, 1, Some(message))
        }
        _ => {
            let revision = number(key, "revision")?;
            fields.push(("revision", revision.into()));
            after = Some(state(row)?);
            (ForumWrite::Update { thread, revision }, 3, None)
        }
    };
    exact(row, &survey.key(&fields))?;
    time(row, "createdAt")?;
    let (actor, channel) = (text(row, "actor")?, text(row, "channel")?);
    let actor_generation = number(row, "actorGeneration")?;
    // Rows from before private threads do not name a visibility.
    let visibility = row.contains_key("visibility");
    let private = visibility
        && match Visibility::parse_exact(text(row, "visibility")?) {
            Some(visibility) => visibility == Visibility::Private,
            None => return Err(corrupt()),
        };
    require(
        row.len() == 7 + details + usize::from(visibility) + usize::from(order.is_some())
            && (order.is_none() || place.is_none() || order == place)
            && text(row, "thread")? == name
            && pairwise(actor)
            && valid_id(channel)
            && actor_generation > 0,
    )?;
    let origin = Origin {
        actor: survey.name(actor),
        actor_generation,
        channel: survey.name(channel),
        private,
        state: after,
    };
    Ok((write, origin))
}

pub(in crate::worker) fn channel_tombstones(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let channel = text(id(row)?, "channel")?;
    exact(
        row,
        &rows::channel_tombstone_key(survey.layout.scope, channel),
    )?;
    let revision = number(row, "revision")?;
    require(row.len() == 2 && valid_id(channel) && revision >= 0)?;
    let channel = survey.name(channel);
    survey.removed.insert(channel, revision);
    Ok(())
}

pub(in crate::worker) fn chat_counters(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    exact(row, &rows::key(survey.layout.scope))?;
    survey.counter = Some(chat::counter_values(row)?.0);
    Ok(())
}

pub(in crate::worker) fn community_settings(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    rows::settings(survey.layout.scope, row).map_err(Error::custom)?;
    survey.settings = true;
    Ok(())
}

pub(in crate::worker) fn forum_messages(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (thread, seq) = (text(id(row)?, "thread")?, number(id(row)?, "seq")?);
    let starter = row.get_bool("starter").map_err(|_| corrupt())?;
    let message = survey.layout.parse_message(row, thread, seq, starter)?;
    let facts = facts(survey.layout.message_value(&message)?)?;
    let author = survey.name(&message.author);
    survey.forum_messages.push(ForumMessage {
        thread: local(thread, "thread-")?,
        seq,
        author,
        created_at: message.created_at,
        starter,
        facts,
    });
    Ok(())
}

pub(in crate::worker) fn forum_nonces(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let key = id(row)?;
    let (operation, target) = (text(key, "operation")?, text(key, "target")?);
    let (author, nonce) = (text(key, "author")?, text(key, "nonce")?);
    let expected = survey.key(&[
        ("operation", operation.into()),
        ("target", target.into()),
        ("author", author.into()),
        ("nonce", nonce.into()),
    ]);
    exact(row, &expected)?;
    require(pairwise(author) && valid_id(nonce))?;
    let (hash, _, response) = forum::parse_receipt(row)?;
    let answer = |part: &str, field: &str| response[part][field].as_str().ok_or_else(corrupt);
    let name = answer("thread", "id")?;
    let thread = local(name, "thread-")?;
    let (described, state) = thread_facts(&response["thread"])?;
    // The hashes of the requests that have this answer.
    let requests = match operation {
        "post" => {
            forum::verify_receipt_shape(&response, &["thread", "starter"])?;
            require(
                answer("thread", "channelId")? == target
                    && answer("starter", "authorId")? == author,
            )?;
            let tags = &response["thread"]["tags"];
            let tags: Vec<String> = serde_json::from_value(tags.clone()).map_err(|_| corrupt())?;
            let (content, title) = (answer("starter", "content")?, answer("thread", "title")?);
            let hashed = |visibility| forum::post_hash(target, content, &tags, title, visibility);
            answered(survey, ForumWrite::Post { thread }, &response["starter"])?;
            match response["thread"]["visibility"].as_str() {
                Some("private") => vec![hashed(Some(Visibility::Private))?],
                _ => vec![hashed(Some(Visibility::Public))?, hashed(None)?],
            }
        }
        "reply" => {
            forum::verify_receipt_shape(&response, &["thread", "message"])?;
            require(name == target && answer("message", "authorId")? == author)?;
            let message = local(answer("message", "id")?, "fmsg-")?;
            let write = ForumWrite::Reply { thread, message };
            answered(survey, write, &response["message"])?;
            vec![forum::reply_hash(target, answer("message", "content")?)?]
        }
        "update" => {
            forum::verify_receipt_shape(&response, &["thread"])?;
            require(name == target)?;
            let author = survey.name(author);
            let update = (thread, author, state);
            *survey.updates_answered.entry(update).or_default() += 1;
            // The answer has all three values, and the request at least one.
            let hashed = |sent: u8| {
                let value = |bit, value| (sent & bit != 0).then_some(value);
                forum::update_hash(
                    name,
                    value(1, state.pinned),
                    value(2, state.locked),
                    value(4, state.archived),
                )
            };
            (1..8).map(hashed).collect::<MongoResult<_>>()?
        }
        _ => return Err(corrupt()),
    };
    survey.described.insert((thread, described));
    if !requests.contains(&hash) {
        survey.problem("forum_nonces", "receipts that differ from their request");
    }
    Ok(())
}

fn answered(survey: &mut Survey<'_>, write: ForumWrite, message: &Value) -> MongoResult<()> {
    let message = facts(message.clone())?;
    let answer = survey.answered.entry(write);
    answer.or_insert(Answer { count: 0, message }).count += 1;
    Ok(())
}

pub(in crate::worker) fn forum_threads(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let name = text(id(row)?, "thread")?;
    let row = survey.layout.parse_thread(row, name)?;
    let number = local(name, "thread-")?;
    require(row.created_order == number)?;
    let (facts, state) = thread_facts(&survey.layout.thread_value(&row)?)?;
    survey.upload_or_thread(row.created_at);
    let thread = Thread {
        channel: survey.name(&row.channel),
        author: survey.name(&row.author),
        starter: row.starter_seq,
        created_order: row.created_order,
        activity_order: row.activity_order,
        created_at: row.created_at,
        activity_at: row.activity_at,
        revision: row.revision,
        private: row.visibility == Visibility::Private,
        state,
        facts,
    };
    survey.threads.insert(number, thread);
    Ok(())
}

pub(in crate::worker) fn invites(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let digest = id(row)?
        .get_binary_generic("digest")
        .map_err(|_| corrupt())?;
    let digest = InviteDigest(digest.as_slice().try_into().map_err(|_| corrupt())?);
    exact(row, &rows::invite_key(survey.layout.scope, digest))?;
    rows::invite(survey.layout.scope, digest, row).map_err(Error::custom)?;
    let expires = number(row, "expires")?;
    let invite = match rows::invite_origin(row).map_err(Error::custom)? {
        None => (invites::operator_id(digest), None),
        Some(origin) => {
            let invited = Invited {
                inviter: survey.name(&origin.inviter),
                max_uses: origin.max_uses,
                created: origin.created,
                expires,
            };
            (origin.id, Some(invited))
        }
    };
    survey.invites.push(invite);
    Ok(())
}

pub(in crate::worker) fn member_timeouts(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let record = rows::timeout_from_row(survey.layout.scope, row).map_err(Error::custom)?;
    survey.timeouts.push(record);
    Ok(())
}

pub(in crate::worker) fn members(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let name = text(id(row)?, "member")?;
    let member = Member {
        scope: survey.layout.scope,
        id: name,
    };
    exact(row, &rows::member_key(member))?;
    let (active, generation) = match rows::membership(member, Some(row)).map_err(Error::custom)? {
        Membership::Active { generation, .. } => (true, generation),
        Membership::Inactive { generation, .. } => (false, generation),
    };
    require(pairwise(name) && generation <= MAX_GENERATION)?;
    let name = survey.name(name);
    survey.people.insert(name, Person { active, generation });
    Ok(())
}

pub(in crate::worker) fn messages(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    let message = survey.layout.message(row, channel, seq)?;
    let created_at = time(row, "createdAt")?;
    let day = chat::bucket(created_at);
    let bucket = row.get("bucket");
    require(valid_id(channel) && bucket.is_none_or(|bucket| *bucket == Bson::Int64(day)))?;
    let files: Vec<_> = message.attachments.iter().map(|f| f.id.as_str()).collect();
    let hash = hash(&chat::post_hash(&message.content, &files)?)?;
    let (author, channel) = (survey.name(&message.author_id), survey.name(channel));
    for file in message.attachments {
        survey.shown.push(Shown {
            file: file.id,
            author,
            channel,
            details: Details {
                filename: file.filename,
                content_type: file.content_type,
                size: file.size,
                sha256: file.sha256,
            },
        });
    }
    let last = survey.last_message.entry(channel).or_insert(created_at);
    *last = created_at.max(*last);
    let message = Message { author, hash, day };
    survey.messages.insert((channel, seq), message);
    Ok(())
}

pub(in crate::worker) fn nonces(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let key = id(row)?;
    let (channel, author) = (text(key, "channel")?, text(key, "author")?);
    let nonce = text(key, "nonce")?;
    let expected = survey.key(&[
        ("channel", channel.into()),
        ("author", author.into()),
        ("nonce", nonce.into()),
    ]);
    exact(row, &expected)?;
    let seq = number(row, "seq")?;
    require(
        seq > 0
            && valid_id(nonce)
            && (row.len() == 3
                || row.len() == 5
                    && text(row, "messageId")? == seq.to_string()
                    && row.get_i64("bucket").is_ok()),
    )?;
    let hash = hash(text(row, "hash")?)?;
    let receipt = MessageReceipt {
        channel: survey.name(channel),
        seq,
        author: survey.name(author),
        hash,
        day: row.get_i64("bucket").ok(),
    };
    survey.message_receipts.push(receipt);
    Ok(())
}

pub(in crate::worker) fn outbox(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    match text(row, "type")? {
        event @ (POST_CREATED | REPLY_CREATED | THREAD_UPDATED) => {
            let order = number(row, "order")?;
            require(order > 0)?;
            let (write, origin) = forum_write(survey, row, event, Some(order))?;
            survey.queued.insert(write, origin);
            survey.queued_order = survey.queued_order.max(order);
        }
        _ => survey.problem("outbox", UNKNOWN_EVENT),
    }
    Ok(())
}

pub(in crate::worker) fn ownership(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let owner = rows::ownership(survey.layout.scope, row).map_err(Error::custom)?;
    survey.owner = Some(Owner {
        member: survey.name(owner.member.id),
        generation: owner.generation,
        revision: owner.revision,
    });
    Ok(())
}

pub(in crate::worker) fn ownership_consents(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let scope = survey.layout.scope;
    let id = text(id(row)?, "member")?;
    let target = Member { scope, id };
    exact(row, &rows::consent_key(scope, target))?;
    let consent = rows::consent(scope, target, row).map_err(Error::custom)?;
    let consent = Consent {
        member: survey.name(id),
        generation: consent.target_generation,
        revision: consent.revision,
    };
    survey.consents.push(consent);
    Ok(())
}

pub(in crate::worker) fn policies(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    exact(row, &rows::key(survey.layout.scope))?;
    let (_, joins) = rows::policy(survey.layout.scope, row).map_err(Error::custom)?;
    survey.joins = Some(joins);
    Ok(())
}

/// Spent sign-in proofs. MongoDB deletes them once they expire, so nothing can
/// be said about one that is gone.
pub(in crate::worker) fn proofs(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let proof = text(id(row)?, "proof")?;
    exact(row, &survey.key(&[("proof", proof.into())]))?;
    require(row.len() == 2 && attachment::digest_text(proof) && row.get_datetime("expires").is_ok())
}

pub(in crate::worker) fn role_config(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    survey.config = Some(rows::role_config(survey.layout.scope, row).map_err(Error::custom)?);
    Ok(())
}
