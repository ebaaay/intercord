//! One function for each collection, in alphabetical order. Each is named in
//! the table in schema.rs.
use super::{
    Change, Consent, Details, ForumMessage, ForumWrite, Hash, Message, MessageReceipt, Origin,
    Owner, Person, Shown, Survey, Thread, Transfer, Upload, UploadReceipt,
};
use crate::{
    rows,
    worker::{
        attachment, chat, corrupt,
        forum::{self, POST_CREATED, REPLY_CREATED, THREAD_UPDATED},
        pairwise, valid_id, MAX_GENERATION,
    },
    Store,
};
use base64::{engine::general_purpose::STANDARD, Engine as _};
use intercord_storage::admission::{InviteDigest, Member, Membership};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
};
use sha2::{Digest, Sha256};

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
    time(row, "createdAt")?;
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
    let mut upload = Upload {
        author: survey.name(author),
        nonce: nonce.to_owned(),
        channel: channel.to_owned(),
        details,
        in_file,
        revoked: row.get_bool("revoked").map_err(|_| corrupt())?,
        requests: None,
    };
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
    let (key, scope) = (id(row)?, survey.store.scope);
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
            let to_generation = number(row, "toGeneration")?;
            require(
                row.len() == 6
                    && revision > 0
                    && pairwise(from)
                    && pairwise(to)
                    && number(row, "fromGeneration")? > 0
                    && to_generation > 0,
            )?;
            let to = survey.name(to);
            survey
                .transfers
                .insert(revision, Transfer { to, to_generation });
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
        event @ (POST_CREATED | REPLY_CREATED | THREAD_UPDATED) => {
            let (write, origin) = forum_write(survey, row, event)?;
            survey.audited.insert(write, origin);
        }
        _ => survey.problem("audit", UNKNOWN_EVENT),
    }
    Ok(())
}

/// What an audit or outbox row says about a forum write.
fn forum_write(
    survey: &mut Survey<'_>,
    row: &Document,
    event: &str,
) -> MongoResult<(ForumWrite, Origin)> {
    let key = id(row)?;
    let name = text(key, "thread")?;
    let thread = local(name, "thread-")?;
    let mut fields = vec![("event", event.into()), ("thread", name.into())];
    let (write, details) = match event {
        POST_CREATED => (ForumWrite::Post { thread }, 1),
        REPLY_CREATED => {
            let name = text(key, "message")?;
            let message = local(name, "fmsg-")?;
            fields.push(("message", name.into()));
            (ForumWrite::Reply { thread, message }, 1)
        }
        _ => {
            let revision = number(key, "revision")?;
            fields.push(("revision", revision.into()));
            (ForumWrite::Update { thread, revision }, 3)
        }
    };
    exact(row, &survey.key(&fields))?;
    time(row, "createdAt")?;
    let (actor, channel) = (text(row, "actor")?, text(row, "channel")?);
    // Only the outbox has an order. Rows from before private threads do not
    // name a visibility.
    let optional = ["order", "visibility"];
    let optional = optional.iter().filter(|name| row.contains_key(name));
    require(
        row.len() == 7 + details + optional.count()
            && text(row, "thread")? == name
            && pairwise(actor)
            && valid_id(channel)
            && number(row, "actorGeneration")? > 0,
    )?;
    let origin = Origin {
        actor: survey.name(actor),
        channel: survey.name(channel),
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
        &rows::channel_tombstone_key(survey.store.scope, channel),
    )?;
    let revision = number(row, "revision")?;
    require(row.len() == 2 && valid_id(channel) && revision >= 0)?;
    let channel = survey.name(channel);
    survey.removed.insert(channel, revision);
    Ok(())
}

pub(in crate::worker) fn chat_counters(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    exact(row, &rows::key(survey.store.scope))?;
    survey.counter = Some(chat::counter_value(row)?);
    Ok(())
}

pub(in crate::worker) fn community_settings(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    rows::settings(survey.store.scope, row).map_err(Error::custom)?;
    survey.settings = true;
    Ok(())
}

