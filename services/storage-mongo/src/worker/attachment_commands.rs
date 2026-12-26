//! The attachment commands. `attachment.rs` holds the rules and storage.
use super::{attachment, wire::Digest, Reply, Worker};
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

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct AttachmentGet {
    pub session: Digest,
    pub attachment: String,
}

impl Worker<'_> {
    pub(super) fn attachment_upload(
        &self,
        AttachmentUpload {
            session,
            channel,
            nonce,
            filename,
            content_type,
            data,
            scoped,
        }: AttachmentUpload,
    ) -> Reply {
        attachment::upload(
            self,
            session,
            attachment::UploadRequest {
                channel,
                nonce,
                filename,
                content_type,
                data,
                scoped,
            },
        )
    }

    pub(super) fn attachment_get(
        &mut self,
        AttachmentGet {
            session,
            attachment,
        }: AttachmentGet,
    ) -> Reply {
        attachment::get(self, session, attachment)
    }
}
