//! One function for each collection, in alphabetical order. Each is named in
//! the table in schema.rs.
use super::{
    Answer, Asked, Change, Consent, Details, EventChange, ForumMessage, ForumWrite, Hash, InThread,
    Invited, Logged, MemberStep, Mentioned, Message, MessageReceipt, Moderated, Origin, Owner,
    Person, Polled, Reads, ScheduledEvent, Settings, Shown, State, Survey, Thread, TimeoutStep,
    Transfer, Upload, UploadReceipt,
};
use crate::{
    rows::{self, ActionEvent, ActionReceipt},
    worker::{
        attachment,
        attachment_dimensions::Dimensions,
        audit_log as log, automod,
        bots::{self, Bot},
        change_request, channel_commands, chat,
        community_icon::{self, BANNER, ICON},
        community_settings, corrupt, custom_emoji as emoji,
        forum::{self, Visibility, POST_CREATED, REPLY_CREATED, THREAD_UPDATED},
        grants::stored as sign_ins,
        invites, message_actions, message_changes, message_reactions as reactions, onboarding,
        onboarding_answers, pairwise, pins,
        profiles::Profile,
        read_state, role_commands, role_icon, scheduled_events, search_index, stickers,
        thread_archive::{self, AutoArchive},
        thread_members::{self, ADDED, LEFT, MENTIONED, REMOVED, STARTED},
        upgrade, valid_id,
        webhooks::{self, Version, Webhook},
        MAX_GENERATION,
    },
    Store,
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

use std::collections::HashSet;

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

/// Only a private thread of a text channel has it.
fn invitable(row: &Document) -> MongoResult<Option<bool>> {
    let named = row.contains_key("invitable");
    named.then(|| flag(row, "invitable")).transpose()
}

fn state(row: &Document) -> MongoResult<State> {
    Ok(State {
        pinned: flag(row, "pinned")?,
        locked: flag(row, "locked")?,
        archived: flag(row, "archived")?,
        invitable: invitable(row)?,
        auto_archive: AutoArchive::stored(row)?.map(|auto| auto.minutes),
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
    let mut state = State {
        pinned: flag("pinned")?,
        locked: flag("locked")?,
        archived: flag("archived")?,
        invitable: None,
        auto_archive: None,
    };
    if let Some(value) = thread.remove("invitable") {
        state.invitable = Some(value.as_bool().ok_or_else(corrupt)?);
    }
    if let Some(value) = thread.remove("autoArchive") {
        state.auto_archive = Some(value.as_i64().ok_or_else(corrupt)?);
    }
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

pub(in crate::worker) fn attachment_dimensions(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let file = text(id(row)?, "attachment")?;
    exact(row, &survey.key(&[("attachment", file.into())]))?;
    Dimensions::from_row(row)?;
    survey.measured.push(file.to_owned());
    Ok(())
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
    if flag(row, "revoked")? && !row.contains_key("filename") {
        return withdrawn(survey, row, file);
    }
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
        // Rows from before files had a state lack it.
        row.len() == 11 + usize::from(row.contains_key("state"))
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
        open: attachment::attached(row)?,
        created_at,
        request: None,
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
            upload.request = Some(upload.request(survey.layout.scope, file, author, data)?);
        } else {
            survey.problem("attachments", "files whose content changed");
        }
    }
    survey.uploads.insert(file.to_owned(), upload);
    Ok(())
}

/// The deletion of its message erased what the row said about a file. A file in
/// the directory keeps what a clean-up needs. A worker from before files had a
/// state left that alone.
fn withdrawn(survey: &mut Survey<'_>, row: &Document, file: &str) -> MongoResult<()> {
    attachment::attached(row)?;
    let state = usize::from(row.contains_key("state"));
    let content = if row.contains_key("storage") {
        let (author, channel) = (text(row, "author")?, text(row, "channel")?);
        let digest = text(row, "sha256")?;
        time(row, "createdAt")?;
        require(
            row.len() == 8 + state
                && text(row, "storage")? == attachment::OBJECT_STORAGE
                && pairwise(author)
                && valid_id(channel)
                && attachment::digest_text(digest)
                && (1..=attachment::MAX_BYTES as i64).contains(&number(row, "size")?),
        )?;
        Some(digest.to_owned())
    } else {
        require(row.len() == 2 + state)?;
        None
    };
    require(attachment::attachment_id(file))?;
    survey.withdrawn.insert(file.to_owned(), content);
    Ok(())
}

pub(in crate::worker) fn audit(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (key, scope) = (id(row)?, survey.layout.scope);
    match text(row, "event")? {
        event @ ("joined" | "left" | "kicked" | "banned") => {
            let member = text(key.get_document("member").map_err(|_| corrupt())?, "member")?;
            let generation = number(key, "generation")?;
            let key = rows::member_key(Member { scope, id: member });
            exact(row, &doc! { "member": key, "generation": generation })?;
            require(row.len() == 2 && pairwise(member) && generation > 0)?;
            let change = match event {
                "joined" => Change::Joined,
                "left" => Change::Left,
                "kicked" => Change::Kicked,
                _ => Change::Banned,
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
            survey.involve(from, from_generation, true);
            survey.involve(to, to_generation, true);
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
            survey.involve(&receipt.actor, receipt.actor_generation, true);
            survey.involve(&receipt.target, receipt.target_generation, true);
            let step = TimeoutStep {
                generation: receipt.target_generation,
                revision: receipt.revision,
                until: Some(receipt.until),
                request: request.to_owned(),
            };
            let steps = survey.timeout_steps.entry(receipt.target);
            steps.or_default().push(step);
        }
        "timeout_removed" => {
            let receipt = action(survey, row, ActionEvent::TimeoutRemoved)?;
            let step = TimeoutStep {
                generation: receipt.target_generation,
                revision: receipt.revision,
                until: None,
                request: receipt.request_id,
            };
            let steps = survey.timeout_steps.entry(receipt.target);
            steps.or_default().push(step);
        }
        "member_kicked" => {
            let receipt = action(survey, row, ActionEvent::Kicked)?;
            survey.kicks.push(receipt);
        }
        "member_banned" => {
            let receipt = action(survey, row, ActionEvent::Banned)?;
            survey.ban_receipts.push(receipt);
        }
        "member_unbanned" => {
            let receipt = action(survey, row, ActionEvent::Unbanned)?;
            survey.unban_receipts.push(receipt);
        }
        event @ (invites::CREATED | invites::REVOKED) => invite_event(survey, row, event)?,
        event if [ICON.event, BANNER.event].contains(&event) => icon_event(survey, row, event)?,
        community_settings::EVENT => settings_event(survey, row)?,
        emoji::EVENT => emoji_event(survey, row)?,
        stickers::EVENT => sticker_event(survey, row)?,
        role_icon::EVENT => role_icon_event(survey, row)?,
        automod::EVENT => automod_event(survey, row)?,
        onboarding::EVENT => onboarding_event(survey, row)?,
        channel_commands::EVENT => channel_event(survey, row)?,
        webhooks::EVENT => webhook_event(survey, row)?,
        bots::EVENT => bot_event(survey, row)?,
        role_commands::EVENT => role_event(survey, row)?,
        scheduled_events::EVENT => scheduled_event(survey, row)?,
        role_commands::MEMBER_EVENT => member_role_event(survey, row)?,
        message_actions::DELETE_EVENT => deletion_event(survey, row)?,
        reactions::REMOVE_EVENT => removal_event(survey, row)?,
        thread_members::EVENT => thread_member_event(survey, row)?,
        event @ (POST_CREATED | REPLY_CREATED | THREAD_UPDATED) => {
            let (write, origin) = forum_write(survey, row, event, None)?;
            survey.audited.insert(write, origin);
        }
        _ => survey.problem("audit", UNKNOWN_EVENT),
    }
    Ok(())
}

fn thread_member_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let action = text(row, "action")?;
    let (member, generation) = (text(row, "member")?, number(row, "generation")?);
    let (thread, channel) = (text(row, "thread")?, text(row, "channel")?);
    let (actor, at) = (text(row, "actor")?, time(row, "createdAt")?);
    let asked = [ADDED, REMOVED, LEFT].contains(&action);
    let order = if row.contains_key("order") {
        Some(number(row, "order")?)
    } else {
        None
    };
    if asked {
        requested(survey, row, thread_members::EVENT)?;
        let content = if action == LEFT {
            json!([action, [thread]])
        } else {
            json!([action, [thread, member, generation]])
        };
        let intent = hex::encode(Sha256::digest(content.to_string()));
        require(text(row, "intent")? == intent)?;
    } else {
        require([STARTED, MENTIONED].contains(&action))?;
        let place = order.ok_or_else(corrupt)?;
        let event = thread_members::EVENT;
        let key = survey.key(&[
            ("event", event.into()),
            ("order", place.into()),
            ("member", member.into()),
        ]);
        exact(row, &key)?;
        let generation = number(row, "actorGeneration")?;
        require(pairwise(actor) && generation > 0)?;
        survey.involve(actor, generation, true);
    }
    require(
        row.len() == 10 + usize::from(asked) + usize::from(order.is_some())
            && order.is_none_or(|order| order > 0)
            && pairwise(member)
            && generation > 0
            && valid_id(channel)
            && (![LEFT, STARTED].contains(&action) || member == actor),
    )?;
    let entry = InThread {
        member: survey.name(member),
        generation,
        channel: survey.name(channel),
        thread: local(thread, "thread-")?,
        by: survey.name(actor),
        at,
    };
    if let Some(order) = order {
        survey.involve(member, generation, true);
        survey.member_steps.push(MemberStep {
            order,
            inside: ![REMOVED, LEFT].contains(&action),
            entry,
        });
    }
    Ok(())
}

/// Entries go after 45 days, so nothing says that one is missing.
pub(in crate::worker) fn audit_log(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    if !log::known(survey.layout.scope, row)? {
        survey.problem("audit_log", "actions that this version does not know");
    }
    let at = *row.get_datetime("createdAt").map_err(|_| corrupt())?;
    survey.last_logged = survey.last_logged.max(Some(at));
    if let Some((channel, seq, pinned)) = pins::logged(row) {
        let place = (survey.name(channel), seq);
        let (more, first) = survey.pins_logged.entry(place).or_insert((0, at));
        *more += if pinned { 1 } else { -1 };
        *first = at.min(*first);
    }
    Ok(())
}

pub(in crate::worker) fn private_audit_log(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    if !log::known(survey.layout.scope, row)? {
        let problem = "actions that this version does not know";
        survey.problem(log::PRIVATE_LOG, problem);
    }
    // Nobody could be shown an entry without its channel and thread.
    text(row, "channel")?;
    local(text(row, "target")?, "thread-").map(|_| ())
}

fn automod_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, automod::EVENT)?;
    let revision = number(row, "revision")?;
    require(
        row.len() == 8
            && revision > 0
            && text(row, "action")? == "saved"
            && attachment::digest_text(text(row, "intent")?),
    )?;
    survey.automod_saves.push(revision);
    Ok(())
}

