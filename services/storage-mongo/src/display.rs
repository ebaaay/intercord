//! Which names, descriptions and icon addresses a community may show.
//!
//! The gateway and the client apply the same rule, and the vectors in
//! `packages/protocol/community-text-vectors.json` test all three. A client
//! signs a member out when it cannot show the community's name, so nothing it
//! refuses may be saved.

pub(crate) const MAX_NAME: usize = 100;
pub(crate) const MAX_DESCRIPTION: usize = 160;
const MAX_ICON: usize = 2048;

/// Characters that a client refuses to show: control and direction characters
/// and line separators.
fn refused_by_clients(c: char) -> bool {
    c.is_control()
        || matches!(
            c,
            '\u{61c}' | '\u{200e}' | '\u{200f}' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}'
        )
}

/// Whether a new value may be saved. Lengths are UTF-16 code units, as the
/// client counts them.
pub(crate) fn displayable(value: &str, max: usize) -> bool {
    value == value.trim()
        && value.encode_utf16().count() <= max
        && !value.chars().any(|c| refused_by_clients(c) || hidden(c))
        && value.chars().any(|c| !blank(c))
}

/// Whether clients show a value that is already stored. An operator may have
/// written it, so this is less strict than `displayable`.
pub(crate) fn showable(value: &str, max: usize) -> bool {
    value.trim().chars().count() <= max
        && !value.chars().any(refused_by_clients)
        && value.chars().any(|c| !blank(c) && !hidden(c))
}

/// A stored name as clients can show it, without what they refuse.
pub(crate) fn shown_name(stored: &str) -> String {
    if showable(stored, MAX_NAME) {
        return stored.to_owned();
    }
    let clean = stored
        .chars()
        .map(|c| if refused_by_clients(c) { ' ' } else { c })
        .collect::<String>();
    let clean = clean.trim().chars().take(MAX_NAME).collect::<String>();
    if showable(&clean, MAX_NAME) {
        clean.trim().to_owned()
    } else {
        "Unnamed community".to_owned()
    }
}

/// An icon address that clients load: https, a lower-case ASCII host name that is
/// neither an IP address nor punycode, and no user, fragment or odd character.
pub(crate) fn showable_icon(value: &str) -> bool {
    let Some(rest) = value.strip_prefix("https://") else {
        return false;
    };
    let end = rest.find(['/', '?']).unwrap_or(rest.len());
    let (authority, path) = rest.split_at(end);
    let (host, port) = match authority.split_once(':') {
        Some((host, port)) => (host, Some(port)),
        None => (authority, None),
    };
    let labels = host.split('.').collect::<Vec<_>>();
    value.len() <= MAX_ICON
        && labels.len() > 1
        && labels.iter().all(|label| host_label(label))
        && labels
            .last()
            .is_some_and(|label| label.starts_with(|c: char| c.is_ascii_lowercase()))
        && port.is_none_or(|port| {
            !port.starts_with('0')
                && port.bytes().all(|byte| byte.is_ascii_digit())
                && port.parse::<u16>().is_ok()
        })
        && path_characters(path.as_bytes())
}

fn host_label(label: &str) -> bool {
    (1..=63).contains(&label.len())
        && !label.starts_with("xn--")
        && !label.starts_with('-')
        && !label.ends_with('-')
        && label
            .bytes()
            .all(|byte| matches!(byte, b'a'..=b'z' | b'0'..=b'9' | b'-'))
}

fn path_characters(path: &[u8]) -> bool {
    let mut rest = path;
    while let Some((byte, after)) = rest.split_first() {
        rest = match byte {
            b'%' if after.len() > 1 && after[..2].iter().all(u8::is_ascii_hexdigit) => &after[2..],
            b'%' => return false,
            _ if byte.is_ascii_alphanumeric() || b"._~!$&'()*+,;=:@/?-".contains(byte) => after,
            _ => return false,
        };
    }
    true
}

