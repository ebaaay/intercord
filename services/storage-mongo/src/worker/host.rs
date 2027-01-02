//! What the host tells anyone: its identity, limits and branding.
use super::{
    dispatch::{public, Feature, Host, PublicCommand},
    schema::collection,
    verify::survey::read,
    wire::request,
    Failure, Reply,
};
use serde::Deserialize;
use serde_json::json;

pub(super) const FEATURE: Feature = Feature {
    commands: &[public::<Ping>(), public::<Settings>()],
    collections: &[collection("community_settings", read::community_settings)],
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Ping {}

request!(Ping, "ping", optional: [], example: {});

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Settings {}

request!(Settings, "settings", optional: [], example: {});

impl PublicCommand for Ping {
    fn run(self, host: &Host<'_>) -> Reply {
        let direct = host.ready().map_err(|_| Failure::Unavailable)?;
        let mut reply = json!({"ok":true, "origin":host.scope().origin,
                    "communityId":host.scope().community_id, "direct":direct,
                    "historyPagination":1, "deadlines":1, "profiles":1, "invites":1, "messageAttachments":1, "attachmentDimensions":1,
                    "forumPagination":1, "memberDirectory":1, "messageActions":1, "messageReactions":1,
                    "messagePins":1, "messageMentions":1, "mentionCounts":1, "messageWindow":1, "messagePolls":1, "linkPreviews":1, "discordMentions":1,
                    "readState":1, "textThreads":{"version":1,"private":1,"rights":1,"messages":1}, "auditLog":1, "autoModeration":1, "typing":1, "communityIcon":1, "roleIcons":1, "customEmoji":1, "expressions":1, "stickers":1, "messageStickers":1, "communityBanner":1, "memberRoles":{"version":1},
                    "discordApi":{"version":1,"guildId":super::discord_guild::guild_id(host.scope())},
                    "attachmentLimits":{"version":1,
                        "maxFileBytes": host.attachment_limits().max_file_bytes,
                        "maxFilesPerMessage": host.attachment_limits().max_files_per_message}});
        // The questions for new members, and what each of them answered.
        reply["onboarding"] = json!(1);
        // `after`, `bots` and `discord_post`, and the commands of bots.rs.
        reply["bots"] = json!(1);
        // The field of that name in `discord_post`.
        reply["allowedMentions"] = json!(1);
        // `voice_admit` knows cameras and screens, and `directory` who may share one.
        reply["voicePictures"] = json!(1);
        // Not before `--upgrade` has added the older messages.
        if host.offers_search() {
            reply["messageSearch"] = json!(1);
        }
        // Not before `--upgrade`, before which no thread closes by itself.
        if host.offers_auto_archive() {
            reply["textThreads"]["autoArchive"] = json!(1);
        }
        // Not before `--upgrade`, after which no older worker can read this community.
        if host.offers_stages() {
            reply["stageChannels"] = json!(1);
        }
        Ok(reply)
    }
}

impl PublicCommand for Settings {
    fn run(self, host: &Host<'_>) -> Reply {
        let settings = host.settings()?;
        let mut branding = serde_json::Map::from_iter([("version".to_owned(), json!(1))]);
        if let Some(description) = settings.description {
            branding.insert("description".to_owned(), json!(description));
        }
        if let Some(icon) = settings.icon {
            branding.insert("icon".to_owned(), json!(icon));
        }
        Ok(json!({
            "ok": true,
            "name": settings.name,
            "branding": branding,
            "icon": host.icon_hash()?
        }))
    }
}