fn onboarding_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, onboarding::EVENT)?;
    require(attachment::digest_text(text(row, "intent")?))?;
    let (revision, content) = onboarding::receipt(row)?;
    survey.onboarding_saves.push((revision, content.to_owned()));
    Ok(())
}

pub(in crate::worker) fn onboarding(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let found = onboarding::stored(survey.layout.scope, row)?;
    survey.onboarding = Some((found.revision, found.digest()));
    Ok(())
}

pub(in crate::worker) fn onboarding_answers(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (member, found) = onboarding_answers::stored(survey.layout.scope, row)?;
    let member = survey.name(&member);
    survey.answers.push((member, found.generation));
    Ok(())
}

pub(in crate::worker) fn automod_rules(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    survey.automod_revision = automod::stored(survey.layout.scope, row)?.revision;
    Ok(())
}

fn scheduled_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, scheduled_events::EVENT)?;
    let receipt = scheduled_events::receipt(row)?;
    let intent = text(row, "intent")?;
    require(attachment::digest_text(intent))?;
    let change = EventChange {
        intent: intent.to_owned(),
        live: receipt.live,
        channel: receipt.channel.map(|channel| survey.name(&channel)),
    };
    let changes = survey.event_changes.entry(receipt.event).or_default();
    changes.insert(receipt.revision, change);
    Ok(())
}