/// Shows nothing and has no use in a name. Two names could look the same.
fn hidden(c: char) -> bool {
    matches!(
        c,
        '\u{ad}'
            | '\u{115f}'
            | '\u{1160}'
            | '\u{200b}'
            | '\u{2060}'..='\u{206f}'
            | '\u{3164}'
            | '\u{feff}'
            | '\u{ffa0}'
            | '\u{fff0}'..='\u{fffb}'
            | '\u{1bca0}'..='\u{1bca3}'
            | '\u{1d173}'..='\u{1d17a}'
            | '\u{e0000}'..='\u{e0fff}'
    )
}

/// Needed beside a visible character, as in emoji and some scripts, but blank
/// alone.
fn blank(c: char) -> bool {
    c.is_whitespace()
        || matches!(
            c,
            '\u{34f}'
                | '\u{17b4}'
                | '\u{17b5}'
                | '\u{180b}'..='\u{180f}'
                | '\u{200c}'
                | '\u{200d}'
                | '\u{2800}'
                | '\u{fe00}'..='\u{fe0f}'
        )
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn the_shared_vectors_hold() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/community-text-vectors.json"
        ))
        .unwrap();
        for (field, max) in [("name", MAX_NAME), ("description", MAX_DESCRIPTION)] {
            for (list, expected) in [("accepted", true), ("refused", false)] {
                let cases = vectors[field][list].as_array().unwrap();
                assert!(!cases.is_empty());
                for case in cases.iter().chain(vectors["any"][list].as_array().unwrap()) {
                    let times = case["times"].as_u64().unwrap_or(1) as usize;
                    let value = case["value"].as_str().unwrap().repeat(times);
                    let why = &case["why"];
                    assert_eq!(displayable(&value, max), expected, "{field}: {why}");
                    // Whatever may be saved can also be shown.
                    assert!(!expected || showable(&value, max), "{field}: {why}");
                }
            }
        }
    }

    #[test]
    fn only_icons_that_clients_load_are_sound() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/community-text-vectors.json"
        ))
        .unwrap();
        for (list, expected) in [("accepted", true), ("refused", false)] {
            for icon in vectors["icon"][list].as_array().unwrap() {
                assert_eq!(showable_icon(icon.as_str().unwrap()), expected, "{icon}");
            }
        }
        let host = "https://intercord.test/";
        let longest = format!("{host}{}", "a".repeat(MAX_ICON - host.len()));
        assert!(showable_icon(&longest));
        assert!(!showable_icon(&(longest + "a")));
    }

    #[test]
    fn a_name_that_clients_refuse_is_shown_without_what_they_refuse() {
        for (stored, shown) in [
            ("Retro", "Retro"),
            (" Re\u{200b}tro ", " Re\u{200b}tro "),
            ("Re\u{202e}tro\n", "Re tro"),
            ("  \u{2067}Re\u{2067}tro\u{3000} ", "Re tro"),
            ("\u{202e}\u{3164}", "Unnamed community"),
            ("", "Unnamed community"),
            (&"a".repeat(101), &"a".repeat(100)),
        ] {
            assert_eq!(shown_name(stored), shown, "{stored:?}");
            assert!(showable(&shown_name(stored), MAX_NAME));
        }
    }

    #[test]
    fn stored_names_may_be_older_than_the_rules_for_saving() {
        let vectors: Value = serde_json::from_str(include_str!(
            "../../../packages/protocol/community-text-vectors.json"
        ))
        .unwrap();
        let long = "\u{1f600}".repeat(100);
        let names = vectors["stored"]["names"].as_array().unwrap();
        for name in names
            .iter()
            .filter_map(Value::as_str)
            .chain([long.as_str()])
        {
            assert!(
                showable(name, MAX_NAME) && !displayable(name, MAX_NAME),
                "{name:?}"
            );
        }
        for name in [
            "",
            " ",
            "\u{feff}",
            "\u{3164}",
            "\u{200d}",
            "a\nb",
            "a\u{202e}b",
            &"a".repeat(101),
        ] {
            assert!(!showable(name, MAX_NAME), "{name:?}");
        }
    }
}
