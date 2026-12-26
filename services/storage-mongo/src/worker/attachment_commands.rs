//! The attachment commands. `attachment.rs` holds the rules and storage.
use super::{
    access::{Access, Policy},
    attachment,
    attachment_objects::AttachmentObjects,
    attachment_usage, corrupt,
    dispatch::{member, Context, Feature, MemberCommand},
    schema::{collection, indexed, Index, Kind},
    wire::{request, Digest},
    Failure, Reply,
};
use intercord_storage::roles;
use mongodb::{bson::Document, error::Result as MongoResult};
use serde::Deserialize;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AttachmentUpload {
    pub session: Digest,
    pub channel: String,
    pub nonce: String,
    pub filename: String,
    #[serde(rename = "contentType")]
    pub content_type: String,
    pub data: String,
    #[serde(default)]
    pub scoped: bool,
}

request!(
    AttachmentUpload,
    "attachment_upload",
    optional: ["scoped"],
    example: { "session": "b".repeat(64), "channel": "general", "nonce": "n1", "filename": "a.txt",
        "contentType": "text/plain", "data": "YQ==", "scoped": false }
);

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AttachmentGet {
    pub session: Digest,
    pub attachment: String,
}

request!(
    AttachmentGet,
    "attachment_get",
    optional: [],
    example: { "session": "b".repeat(64), "attachment":
        "att-ca978112ca1bbdcafac231b39a23dc4da786eff8147c4e72b9807785afee48bb" }
);

pub(super) const FEATURE: Feature = Feature {
    commands: &[member::<AttachmentGet>(), member::<AttachmentUpload>()],
    collections: &[
        collection("attachment_nonces"),
        attachment_usage::COLLECTION,
        indexed(
            "attachments",
            &[
                // What a clean-up looks for. Reading every row would hold up
                // the worker's other requests.
                Index {
                    keys: &[
                        ("_id.origin", 1),
                        ("_id.community", 1),
                        ("revoked", 1),
                        ("removeAfter", 1),
                        ("state", 1),
                        ("createdAt", 1),
                    ],
                    kind: Kind::Plain,
                    required: true,
                },
                // Which uploads share a file.
                Index {
                    keys: &[("_id.origin", 1), ("_id.community", 1), ("sha256", 1)],
                    kind: Kind::Plain,
                    required: true,
                },
            ],
        ),
    ],
};

/// Post files in the channel that the upload is for.
pub(super) struct UploadChannel(String);

impl Policy for UploadChannel {
    const ACCESS: Access = Access::Permission;
    type Granted = ();

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<(), Failure>> {
        Ok(
            if attachment::channel_allows(ctx, &self.0, roles::can_attach)? {
                Ok(())
            } else {
                Err(Failure::Denied)
            },
        )
    }
}

/// Read the channel that the stored attachment belongs to, and have uploaded
/// the file oneself while no message uses it.
pub(super) struct StoredAttachment(String);

impl Policy for StoredAttachment {
    const ACCESS: Access = Access::Permission;
    type Granted = Document;

    fn check(&self, ctx: &mut Context<'_>) -> MongoResult<Result<Document, Failure>> {
        let key = attachment::key(ctx.store, &self.0);
        let Some(row) = ctx.store.read(ctx.session, "attachments", key)? else {
            return Ok(Err(Failure::Denied));
        };
        if row.get_bool("revoked").map_err(|_| corrupt())? {
            return Ok(Err(Failure::Denied));
        }
        let channel = row.get_str("channel").map_err(|_| corrupt())?;
        if !attachment::channel_allows(ctx, channel, roles::can_read)? {
            return Ok(Err(Failure::Denied));
        }
        let author = row.get_str("author").map_err(|_| corrupt())?;
        if !attachment::attached(&row)? && author != ctx.actor.member {
            return Ok(Err(Failure::Denied));
        }
        Ok(Ok(row))
    }
}

impl MemberCommand for AttachmentUpload {
    type Input = attachment::Upload;
    type Policy = UploadChannel;

    fn prepare(self) -> Result<(Digest, attachment::Upload), Failure> {
        let upload = attachment::Upload::new(attachment::UploadRequest {
            channel: self.channel,
            nonce: self.nonce,
            filename: self.filename,
            content_type: self.content_type,
            data: self.data,
            scoped: self.scoped,
        })?;
        Ok((self.session, upload))
    }

    const HAS_SLOW_PART: bool = true;

    fn needs_slow_part(
        input: &attachment::Upload,
        ctx: &mut Context<'_>,
        (): (),
    ) -> MongoResult<bool> {
        attachment::is_new_object(ctx, input)
    }

    fn slow_part(
        input: &attachment::Upload,
        objects: Option<&AttachmentObjects>,
    ) -> Result<(), Failure> {
        attachment::write(input, objects)
    }

    fn policy(input: &attachment::Upload) -> UploadChannel {
        UploadChannel(input.channel().to_owned())
    }

    fn run(input: &attachment::Upload, ctx: &mut Context<'_>, (): ()) -> MongoResult<Reply> {
        attachment::upload(ctx, input)
    }
}

impl MemberCommand for AttachmentGet {
    type Input = Self;
    type Policy = StoredAttachment;

    fn prepare(self) -> Result<(Digest, Self), Failure> {
        if !attachment::attachment_id(&self.attachment) {
            return Err(Failure::Invalid);
        }
        Ok((self.session, self))
    }

    fn policy(input: &Self) -> StoredAttachment {
        StoredAttachment(input.attachment.clone())
    }

    fn run(_: &Self, ctx: &mut Context<'_>, row: Document) -> MongoResult<Reply> {
        attachment::get(ctx, &row)
    }
}

#[cfg(test)]
mod tests {
    use super::super::dispatch::{commands, offline};
    use super::*;
    use serde_json::json;

    /// Decoding a large file takes long, so it must not happen for a caller
    /// without a session.
    #[test]
    fn a_file_is_decoded_only_for_a_session() {
        offline(|worker| {
            let command = commands().find(|command| command.op == "attachment_upload");
            let mut request = (command.unwrap().example)();
            for (field, value, error) in [
                ("data", "not base64", "unauthorized"),
                ("filename", "", "invalid"),
            ] {
                request[field] = json!(value);
                let reply = worker.dispatch("attachment_upload", request.to_string().as_bytes());
                assert_eq!(reply.unwrap_or_else(Failure::reply)["error"], error);
            }
        });
    }
}