pub(in crate::worker) fn scheduled_events(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let event = scheduled_events::stored(survey.layout.scope, row)?;
    let interested = event.interested.iter();
    let found = ScheduledEvent {
        revision: event.revision,
        intent: event.intent(),
        creator: survey.name(&event.creator),
        channel: event.channel().map(|channel| survey.name(channel)),
        interested: interested.map(|member| survey.name(member)).collect(),
    };
    survey.events.insert(event.id().to_owned(), found);
    Ok(())
}

fn action(
    survey: &mut Survey<'_>,
    row: &Document,
    event: ActionEvent,
) -> MongoResult<ActionReceipt> {
    let request = text(id(row)?, "request")?;
    let receipt = rows::action_receipt(survey.layout.scope, event, request, row);
    let receipt = receipt.map_err(Error::custom)?;
    survey.involve(&receipt.actor, receipt.actor_generation, true);
    // A ban can also be lifted from or put on someone who had left before.
    let active = match event {
        ActionEvent::Kicked | ActionEvent::TimeoutRemoved => true,
        ActionEvent::Banned => receipt.revision > receipt.target_generation,
        ActionEvent::Unbanned => false,
    };
    survey.involve(&receipt.target, receipt.target_generation, active);
    Ok(receipt)
}

fn invite_event(survey: &mut Survey<'_>, row: &Document, event: &str) -> MongoResult<()> {
    let request = text(id(row)?, "request")?;
    let key = survey.key(&[("event", event.into()), ("request", request.into())]);
    exact(row, &key)?;
    let (actor, generation) = (text(row, "actor")?, number(row, "actorGeneration")?);
    let created = time(row, "createdAt")?.timestamp_millis();
    let invite = text(row, "invite")?.to_owned();
    require(valid_id(request) && pairwise(actor) && generation > 0)?;
    survey.involve(actor, generation, true);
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

/// The request and the acting member, which the rows of these events share.
fn requested(survey: &mut Survey<'_>, row: &Document, event: &str) -> MongoResult<()> {
    let request = text(id(row)?, "request")?;
    let key = survey.key(&[("event", event.into()), ("request", request.into())]);
    exact(row, &key)?;
    time(row, "createdAt")?;
    let (actor, generation) = (text(row, "actor")?, number(row, "actorGeneration")?);
    require(valid_id(request) && pairwise(actor) && generation > 0)?;
    survey.involve(actor, generation, true);
    Ok(())
}

/// A request that made, changed or deleted one role. It does not name the
/// revision that it made, and one that changed nothing has a row too.
fn role_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let action = text(row, "action")?;
    if action == "moved" {
        return role_order(survey, row);
    }
    if !["created", "updated", "deleted"].contains(&action) {
        survey.problem("audit", UNKNOWN_EVENT);
        return Ok(());
    }
    requested(survey, row, role_commands::EVENT)?;
    let version = |field: &str| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::Document(role)) => rows::role(role).map(Some).map_err(Error::custom),
        _ => Err(corrupt()),
    };
    let (before, after) = (version("before")?, version("after")?);
    let fits = match (&before, &after) {
        (None, Some(_)) => action == "created",
        (Some(before), Some(after)) => action == "updated" && before.id == after.id,
        (Some(_), None) => action == "deleted",
        (None, None) => false,
    };
    require(
        fits && row.len() == 9
            && attachment::digest_text(text(row, "intent")?)
            && [&before, &after]
                .into_iter()
                .flatten()
                .all(|role| valid_id(&role.id)),
    )?;
    survey.role_edits.push((before, after));
    Ok(())
}

fn icon_event(survey: &mut Survey<'_>, row: &Document, event: &str) -> MongoResult<()> {
    requested(survey, row, event)?;
    require(attachment::digest_text(text(row, "intent")?))?;
    let sides = community_icon::receipt(row)?.map(|side| side.map(str::to_owned));
    let changes = match event == ICON.event {
        true => &mut survey.icon_changes,
        false => &mut survey.banner_changes,
    };
    changes.push((time(row, "createdAt")?, sides));
    Ok(())
}

fn emoji_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, emoji::EVENT)?;
    require(attachment::digest_text(text(row, "intent")?))?;
    let (id, names) = emoji::receipt(row)?;
    for (name, step) in names.into_iter().zip([-1, 1]) {
        if let Some(name) = name {
            let count = survey.emoji_names.entry((id, name.to_owned()));
            *count.or_default() += step;
        }
    }
    if names[0].is_none() {
        let actor = survey.name(text(row, "actor")?);
        survey.emoji_added.insert(id, actor);
    }
    Ok(())
}

