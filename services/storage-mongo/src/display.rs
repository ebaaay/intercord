//! Which names and descriptions a community may show.
//!
//! The gateway and the client apply the same rule, and the vectors in
//! `packages/protocol/community-text-vectors.json` test all three. A client
//! signs a member out when it cannot show the community's name, so nothing it
//! refuses may be saved.

pub(crate) const MAX_NAME: usize = 100;
pub(crate) const MAX_DESCRIPTION: usize = 160;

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
    fn stored_names_may_be_older_than_the_rules_for_saving() {
        for name in [" Retro ", "Re\u{200b}tro", &"\u{1f600}".repeat(100)] {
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