pub(in crate::worker) fn forum_messages(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (thread, seq) = (text(id(row)?, "thread")?, number(id(row)?, "seq")?);
    let starter = row.get_bool("starter").map_err(|_| corrupt())?;
    let message = survey.store.parse_message(row, thread, seq, starter)?;
    let author = survey.name(&message.author);
    survey.forum_messages.push(ForumMessage {
        thread: local(thread, "thread-")?,
        seq,
        author,
        created_at: message.created_at,
        starter,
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
    let (_, _, response) = forum::parse_receipt(row)?;
    let answer = |part: &str, field: &str| response[part][field].as_str().ok_or_else(corrupt);
    let name = answer("thread", "id")?;
    let thread = local(name, "thread-")?;
    match operation {
        "post" => {
            Store::verify_receipt_shape(&response, &["thread", "starter"])?;
            require(
                answer("thread", "channelId")? == target
                    && answer("starter", "authorId")? == author,
            )?;
            let write = ForumWrite::Post { thread };
            *survey.answered.entry(write).or_default() += 1;
        }
        "reply" => {
            Store::verify_receipt_shape(&response, &["thread", "message"])?;
            require(name == target && answer("message", "authorId")? == author)?;
            let message = local(answer("message", "id")?, "fmsg-")?;
            let write = ForumWrite::Reply { thread, message };
            *survey.answered.entry(write).or_default() += 1;
        }
        "update" => {
            Store::verify_receipt_shape(&response, &["thread"])?;
            require(name == target)?;
            *survey.updates_answered.entry(thread).or_default() += 1;
        }
        _ => return Err(corrupt()),
    }
    Ok(())
}

pub(in crate::worker) fn forum_threads(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let name = text(id(row)?, "thread")?;
    let row = survey.store.parse_thread(row, name)?;
    let thread = Thread {
        channel: survey.name(&row.channel),
        author: survey.name(&row.author),
        starter: row.starter_seq,
        created_order: row.created_order,
        activity_order: row.activity_order,
        created_at: row.created_at,
        revision: row.revision,
    };
    survey.threads.insert(local(name, "thread-")?, thread);
    Ok(())
}

pub(in crate::worker) fn invites(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let digest = id(row)?
        .get_binary_generic("digest")
        .map_err(|_| corrupt())?;
    let digest = InviteDigest(digest.as_slice().try_into().map_err(|_| corrupt())?);
    exact(row, &rows::invite_key(survey.store.scope, digest))?;
    rows::invite(survey.store.scope, digest, row).map_err(Error::custom)?;
    Ok(())
}

pub(in crate::worker) fn member_timeouts(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let record = rows::timeout_from_row(survey.store.scope, row).map_err(Error::custom)?;
    survey.timeouts.push(record);
    Ok(())
}

pub(in crate::worker) fn members(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let name = text(id(row)?, "member")?;
    let member = Member {
        scope: survey.store.scope,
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
    let message = survey.store.message(row, channel, seq)?;
    let day = Bson::Int64(chat::bucket(time(row, "createdAt")?));
    require(valid_id(channel) && row.get("bucket").is_none_or(|bucket| *bucket == day))?;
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
    survey
        .messages
        .insert((channel, seq), Message { author, hash });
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
    };
    survey.message_receipts.push(receipt);
    Ok(())
}

pub(in crate::worker) fn outbox(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    match text(row, "type")? {
        event @ (POST_CREATED | REPLY_CREATED | THREAD_UPDATED) => {
            let order = number(row, "order")?;
            require(order > 0)?;
            let (write, origin) = forum_write(survey, row, event)?;
            survey.queued.insert(write, origin);
            survey.queued_order = survey.queued_order.max(order);
        }
        _ => survey.problem("outbox", UNKNOWN_EVENT),
    }
    Ok(())
}

pub(in crate::worker) fn ownership(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let owner = rows::ownership(survey.store.scope, row).map_err(Error::custom)?;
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
    let scope = survey.store.scope;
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
    exact(row, &rows::key(survey.store.scope))?;
    let (_, joins) = rows::policy(survey.store.scope, row).map_err(Error::custom)?;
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
    survey.config = Some(rows::role_config(survey.store.scope, row).map_err(Error::custom)?);
    Ok(())
}