fn sticker_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, stickers::EVENT)?;
    require(attachment::digest_text(text(row, "intent")?))?;
    let (id, [before, after]) = stickers::receipt(row)?;
    if before.is_none() {
        let actor = survey.name(text(row, "actor")?);
        survey.sticker_added.insert(id, actor);
    }
    for (words, step) in [(before, -1), (after, 1)] {
        if let Some(words) = words {
            *survey.sticker_words.entry((id, words)).or_default() += step;
        }
    }
    Ok(())
}

fn role_icon_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, role_icon::EVENT)?;
    require(attachment::digest_text(text(row, "intent")?))?;
    let (role, sides) = role_icon::receipt(row)?;
    let change = (
        time(row, "createdAt")?,
        sides.map(|side| side.map(str::to_owned)),
    );
    let changes = survey.role_icon_changes.entry(role.to_owned());
    changes.or_default().push(change);
    Ok(())
}

fn settings_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, community_settings::EVENT)?;
    let settings = |field: &str| {
        let row = row.get_document(field).map_err(|_| corrupt())?;
        require(row.len() == 3)?;
        Ok::<_, Error>(Settings {
            name: text(row, "name")?.to_owned(),
            description: optional_text(row, "description")?,
            direct: flag(row, "direct")?,
        })
    };
    let revision = number(row, "revision")?;
    settings("before")?;
    let after = settings("after")?;
    require(row.len() == 8 && revision > 0)?;
    if survey.saves.insert(revision, after).is_some() {
        survey.problem("audit", "settings saved twice under one revision");
    }
    Ok(())
}

/// A new order of all roles but `everyone`, highest first.
fn role_order(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, role_commands::EVENT)?;
    let order = |field: &str| {
        let ids = row.get_array(field).map_err(|_| corrupt())?;
        let ids = ids.iter().map(|id| id.as_str().ok_or_else(corrupt));
        ids.collect::<MongoResult<Vec<_>>>()
    };
    let (before, after) = (order("before")?, order("after")?);
    let roles: HashSet<_> = before.iter().collect();
    require(
        row.len() == 9
            && attachment::digest_text(text(row, "intent")?)
            && roles.len() == before.len()
            && roles.len() == after.len()
            && roles == after.iter().collect()
            && before.iter().all(|id| valid_id(id) && *id != "everyone"),
    )?;
    survey.role_moves += usize::from(before != after);
    Ok(())
}

/// A role that a member got or lost.
fn member_role_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let given = match text(row, "action")? {
        "given" => true,
        "taken" => false,
        _ => {
            survey.problem("audit", UNKNOWN_EVENT);
            return Ok(());
        }
    };
    requested(survey, row, role_commands::MEMBER_EVENT)?;
    let state = |field: &str| {
        let state = row.get_document(field).map_err(|_| corrupt())?;
        require(state.len() == 4)?;
        let member = (text(state, "member")?, number(state, "generation")?);
        Ok::<_, Error>((member, text(state, "role")?, flag(state, "held")?))
    };
    let (before, after) = (state("before")?, state("after")?);
    let ((member, generation), role, held) = after;
    require(
        row.len() == 9
            && attachment::digest_text(text(row, "intent")?)
            && (before.0, before.1) == (after.0, after.1)
            && held == given
            && pairwise(member)
            && generation > 0
            && valid_id(role)
            && role != "everyone",
    )?;
    survey.involve(member, generation, true);
    survey.role_moves += usize::from(before != after);
    Ok(())
}

fn optional_text(row: &Document, field: &str) -> MongoResult<Option<String>> {
    match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::String(value)) => Ok(Some(value.clone())),
        _ => Err(corrupt()),
    }
}

fn channel_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    requested(survey, row, channel_commands::EVENT)?;
    let channel = text(row, "target")?;
    let version = |field: &str| match row.get(field) {
        Some(Bson::Null) => Ok(None),
        Some(Bson::Document(version)) if text(version, "id")? == channel => {
            // Read like the channels that are stored now.
            let config = doc! {"_id": survey.key(&[]), "revision": 0_i64, "roles": [],
            "assignments": [], "channels": [version]};
            let config = rows::role_config(survey.layout.scope, &config).map_err(Error::custom)?;
            Ok(config.channels.into_iter().next())
        }
        _ => Err(corrupt()),
    };
    let (before, after) = (version("before")?, version("after")?);
    let released = row.get_array("released").map_err(|_| corrupt())?;
    require(
        row.len() == 11
            && valid_id(channel)
            && !text(row, "action")?.is_empty()
            && attachment::digest_text(text(row, "intent")?)
            && (before.is_some() || after.is_some())
            && released
                .iter()
                .all(|channel| channel.as_str().is_some_and(valid_id)),
    )?;
    let channel = survey.name(channel);
    if after.is_some() {
        survey.kept_channels.push(channel);
    } else {
        survey.deleted_channels.push(channel);
    }
    survey.channel_edits.push((before, after));
    Ok(())
}

fn webhook_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let action = text(row, "action")?;
    if !["created", "updated", "renewed", "deleted"].contains(&action) {
        survey.problem("audit", UNKNOWN_EVENT);
        return Ok(());
    }
    requested(survey, row, webhooks::EVENT)?;
    let webhook = text(row, "target")?;
    let before = Version::from_receipt(row, "before")?;
    let after = Version::from_receipt(row, "after")?;
    let fits = match (&before, &after) {
        (None, Some(_)) => action == "created",
        // A new token changes nothing else.
        (Some(before), Some(after)) if before == after => action == "renewed",
        (Some(_), Some(_)) => action == "updated",
        (Some(_), None) => action == "deleted",
        (None, None) => false,
    };
    require(
        fits && row.len() == 10
            && attachment::digest_text(text(row, "intent")?)
            && webhooks::valid_webhook_id(webhook),
    )?;
    if before.is_none() {
        let maker = text(row, "actor")?.to_owned();
        survey.webhook_makers.insert(webhook.to_owned(), maker);
    }
    let edit = (webhook.to_owned(), before, after);
    survey.webhook_edits.push(edit);
    Ok(())
}

