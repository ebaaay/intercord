//! Limits shared by every action of one member on another.

pub const MAX_REASON_CHARS: usize = 512;

/// Characters that would break or reorder the line the reason is shown in:
/// controls, direction marks and overrides, line and paragraph separators.
fn breaks_text(character: char) -> bool {
    character.is_control()
        || matches!(
            character,
            '\u{61c}'
                | '\u{200e}'
                | '\u{200f}'
                | '\u{2028}'..='\u{202e}'
                | '\u{2066}'..='\u{2069}'
        )
}

/// Characters that show nothing: spaces, fillers, joiners, selectors, tags.
fn invisible(character: char) -> bool {
    character.is_whitespace()
        || matches!(
            character,
            '\u{ad}'
                | '\u{34f}'
                | '\u{115f}'
                | '\u{1160}'
                | '\u{17b4}'
                | '\u{17b5}'
                | '\u{180b}'..='\u{180f}'
                | '\u{200b}'..='\u{200d}'
                | '\u{2060}'..='\u{206f}'
                | '\u{2800}'
                | '\u{3164}'
                | '\u{fe00}'..='\u{fe0f}'
                | '\u{feff}'
                | '\u{ffa0}'
                | '\u{e0000}'..='\u{e0fff}'
        )
}

/// The optional reason for a kick, timeout or its removal, as in Discord's
/// audit log: one line of 1 to 512 characters, with something to see in it.
/// The gateway checks the same rule. Both read `fixtures/moderation-reasons.json`.
pub fn valid_reason(value: &str) -> bool {
    value.chars().count() <= MAX_REASON_CHARS
        && !value.chars().any(breaks_text)
        && !value.chars().all(invisible)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reasons_are_one_visible_line() {
        for good in [
            "x",
            " spam ",
            "👩‍👩‍👧 in #general",
            &"é".repeat(512),
            "a\u{200b}",
        ] {
            assert!(valid_reason(good), "{good:?}");
        }
        for bad in [
            "",
            " ",
            "\u{200b}\u{3164}",
            "a\nb",
            "a\u{202e}b",
            &"é".repeat(513),
        ] {
            assert!(!valid_reason(bad), "{bad:?}");
        }
    }
}
