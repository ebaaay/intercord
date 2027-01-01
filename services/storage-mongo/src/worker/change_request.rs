//! Durable receipts and rate limits shared by settings changes.
use super::{corrupt, dispatch::Context, moderation::duplicate_key, rows, Failure, Reply};
use crate::{attempt::Attempt, CompareMiss, Store, StoreError};
use mongodb::{
    bson::{doc, Bson, DateTime, Document},
    error::{Error, Result as MongoResult},
};
use serde_json::{json, Value};
use sha2::{Digest as _, Sha256};

pub(super) struct Request<'a> {
    id: &'a str,
    event: &'static str,
    action: &'static str,
    intent: String,
}

/// What a request asked for. A repeat must ask for the same.
pub(super) fn intent(action: &str, content: &Value) -> String {
    hex::encode(Sha256::digest(json!([action, content]).to_string()))
}

impl<'a> Request<'a> {
    pub(super) fn new(
        id: &'a str,
        event: &'static str,
        action: &'static str,
        content: &Value,
    ) -> Self {
        Self {
            id,
            event,
            action,
            intent: intent(action, content),
        }
    }

    fn key(&self, store: &Store<'_>) -> Document {
        let mut key = rows::key(store.scope);
        key.insert("event", self.event);
        key.insert("request", self.id);
        key
    }

    pub(super) fn completed(
        &self,
        ctx: &mut Context<'_>,
        answer: impl FnOnce(&Document) -> MongoResult<Value>,
    ) -> MongoResult<Option<Reply>> {
        let Some(row) = ctx.store.read(ctx.session, "audit", self.key(ctx.store))? else {
            return Ok(None);
        };
        if row.get_str("event") != Ok(self.event) {
            return Err(corrupt());
        }
        let reply = answer(&row)?;
        if row.get_str("actor") != Ok(&ctx.actor.member)
            || row.get_i64("actorGeneration") != Ok(ctx.actor.revision)
            || row.get_str("intent") != Ok(&self.intent)
        {
            return Ok(Some(Err(Failure::Conflict)));
        }
        // An ambiguous commit from this attempt still needs voice invalidation.
        if ctx
            .store
            .attempt
            .as_ref()
            .is_some_and(Attempt::may_have_committed)
        {
            return Err(Error::custom(StoreError::CommitUnknown));
        }
        Ok(Some(Ok(reply)))
    }

    /// Every change makes each connected client read again.
    pub(super) fn check_limit(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        let written = doc! {
            "_id.origin": ctx.store.scope.origin, "_id.community": ctx.store.scope.community_id,
            // The index on the audit log starts with this field.
            "channel": Bson::Null, "actor": &ctx.actor.member, "event": self.event,
        };
        Ok(ctx
            .store
            .write_limited(ctx.session, "audit", &written, 0, DateTime::now())?
            .map_or(Ok(()), |limit| Err(Failure::RateLimited(limit))))
    }

    pub(super) fn record(&self, ctx: &mut Context<'_>, details: Document) -> MongoResult<()> {
        let mut row = doc! {
            "_id": self.key(ctx.store), "event": self.event, "action": self.action,
            "intent": &self.intent, "actor": &ctx.actor.member,
            "actorGeneration": ctx.actor.revision, "createdAt": DateTime::now(),
        };
        row.extend(details);
        ctx.store
            .db
            .collection::<Document>("audit")
            .insert_one(row)
            .session(&mut *ctx.session)
            .run()
            .map_err(|error| {
                if duplicate_key(&error) {
                    Error::custom(CompareMiss)
                } else {
                    error
                }
            })?;
        Ok(())
    }
}