fn bot_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let action = text(row, "action")?;
    if !["created", "renewed", "deleted"].contains(&action) {
        survey.problem("audit", UNKNOWN_EVENT);
        return Ok(());
    }
    requested(survey, row, bots::EVENT)?;
    let (bot, intent) = (text(row, "target")?, text(row, "intent")?);
    require(row.len() == 8 && pairwise(bot) && attachment::digest_text(intent))?;
    if action == "created" {
        let made = (text(row, "actor")?.to_owned(), intent.to_owned());
        survey.bots_made.insert(bot.to_owned(), made);
        return Ok(());
    }
    require(intent == change_request::intent(action, &json!([bot])))?;
    if action == "deleted" {
        survey.bots_ended.push(bot.to_owned());
    }
    Ok(())
}

fn deletion_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, seq) = (text(row, "channel")?, number(row, "seq")?);
    let event = message_actions::DELETE_EVENT;
    let fields = [
        ("event", event.into()),
        ("channel", channel.into()),
        ("seq", seq.into()),
    ];
    exact(row, &survey.key(&fields))?;
    time(row, "createdAt")?;
    let (actor, target) = (text(row, "actor")?, text(row, "target")?);
    require(
        row.len() == 8
            && valid_id(channel)
            && seq > 0
            && pairwise(actor)
            && pairwise(target)
            && number(row, "actorGeneration")? > 0,
    )?;
    survey.involve(actor, number(row, "actorGeneration")?, true);
    let place = (survey.name(channel), seq);
    let moderated = Moderated {
        actor: survey.name(actor),
        target: survey.name(target),
    };
    survey.moderated.insert(place, moderated);
    Ok(())
}

fn removal_event(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, actor) = (text(row, "channel")?, text(row, "actor")?);
    let nonce = text(id(row)?, "nonce")?;
    let fields = [
        ("event", reactions::REMOVE_EVENT.into()),
        ("channel", channel.into()),
        ("actor", actor.into()),
        ("nonce", nonce.into()),
    ];
    exact(row, &survey.key(&fields))?;
    time(row, "createdAt")?;
    let (emoji, target) = (row.contains_key("emoji"), row.contains_key("target"));
    let seq = number(row, "seq")?;
    require(
        row.len() == 7 + usize::from(emoji) + usize::from(target)
            && seq > 0
            && valid_id(channel)
            && valid_id(nonce)
            && pairwise(actor)
            && number(row, "actorGeneration")? > 0
            && (!emoji || !text(row, "emoji")?.is_empty())
            && (!target || emoji && pairwise(text(row, "target")?)),
    )?;
    survey.involve(actor, number(row, "actorGeneration")?, true);
    let request = (survey.name(channel), survey.name(actor), nonce.to_owned());
    survey.removed_reactions.insert(request, seq);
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
    let (mut after, mut archives_at) = (None, None);
    // The write, its fields and the order it must have.
    let (write, details, place) = match event {
        POST_CREATED => {
            // One write takes a number for the thread and the next for its text.
            require(text(row, "starterId")? == format!("fmsg-{}", thread.saturating_add(1)))?;
            // What it started with, for the checks of its later state.
            let auto_archive = row.contains_key("autoArchive");
            let auto_archive = auto_archive.then(|| number(row, "autoArchive"));
            let state = State {
                invitable: invitable(row)?,
                auto_archive: auto_archive.transpose()?,
                ..State::default()
            };
            require(state.auto_archive.is_none_or(thread_archive::valid))?;
            after = (state != State::default()).then_some(state);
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
            archives_at = AutoArchive::stored(row)?.map(|auto| auto.at);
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
        row.len()
            == 7 + details
                + usize::from(after.is_some_and(|state| state.invitable.is_some()))
                + usize::from(after.is_some_and(|state| state.auto_archive.is_some()))
                + usize::from(archives_at.is_some())
                + usize::from(visibility)
                + usize::from(order.is_some())
            && (order.is_none() || place.is_none() || order == place)
            && text(row, "thread")? == name
            && pairwise(actor)
            && valid_id(channel)
            && actor_generation > 0,
    )?;
    survey.involve(actor, actor_generation, true);
    let origin = Origin {
        actor: survey.name(actor),
        actor_generation,
        channel: survey.name(channel),
        private,
        state: after,
        archives_at,
    };
    Ok((write, origin))
}

