//! Validation for the ordered channel metadata stored in the role aggregate.

use crate::roles::Channel;

pub const MAX_CHANNELS: usize = 200;
pub const MAX_NAME_CHARS: usize = 100;
pub const MAX_TOPIC_CHARS: usize = 1024;
pub const MAX_SLOWMODE_SECONDS: u32 = 21_600;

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

pub fn validate_metadata(channels: &[Channel]) -> Result<(), &'static str> {
    if channels.is_empty() || channels.len() > MAX_CHANNELS {
        return Err("invalid channel catalog bounds");
    }
    let mut ids = std::collections::HashSet::new();
    let mut positions = std::collections::HashSet::new();
    let mut categories = std::collections::HashSet::new();
    for channel in channels {
        if !valid_id(&channel.id)
            || !valid_text(&channel.name, MAX_NAME_CHARS)
            || !ids.insert(channel.id.as_str())
            || !positions.insert(channel.position)
            || channel.position as usize >= channels.len()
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
                {
                    return Err("invalid category");
                }
                categories.insert(channel.id.as_str());
            }
            "text" | "announcement" => {
                if channel
                    .topic
                    .as_ref()
                    .is_some_and(|topic| !valid_text(topic, MAX_TOPIC_CHARS))
                    || !matches!(channel.permissions_mode.as_str(), "custom" | "category")
                    || channel.permissions_mode == "category" && channel.parent_id.is_none()
                {
                    return Err("invalid channel metadata");
                }
            }
            _ => return Err("invalid channel type"),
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
}
