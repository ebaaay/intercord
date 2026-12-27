//! Validation for the ordered channel metadata stored in the role aggregate.

use crate::roles::{Channel, ForumConfig, ForumTag};

pub const MAX_CHANNELS: usize = 200;
pub const MAX_NAME_CHARS: usize = 100;
pub const MAX_TOPIC_CHARS: usize = 1024;
pub const MAX_SLOWMODE_SECONDS: u32 = 21_600;
pub const MAX_FORUM_GUIDELINES_CHARS: usize = 2000;
pub const MAX_FORUM_TAGS: usize = 20;
pub const MAX_FORUM_TAG_NAME_CHARS: usize = 40;

fn valid_id(value: &str) -> bool {
    (1..=128).contains(&value.len())
        && value
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'))
}

fn valid_text(value: &str, max: usize) -> bool {
    let trimmed = value.trim();
    !trimmed.is_empty()
        && trimmed.chars().count() <= max
        && !value.chars().any(|character| {
            character.is_control()
                || matches!(character, '\u{061c}' | '\u{200e}' | '\u{200f}')
                || ('\u{202a}'..='\u{202e}').contains(&character)
                || ('\u{2066}'..='\u{2069}').contains(&character)
                || matches!(character, '\u{2028}' | '\u{2029}')
        })
}

pub fn valid_forum_tag_id(value: &str) -> bool {
    valid_id(value)
}

pub fn valid_forum(forum: &ForumConfig) -> bool {
    if !valid_text(&forum.guidelines, MAX_FORUM_GUIDELINES_CHARS)
        || !(1..=MAX_FORUM_TAGS).contains(&forum.tags.len())
    {
        return false;
    }
    let mut ids = std::collections::HashSet::new();
    let mut names = std::collections::HashSet::new();
    forum.tags.iter().all(|tag: &ForumTag| {
        valid_id(&tag.id)
            && valid_text(&tag.name, MAX_FORUM_TAG_NAME_CHARS)
            && !(tag.required && tag.restricted)
            && ids.insert(tag.id.as_str())
            && names.insert(tag.name.trim().to_lowercase())
    })
}

/// What one channel must be by itself. Its place among the others is checked by
/// [`validate_metadata`].
pub(crate) fn validate_channel(channel: &Channel) -> Result<(), &'static str> {
    if !valid_id(&channel.id)
        || !valid_text(&channel.name, MAX_NAME_CHARS)
        || channel.slowmode_seconds > MAX_SLOWMODE_SECONDS
    {
        return Err("invalid channel");
    }
    match channel.kind.as_str() {
        "category" => {
            if channel.parent_id.is_some()
                || channel.topic.is_some()
                || channel.slowmode_seconds != 0
                || channel.permissions_mode != "custom"
                || channel.forum.is_some()
            {
                return Err("invalid category");
            }
        }
        "text" | "announcement" | "voice" => {
            if channel.forum.is_some()
                || channel
                    .topic
                    .as_ref()
                    .is_some_and(|topic| !valid_text(topic, MAX_TOPIC_CHARS))
                || channel.kind == "voice" && channel.slowmode_seconds != 0
                || !matches!(channel.permissions_mode.as_str(), "custom" | "category")
                || channel.permissions_mode == "category" && channel.parent_id.is_none()
            {
                return Err("invalid channel metadata");
            }
        }
        "forum" => {
            if !channel.forum.as_ref().is_some_and(valid_forum)
                || channel
                    .topic
                    .as_ref()
                    .is_some_and(|topic| !valid_text(topic, MAX_TOPIC_CHARS))
                || !matches!(channel.permissions_mode.as_str(), "custom" | "category")
                || channel.permissions_mode == "category" && channel.parent_id.is_none()
            {
                return Err("invalid forum metadata");
            }
        }
        _ => return Err("invalid channel type"),
    }
    Ok(())
}

