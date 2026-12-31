//! How the words of automatic moderation are read.
//!
//! As in Discord, case does not matter, `*` at the start or end of a word opens
//! that side, and without it only the whole word or phrase counts. Accents, the
//! width of letters, invisible characters and longer spaces make no difference
//! either. Only `ñ` stays a letter of its own, so that `ano` is not `año`.
use super::{profiles, search_index::spaceless};
use unicode_normalization::{char::canonical_combining_class, UnicodeNormalization};

/// Stands between two characters where a word begins or ends. A text cannot
/// hold it, because `fold` turns control characters into spaces.
const EDGE: char = '\u{1}';

/// Accents and frames around the letter before them.
fn accent(c: char) -> bool {
    !matches!(canonical_combining_class(c), 0 | 8)
        || matches!(c, '\u{20dd}'..='\u{20e0}' | '\u{20e2}'..='\u{20e4}')
}

/// Completes the letter before it: Japanese voicing, or the rest of a Korean
/// syllable. Those are other letters.
fn continues(c: char) -> bool {
    canonical_combining_class(c) == 8 || matches!(c, '\u{1160}'..='\u{11ff}')
}

fn counts(c: char) -> usize {
    usize::from(c != EDGE && !accent(c))
}

/// A text as it is compared, with a space at both ends.
fn fold(text: &str) -> Vec<char> {
    let seen = text
        .chars()
        .filter(|c| c.is_whitespace() || *c == '\u{2800}' || !profiles::blank(*c))
        // Whole phrases in one character, which would make a text 18 times as long.
        .map(|c| match c {
            '\u{fdfa}' | '\u{fdfb}' => ' ',
            other => other,
        });
    // `letter` is where the last letter is, before its accents.
    let (mut folded, mut last, mut letter) = (vec![' '], ' ', 0);
    for c in seen.nfkd().flat_map(char::to_lowercase).chain([' ']) {
        let c = match c {
            'ı' => 'i',
            'ς' => 'σ',
            '\u{2800}' => ' ',
            c if c.is_whitespace() || c.is_control() => ' ',
            c => c,
        };
        if !accent(c) && !continues(c) {
            if c == ' ' && last == ' ' {
                continue;
            }
            let [before, after] = [last, c].map(char::is_alphanumeric);
            let joined = before && after && !spaceless(last) && !spaceless(c);
            if (before || after) && !joined {
                folded.push(EDGE);
            }
            (last, letter) = (c, folded.len());
        } else if c == '\u{303}' && folded[letter] == 'n' {
            folded[letter] = 'ñ';
            continue;
        }
        folded.push(c);
    }
    folded
}

/// What to look for in a folded text, or `None` if the word has no letter or sign.
pub(super) fn pattern(word: &str) -> Option<Vec<char>> {
    let (rest, open_start) = word.strip_prefix('*').map_or((word, false), |w| (w, true));
    let (rest, open_end) = rest.strip_suffix('*').map_or((rest, false), |w| (w, true));
    let folded = fold(rest);
    let start = folded.iter().position(|c| *c != ' ')?;
    let end = folded.iter().rposition(|c| *c != ' ')?;
    let mut found = &folded[start..=end];
    if open_start {
        found = found.strip_prefix(&[EDGE]).unwrap_or(found);
    }
    if open_end {
        found = found.strip_suffix(&[EDGE]).unwrap_or(found);
    }
    found
        .iter()
        .any(|c| *c != ' ' && counts(*c) == 1)
        .then(|| found.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_word_needs_a_letter_or_a_sign() {
        for nothing in ["", "*", "**", " ", "* *", "\u{200b}", "*\u{301}*"] {
            assert!(pattern(nothing).is_none(), "{nothing:?}");
        }
        for (same, other) in [
            ("Cat", "ｃ\u{200b}A\u{ad}ｔ"),
            ("the  mat", " THE\u{2800}mat "),
            ("AÑO", "an\u{303}o"),
            ("*ı*", "*I*"),
        ] {
            assert_eq!(pattern(same).unwrap(), pattern(other).unwrap(), "{same}");
        }
        for (one, other) in [("cat", "cat*"), ("cat", "*cat"), ("ano", "año"), ("+", "*")] {
            assert_ne!(pattern(one), pattern(other), "{one} {other}");
        }
    }
}