pub(in crate::worker) fn bans(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let ban = rows::ban(survey.layout.scope, row).map_err(Error::custom)?;
    survey.bans.push(ban);
    Ok(())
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

pub(in crate::worker) fn bot_tokens(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (bot, _) = bots::token(survey.layout.scope, row)?;
    survey.bot_tokens.insert(bot);
    Ok(())
}

pub(in crate::worker) fn bots(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let bot = Bot::from_row(survey.layout.scope, row)?;
    survey.bots.push(bot);
    Ok(())
}

pub(in crate::worker) fn chat_counters(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    exact(row, &rows::key(survey.layout.scope))?;
    survey.counter = Some(chat::counter_values(row)?.0);
    Ok(())
}

pub(in crate::worker) fn community_emoji(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (found, picture) = emoji::stored(survey.layout.scope, row)?;
    if picture.is_none() {
        survey.problem("community_emoji", "emoji whose picture changed");
    }
    let creator = survey.name(&found.creator);
    survey.emojis.push((found.id, creator, found.animated));
    let count = survey.emoji_names.entry((found.id, found.name));
    *count.or_default() -= 1;
    Ok(())
}

pub(in crate::worker) fn community_stickers(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (found, picture) = stickers::stored(survey.layout.scope, row)?;
    if picture.is_none() {
        survey.problem(stickers::STICKERS, "stickers whose picture changed");
    }
    let creator = survey.name(&found.creator);
    survey.stickers.push((found.id, creator));
    let count = survey.sticker_words.entry((found.id, found.words));
    *count.or_default() -= 1;
    Ok(())
}

pub(in crate::worker) fn community_banners(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    exact(row, &rows::key(survey.layout.scope))?;
    let (hash, banner) = community_icon::stored(row)?;
    if banner.is_none() {
        survey.problem(BANNER.rows, "a banner whose content changed");
    }
    survey.banner = Some(hash.to_owned());
    Ok(())
}

pub(in crate::worker) fn community_icons(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    exact(row, &rows::key(survey.layout.scope))?;
    let (hash, icon) = community_icon::stored(row)?;
    if icon.is_none() {
        survey.problem("community_icons", "a picture whose content changed");
    }
    survey.icon = Some(hash.to_owned());
    Ok(())
}

pub(in crate::worker) fn community_settings(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let settings = rows::settings(survey.layout.scope, row).map_err(Error::custom)?;
    survey.settings = Some(settings);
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
            Store::verify_receipt_shape(&response, &["thread", "starter"])?;
            require(
                answer("thread", "channelId")? == target
                    && answer("starter", "authorId")? == author,
            )?;
            let tags = &response["thread"]["tags"];
            let tags: Vec<String> = serde_json::from_value(tags.clone()).map_err(|_| corrupt())?;
            let (content, title) = (answer("starter", "content")?, answer("thread", "title")?);
            let source = response["thread"]
                .get("sourceId")
                .cloned()
                .map(serde_json::from_value)
                .transpose()
                .map_err(|_| corrupt())?;
            // The request may leave the minutes out.
            let hashed = |visibility, minutes| {
                let (tags, invitable) = (&tags, state.invitable);
                forum::post_hash(
                    target, content, tags, title, visibility, source, invitable, minutes,
                )
            };
            answered(survey, ForumWrite::Post { thread }, &response["starter"])?;
            match response["thread"]["visibility"].as_str() {
                Some("private") => vec![
                    hashed(Some(Visibility::Private), None)?,
                    hashed(Some(Visibility::Private), state.auto_archive)?,
                ],
                _ => vec![
                    hashed(Some(Visibility::Public), None)?,
                    hashed(Some(Visibility::Public), state.auto_archive)?,
                    hashed(None, None)?,
                ],
            }
        }
        "reply" => {
            Store::verify_receipt_shape(&response, &["thread", "message"])?;
            require(name == target && answer("message", "authorId")? == author)?;
            let message = local(answer("message", "id")?, "fmsg-")?;
            let write = ForumWrite::Reply { thread, message };
            answered(survey, write, &response["message"])?;
            vec![forum::reply_hash(target, answer("message", "content")?)?]
        }
        "update" => {
            Store::verify_receipt_shape(&response, &["thread"])?;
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
                    state.invitable.filter(|_| sent & 8 != 0),
                    state.auto_archive.filter(|_| sent & 16 != 0),
                )
            };
            let has = 7
                | u8::from(state.invitable.is_some()) << 3
                | u8::from(state.auto_archive.is_some()) << 4;
            let possible = (1..32).filter(|sent| sent & !has == 0);
            possible.map(hashed).collect::<MongoResult<_>>()?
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
        source: row.source.map(|source| source.0),
        text: row.text,
        private: row.visibility == Visibility::Private,
        state,
        archives_at: row.auto_archive.map(|auto| auto.at),
        facts,
    };
    survey.threads.insert(number, thread);
    Ok(())
}

pub(in crate::worker) fn thread_sources(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let key = id(row)?;
    let channel = text(key, "channel")?;
    let seq = number(key, "seq")?;
    exact(row, &survey.layout.message_key(channel, seq))?;
    require(row.len() == 2 && seq > 0 && valid_id(channel))?;
    let thread = local(text(row, "thread")?, "thread-")?;
    let name = survey.name(channel);
    survey.thread_sources.insert((name, seq), thread);
    Ok(())
}