pub fn validate_metadata(channels: &[Channel]) -> Result<(), &'static str> {
    if channels.is_empty() || channels.len() > MAX_CHANNELS {
        return Err("invalid channel catalog bounds");
    }
    let mut ids = std::collections::HashSet::new();
    let mut positions = std::collections::HashSet::new();
    let mut categories = std::collections::HashSet::new();
    for channel in channels {
        if !ids.insert(channel.id.as_str())
            || !positions.insert(channel.position)
            || channel.position as usize >= channels.len()
        {
            return Err("invalid channel");
        }
        validate_channel(channel)?;
        if channel.kind == "category" {
            categories.insert(channel.id.as_str());
        }
    }
    if positions.len() != channels.len() {
        return Err("invalid channel ordering");
    }
    for channel in channels {
        if channel.kind != "category"
            && channel
                .parent_id
                .as_deref()
                .is_some_and(|parent| !categories.contains(parent))
        {
            return Err("unknown channel category");
        }
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn catalog() -> Vec<Channel> {
        vec![
            Channel {
                id: "start".into(),
                name: "Start here".into(),
                kind: "category".into(),
                parent_id: None,
                position: 0,
                topic: None,
                slowmode_seconds: 0,
                permissions_mode: "custom".into(),
                overwrites: vec![],
                forum: None,
            },
            Channel {
                id: "general".into(),
                name: "general".into(),
                kind: "text".into(),
                parent_id: Some("start".into()),
                position: 1,
                topic: Some("Talk about games".into()),
                slowmode_seconds: 5,
                permissions_mode: "category".into(),
                overwrites: vec![],
                forum: None,
            },
        ]
    }

    #[test]
    fn accepts_categories_text_channels_and_slowmode() {
        assert!(validate_metadata(&catalog()).is_ok());
        let mut value = catalog();
        value[1].kind = "announcement".into();
        value[1].topic = None;
        assert!(validate_metadata(&value).is_ok());
    }

    #[test]
    fn accepts_audio_only_voice_channels_without_slowmode() {
        let mut value = catalog();
        value.push(Channel {
            id: "voice".into(),
            name: "Voice".into(),
            kind: "voice".into(),
            parent_id: Some("start".into()),
            position: 2,
            topic: Some("Audio room".into()),
            slowmode_seconds: 0,
            permissions_mode: "category".into(),
            overwrites: vec![],
            forum: None,
        });
        assert!(validate_metadata(&value).is_ok());
        value[2].slowmode_seconds = 1;
        assert!(validate_metadata(&value).is_err());
    }

    #[test]
    fn rejects_duplicate_or_sparse_positions() {
        let mut value = catalog();
        value[1].position = 0;
        assert!(validate_metadata(&value).is_err());
        value[1].position = 2;
        assert!(validate_metadata(&value).is_err());
    }

    #[test]
    fn rejects_unknown_parent_and_category_metadata() {
        let mut value = catalog();
        value[1].parent_id = Some("missing".into());
        assert!(validate_metadata(&value).is_err());
        let mut value = catalog();
        value[0].topic = Some("wrong".into());
        assert!(validate_metadata(&value).is_err());
    }

    fn forum() -> Channel {
        Channel {
            id: "help".into(),
            name: "Help".into(),
            kind: "forum".into(),
            parent_id: Some("start".into()),
            position: 2,
            topic: Some("Questions".into()),
            slowmode_seconds: 0,
            permissions_mode: "category".into(),
            overwrites: vec![],
            forum: Some(ForumConfig {
                guidelines: "Read before posting.".into(),
                tags: vec![
                    ForumTag {
                        id: "bug".into(),
                        name: "Bug".into(),
                        required: true,
                        restricted: false,
                    },
                    ForumTag {
                        id: "verified".into(),
                        name: "Verified".into(),
                        required: false,
                        restricted: true,
                    },
                ],
            }),
        }
    }

    #[test]
    fn accepts_bounded_forum_metadata_and_rejects_invalid_tags() {
        let mut value = catalog();
        value.push(forum());
        assert!(validate_metadata(&value).is_ok());

        let mut missing = value.clone();
        missing[2].forum = None;
        assert!(validate_metadata(&missing).is_err());

        let mut non_forum = catalog();
        non_forum[1].forum = forum().forum;
        assert!(validate_metadata(&non_forum).is_err());

        let mut duplicate = value.clone();
        duplicate[2].forum.as_mut().unwrap().tags[1].id = "bug".into();
        assert!(validate_metadata(&duplicate).is_err());

        let mut duplicate_name = value.clone();
        duplicate_name[2].forum.as_mut().unwrap().tags[1].name = "  bUg ".into();
        assert!(validate_metadata(&duplicate_name).is_err());

        let mut exclusive = value.clone();
        exclusive[2].forum.as_mut().unwrap().tags[1].required = true;
        assert!(validate_metadata(&exclusive).is_err());

        let mut empty = value.clone();
        empty[2].forum.as_mut().unwrap().tags.clear();
        assert!(validate_metadata(&empty).is_err());

        let mut too_many = value.clone();
        too_many[2].forum.as_mut().unwrap().tags = (0..21)
            .map(|i| ForumTag {
                id: format!("tag-{i}"),
                name: format!("Tag {i}"),
                required: false,
                restricted: false,
            })
            .collect();
        assert!(validate_metadata(&too_many).is_err());

        let mut long_guidelines = value.clone();
        long_guidelines[2].forum.as_mut().unwrap().guidelines = "x".repeat(2001);
        assert!(validate_metadata(&long_guidelines).is_err());

        let mut bad_guidelines = value;
        bad_guidelines[2].forum.as_mut().unwrap().guidelines = "bad\u{202e}text".into();
        assert!(validate_metadata(&bad_guidelines).is_err());
    }
}
