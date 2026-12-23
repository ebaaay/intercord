//! Durable channel and category catalog validation.
//!
//! The catalog is deliberately independent from message storage. A later
//! adapter can keep the same revisioned logical contract while routing message
//! history by channel and time bucket.

pub const MAX_CHANNELS: usize = 200;
pub const MAX_REVISION: i64 = (1_i64 << 53) - 1;
pub const MAX_NAME_CHARS: usize = 100;
pub const MAX_TOPIC_CHARS: usize = 1024;
pub const MAX_SLOWMODE_SECONDS: u32 = 21_600;

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Channel {
    pub id: String,
    pub name: String,
    pub kind: String,
    pub parent_id: Option<String>,
    pub position: u16,
    pub topic: Option<String>,
    pub slowmode_seconds: u32,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Catalog {
    pub revision: i64,
    pub channels: Vec<Channel>,
}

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

/// Validate a catalog and require a contiguous, unique global ordering.
///
/// Categories may contain text or announcement channels. A channel can be
/// uncategorized by using a null parent, which preserves Discord's valid
/// top-level channel shape. Categories cannot have parents or topics, and
/// slowmode applies only to message-bearing channels.
pub fn validate(catalog: &Catalog) -> Result<(), &'static str> {
    if !(0..=MAX_REVISION).contains(&catalog.revision)
        || catalog.channels.is_empty()
        || catalog.channels.len() > MAX_CHANNELS
    {
        return Err("invalid channel catalog bounds");
    }

    let mut ids = std::collections::HashSet::new();
    let mut positions = std::collections::HashSet::new();
    let mut categories = std::collections::HashSet::new();
    let mut message_channels = 0;
    for channel in &catalog.channels {
        if !valid_id(&channel.id)
            || !valid_text(&channel.name, MAX_NAME_CHARS)
            || !ids.insert(channel.id.as_str())
            || !positions.insert(channel.position)
            || channel.position as usize >= catalog.channels.len()
            || channel.slowmode_seconds > MAX_SLOWMODE_SECONDS
        {
            return Err("invalid channel");
        }
        match channel.kind.as_str() {
            "category" => {
                if channel.parent_id.is_some()
                    || channel.topic.is_some()
                    || channel.slowmode_seconds != 0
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
                {
                    return Err("invalid channel topic");
                }
                message_channels += 1;
            }
            _ => return Err("invalid channel type"),
        }
    }
    if positions.len() != catalog.channels.len() || message_channels == 0 {
        return Err("invalid channel ordering");
    }
    for channel in &catalog.channels {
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

    fn catalog() -> Catalog {
        Catalog {
            revision: 0,
            channels: vec![
                Channel {
                    id: "start".into(),
                    name: "Start here".into(),
                    kind: "category".into(),
                    parent_id: None,
                    position: 0,
                    topic: None,
                    slowmode_seconds: 0,
                },
                Channel {
                    id: "general".into(),
                    name: "general".into(),
                    kind: "text".into(),
                    parent_id: Some("start".into()),
                    position: 1,
                    topic: Some("Talk about games".into()),
                    slowmode_seconds: 5,
                },
            ],
        }
    }

    #[test]
    fn accepts_categories_text_channels_and_slowmode() {
        assert!(validate(&catalog()).is_ok());
        let mut value = catalog();
        value.channels[1].kind = "announcement".into();
        value.channels[1].topic = None;
        assert!(validate(&value).is_ok());
    }

    #[test]
    fn rejects_duplicate_or_sparse_positions() {
        let mut value = catalog();
        value.channels[1].position = 0;
        assert!(validate(&value).is_err());
        value.channels[1].position = 2;
        assert!(validate(&value).is_err());
    }

    #[test]
    fn rejects_unknown_parent_and_category_metadata() {
        let mut value = catalog();
        value.channels[1].parent_id = Some("missing".into());
        assert!(validate(&value).is_err());
        let mut value = catalog();
        value.channels[0].topic = Some("wrong".into());
        assert!(validate(&value).is_err());
    }
}