pub(in crate::worker) fn thread_members(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let found = survey.layout.in_thread(row)?;
    let entry = InThread {
        member: survey.name(&found.member),
        generation: found.generation,
        channel: survey.name(&found.channel),
        thread: local(&found.thread, "thread-")?,
        by: survey.name(&found.by),
        at: found.at,
    };
    survey.thread_members.push(entry);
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

pub(in crate::worker) fn member_profiles(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let name = text(id(row)?, "member")?;
    let member = Member {
        scope: survey.layout.scope,
        id: name,
    };
    exact(row, &rows::member_key(member))?;
    let (generation, _) = Profile::from_row(row)?;
    require(pairwise(name) && generation > 0)?;
    let name = survey.name(name);
    survey.profiles.push((name, generation));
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
    let discord_id = rows::discord_id(row).map_err(Error::custom)?;
    let person = Person {
        active,
        generation,
        discord_id,
    };
    survey.people.insert(name, person);
    Ok(())
}

pub(in crate::worker) fn message_changes(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let channel = text(id(row)?, "channel")?;
    let (marker, seq) = survey.layout.change(row, channel)?;
    let at = time(row, "createdAt")?;
    require(valid_id(channel))?;
    let logged = Logged {
        channel: survey.name(channel),
        change: marker.change,
        seq,
        deleted: text(row, "kind")? == "delete",
        at,
    };
    survey.logged.push(logged);
    Ok(())
}

/// Times that soon stop to matter. Nothing else records them.
pub(in crate::worker) fn message_limits(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (channel, member) = (text(id(row)?, "channel")?, text(id(row)?, "member")?);
    let key = survey.key(&[("channel", channel.into()), ("member", member.into())]);
    message_changes::limits(row, key)?;
    require(valid_id(channel) && pairwise(member))?;
    let limits = (survey.name(member), survey.name(channel));
    survey.limits.push(limits);
    Ok(())
}

pub(in crate::worker) fn message_pins(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let channel = text(id(row)?, "channel")?;
    require(valid_id(channel))?;
    let pin = survey.layout.pinned(row, channel)?;
    let (channel, by) = (survey.name(channel), survey.name(&pin.by));
    let pins = survey.pins.entry(channel).or_default();
    pins.push((pin.seq, by, pin.at));
    Ok(())
}

pub(in crate::worker) fn message_mentions(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let channel = text(id(row)?, "channel")?;
    require(valid_id(channel))?;
    let (seq, row) = survey.layout.mentioned(row, channel)?;
    let members = row.targets.iter().chain(&row.added);
    let members = members.filter(|target| pairwise(target));
    let mentioned = Mentioned {
        author: survey.name(&row.author),
        members: members.map(|member| survey.name(member)).collect(),
        edited: row.edited,
    };
    let place = (survey.name(channel), seq);
    survey.mentions.insert(place, mentioned);
    Ok(())
}

pub(in crate::worker) fn message_stickers(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    require(valid_id(channel) && seq > 0)?;
    let sent = survey.layout.sent(row, channel, seq)?;
    let ids = sent.iter().filter_map(|sticker| log::entry_id(&sticker.id));
    let place = (survey.name(channel), seq);
    survey.sent_stickers.insert(place, ids.collect());
    Ok(())
}

pub(in crate::worker) fn message_embeds(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let channel = text(id(row)?, "channel")?;
    require(valid_id(channel))?;
    let (seq, _) = survey.layout.embed(row, channel)?;
    require(seq > 0)?;
    let place = (survey.name(channel), seq);
    survey.embeds.insert(place);
    Ok(())
}

pub(in crate::worker) fn polls(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    require(valid_id(channel) && seq > 0)?;
    let poll = survey.layout.poll(row, channel, seq)?;
    let polled = Polled {
        request: hash(&chat::post_hash(&poll.question, &[], None)?)?,
        counts: poll.counts,
        voters: poll.voters,
        multiple: poll.multiple,
    };
    let place = (survey.name(channel), seq);
    survey.polls.insert(place, polled);
    Ok(())
}

pub(in crate::worker) fn poll_votes(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    let member = text(id(row)?, "member")?;
    require(valid_id(channel) && seq > 0 && pairwise(member))?;
    let key = survey.layout.reaction_key(channel, seq, member);
    let chosen = survey.layout.voted(row, key)?;
    let (place, member) = ((survey.name(channel), seq), survey.name(member));
    survey.poll_voters.insert(member);
    let votes = survey.votes.entry(place).or_default();
    votes.voters += 1;
    votes.several |= chosen.len() > 1;
    for id in chosen {
        let id = id as usize;
        votes.counts.resize(votes.counts.len().max(id), 0);
        votes.counts[id - 1] += 1;
    }
    Ok(())
}

/// The row without a member counts the emoji of all others.
pub(in crate::worker) fn message_reactions(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    let member = text(id(row)?, "member")?;
    exact(row, &survey.layout.reaction_key(channel, seq, member))?;
    require(valid_id(channel) && seq > 0 && (member.is_empty() || pairwise(member)))?;
    let place = (survey.name(channel), seq);
    if member.is_empty() {
        let counts = reactions::counts(row)?.into_iter().collect();
        survey.counted.insert(place, counts);
        return Ok(());
    }
    let own = reactions::own(row)?;
    let member = survey.name(member);
    survey.reactors.insert(member);
    let counts = survey.reacted.entry(place).or_default();
    for (emoji, _) in own {
        *counts.entry(emoji).or_default() += 1;
    }
    Ok(())
}

/// Read before `messages`, which looks for the row of each message.
pub(in crate::worker) fn message_search(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    exact(row, &survey.layout.message_key(channel, seq))?;
    time(row, "at")?;
    let tokens = row.get_array("tokens").map_err(|_| corrupt())?;
    require(
        row.len() == 3
            && valid_id(channel)
            && seq > 0
            && tokens.iter().all(|token| token.as_str().is_some()),
    )?;
    let place = (survey.name(channel), seq);
    survey.words.insert(place, search_index::fingerprint(row)?);
    Ok(())
}

pub(in crate::worker) fn messages(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (channel, seq) = (text(id(row)?, "channel")?, number(id(row)?, "seq")?);
    if chat::deleted(row)? {
        exact(row, &survey.layout.message_key(channel, seq))?;
        time(row, "deletedAt")?;
        require(valid_id(channel) && seq > 0)?;
        let written = row.get_datetime("createdAt").ok();
        let written = written.map(|time| chat::bucket(*time));
        let place = (survey.name(channel), seq);
        survey.deleted.insert(place, written);
        return Ok(());
    }
    let message = survey.layout.message(row, channel, seq)?;
    let created_at = time(row, "createdAt")?;
    let day = chat::bucket(created_at);
    let bucket = row.get("bucket");
    require(valid_id(channel) && bucket.is_none_or(|bucket| *bucket == Bson::Int64(day)))?;
    let files: Vec<_> = message.attachments.iter().map(|f| f.id.as_str()).collect();
    let edited = row.get_datetime("editedAt").ok().copied();
    let hash = if edited.is_some() {
        hash(&message_actions::edit_hash(seq, &message.content)?)?
    } else {
        hash(&chat::post_hash(
            &message.content,
            &files,
            message.reply_to,
        )?)?
    };
    let words = survey.layout.search_row(channel, seq, &message);
    let words = search_index::fingerprint(&words)?;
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
    if survey.words.remove(&(channel, seq)) != Some(words) {
        survey.note(
            search_index::SEARCH,
            "messages without their words, which --upgrade adds",
        );
    }
    let last = survey.last_message.entry(channel).or_insert(created_at);
    *last = created_at.max(*last);
    let message = Message {
        author,
        hash,
        edited,
        day,
    };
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
    let asked = match row.get("kind") {
        None => Asked::Post,
        Some(kind) => match kind.as_str() {
            Some("edit") => Asked::Edit,
            Some("delete") => Asked::Delete,
            Some("reactions") => Asked::RemoveReactions,
            _ => return Err(corrupt()),
        },
    };
    let hash = match row.contains_key("hash") {
        true => Some(hash(text(row, "hash")?)?),
        false => None,
    };
    let fields = row.len() - usize::from(hash.is_some());
    require(
        seq > 0
            && valid_id(nonce)
            && match asked {
                Asked::Post => {
                    fields == 2
                        || fields == 4
                            && text(row, "messageId")? == seq.to_string()
                            && row.get_i64("bucket").is_ok()
                }
                Asked::Edit | Asked::RemoveReactions => fields == 3,
                Asked::Delete => fields == 3 && hash.is_none(),
            },
    )?;
    if asked == Asked::RemoveReactions {
        let request = (survey.name(channel), survey.name(author), nonce.to_owned());
        survey.removals.insert(request, seq);
    }
    let receipt = MessageReceipt {
        asked,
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
            if let ForumWrite::Update { thread, revision } = write {
                let last = survey.thread_updates.entry(thread).or_default();
                if revision > last.0 {
                    *last = (revision, order);
                }
            }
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
    let (policy, joins) = rows::policy(survey.layout.scope, row).map_err(Error::custom)?;
    survey.joins = Some(joins);
    survey.direct = policy.allow_direct;
    Ok(())
}

/// Spent sign-in proofs. MongoDB deletes them once they expire, so nothing can
/// be said about one that is gone.
pub(in crate::worker) fn proofs(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let proof = text(id(row)?, "proof")?;
    exact(row, &survey.key(&[("proof", proof.into())]))?;
    require(row.len() == 2 && attachment::digest_text(proof) && row.get_datetime("expires").is_ok())
}

/// A time that soon stops to matter. Nothing else records it.
pub(in crate::worker) fn reaction_limits(
    survey: &mut Survey<'_>,
    row: &Document,
) -> MongoResult<()> {
    let member = text(id(row)?, "member")?;
    exact(row, &survey.key(&[("member", member.into())]))?;
    time(row, "until")?;
    require(row.len() == 2 && pairwise(member))?;
    let member = survey.name(member);
    survey.reactors.insert(member);
    Ok(())
}

pub(in crate::worker) fn read_states(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let member = text(id(row)?, "member")?;
    let key = rows::member_key(Member {
        scope: survey.layout.scope,
        id: member,
    });
    exact(row, &key)?;
    require(pairwise(member))?;
    let stored = read_state::stored(row).ok_or_else(corrupt)?;
    let positions = stored.positions.into_iter();
    let positions = positions.map(|(channel, read)| (survey.name(&channel), read));
    let reads = Reads {
        member: member.to_owned(),
        generation: stored.generation,
        empty: stored.empty,
        positions: positions.collect(),
    };
    survey.reads.push(reads);
    Ok(())
}

pub(in crate::worker) fn role_config(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    survey.config = Some(rows::role_config(survey.layout.scope, row).map_err(Error::custom)?);
    Ok(())
}

pub(in crate::worker) fn role_icons(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let role = text(id(row)?, "role")?;
    exact(row, &survey.key(&[("role", role.into())]))?;
    require(valid_id(role))?;
    let (icon, sound) = role_icon::stored(row)?;
    if !sound {
        survey.problem("role_icons", "an icon whose content changed");
    }
    survey.role_icons.insert(role.to_owned(), icon.to_owned());
    Ok(())
}

/// Digests of what signed-in members hold. Two members never share one.
pub(in crate::worker) fn sign_ins(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let id = text(id(row)?, "member")?;
    require(pairwise(id))?;
    let scope = survey.layout.scope;
    let (generations, keys) = self::sign_ins::survey(Member { scope, id }, row)?;
    for key in keys {
        if !survey.sign_in_keys.insert(key) {
            survey.problem("sign_ins", "one sign-in for two members");
        }
    }
    let member = survey.name(id);
    let found = generations
        .into_iter()
        .map(|generation| (member, generation));
    survey.sign_ins.extend(found);
    Ok(())
}

/// Later versions may add fields, and steps that this one does not know.
pub(in crate::worker) fn upgrades(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let (name, _) = upgrade::finished_step(row)?;
    exact(row, &survey.key(&[("upgrade", name.as_str().into())]))?;
    survey.upgrades.push(name);
    Ok(())
}

pub(in crate::worker) fn webhooks(survey: &mut Survey<'_>, row: &Document) -> MongoResult<()> {
    let webhook = Webhook::from_row(survey.layout.scope, row)?;
    survey.webhooks.push(webhook);
    Ok(())
}
