//! Finds the words of an automatic moderation rule in a text.
//!
//! As in Discord, case does not matter, `*` at the start or end of a word opens
//! that side, and without it only the whole word or phrase counts. Accents, the
//! width of letters, invisible characters and longer spaces make no difference
//! either. Only `ñ` stays a letter of its own, so that `ano` is not `año`.
//! An allowed word must have the accents of the text: one can block `papa` and
//! allow `papá`.
//!
//! One pass over the text finds all words of a list, whatever they are, so no
//! rule can make a check slow.
use super::{profiles, search_index::spaceless};
use std::collections::{BTreeSet, VecDeque};
use unicode_normalization::{
    char::{canonical_combining_class, compose},
    UnicodeNormalization,
};

/// Stands between two characters where a word begins or ends. A text cannot
/// hold it, because `fold` turns control characters into spaces.
const EDGE: char = '\u{1}';

/// Accents, frames around the letter before them, and signs for annotations.
fn accent(c: char) -> bool {
    !matches!(canonical_combining_class(c), 0 | 8)
        || matches!(c, '\u{488}' | '\u{489}' | '\u{1abe}' | '\u{20dd}'..='\u{20e0}'
            | '\u{20e2}'..='\u{20e4}' | '\u{a670}'..='\u{a672}' | '\u{fff9}'..='\u{fffb}')
}

/// A Japanese voicing mark.
fn voicing(c: char) -> bool {
    canonical_combining_class(c) == 8
}

/// What can complete the letter before it: Japanese voicing, or the vowel or the
/// end of a Korean syllable. Together they are another letter.
fn continues(c: char) -> bool {
    voicing(c) || matches!(c, '\u{1160}'..='\u{11ff}')
}

/// Whether it does so after this one, in a syllable of today's Korean. Behind
/// anything else it hides no word.
fn completes(before: char, c: char) -> bool {
    match c {
        '\u{1161}'..='\u{1175}' => matches!(before, '\u{1100}'..='\u{1112}'),
        '\u{11a8}'..='\u{11c2}' => matches!(before, '\u{1161}'..='\u{1175}'),
        // Only if there is such a letter. `ね` has no voiced form.
        c => voicing(c) && compose(before, c).is_some(),
    }
}

fn counts(c: char) -> usize {
    usize::from(c != EDGE && !accent(c))
}

/// A text as it is compared, with a space at both ends.
pub(super) fn fold(text: &str) -> Vec<char> {
    let seen = text
        .chars()
        .filter(|c| c.is_whitespace() || *c == '\u{2800}' || !profiles::blank(*c))
        // Whole words and phrases in one character. Written out, they would make a
        // text up to 18 times as long.
        .map(|c| match [c].into_iter().nfkd().nth(4) {
            Some(_) => ' ',
            None => c,
        });
    // `letter` is where the last letter is, before its accents.
    let (mut folded, mut last, mut letter) = (vec![' '], ' ', 0);
    // Whether `last` is a part of a Korean syllable without the rest.
    let mut alone = false;
    for c in seen.nfkd().flat_map(char::to_lowercase).chain([' ']) {
        let c = match c {
            'ı' => 'i',
            'ς' => 'σ',
            '\u{2800}' => ' ',
            c if c.is_whitespace() || c.is_control() => ' ',
            c => c,
        };
        if completes(last, c) {
            last = c;
        } else if voicing(c) {
            continue;
        } else if !accent(c) {
            if c == ' ' && last == ' ' {
                continue;
            }
            let [before, after] = [last, c].map(|c| c.is_alphanumeric() || voicing(c));
            let apart = alone || continues(c) || spaceless(last) || spaceless(c);
            if (before || after) && (apart || !(before && after)) {
                folded.push(EDGE);
            }
            alone = continues(c);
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

#[derive(Default)]
struct Node {
    /// Sorted by character.
    next: Vec<(char, usize)>,
    /// Where to go on when no `next` fits: the longest end of this path that also
    /// begins a word.
    fallback: usize,
    /// Letters of the longest word that ends here, or 0.
    longest: usize,
}

/// A list of words as an Aho-Corasick automaton.
struct Words {
    nodes: Vec<Node>,
    accents: bool,
}

impl Words {
    fn new(words: &[String], accents: bool) -> Self {
        let mut nodes = vec![Node::default()];
        for word in words.iter().filter_map(|word| pattern(word)) {
            let (mut at, mut length) = (0, 0);
            for c in word {
                if accent(c) && !accents {
                    continue;
                }
                length += counts(c);
                let new = nodes.len();
                at = match nodes[at].next.binary_search_by_key(&c, |next| next.0) {
                    Ok(found) => nodes[at].next[found].1,
                    Err(place) => {
                        nodes[at].next.insert(place, (c, new));
                        nodes.push(Node::default());
                        new
                    }
                };
            }
            nodes[at].longest = length;
        }
        let mut words = Self { nodes, accents };
        let mut waiting = VecDeque::from([0]);
        while let Some(at) = waiting.pop_front() {
            for (c, child) in words.nodes[at].next.clone() {
                if at != 0 {
                    let fallback = words.step(words.nodes[at].fallback, c);
                    words.nodes[child].fallback = fallback;
                    let inner = words.nodes[fallback].longest;
                    words.nodes[child].longest = words.nodes[child].longest.max(inner);
                }
                waiting.push_back(child);
            }
        }
        words
    }

    fn step(&self, mut at: usize, c: char) -> usize {
        loop {
            let node = &self.nodes[at];
            match node.next.binary_search_by_key(&c, |next| next.0) {
                Ok(found) => return node.next[found].1,
                Err(_) if at == 0 => return 0,
                Err(_) => at = node.fallback,
            }
        }
    }

    /// The longest word that ends at each place, as its first and last letter.
    fn found<'a>(&'a self, text: &'a [char]) -> impl Iterator<Item = (usize, usize)> + 'a {
        let (mut at, mut end) = (0, 0);
        text.iter().enumerate().filter_map(move |(place, &c)| {
            if accent(c) && !self.accents {
                return None;
            }
            at = self.step(at, c);
            end += counts(c);
            let length = self.nodes[at].longest;
            let unfinished = c != EDGE
                && text
                    .get(place + 1)
                    .is_some_and(|c| continues(*c) || (self.accents && accent(*c)));
            (length > 0 && !unfinished).then(|| (end - length, end))
        })
    }
}

/// The words of one rule, and those that make an exception.
pub(crate) struct WordFilter {
    words: Words,
    allowed: Words,
}

impl WordFilter {
    pub(super) fn new(words: &[String], allowed: &[String]) -> Self {
        Self {
            words: Words::new(words, false),
            allowed: Words::new(allowed, true),
        }
    }

    /// Whether the folded text has a word that no allowed one covers.
    pub(super) fn hits(&self, text: &[char]) -> bool {
        if self.words.found(text).next().is_none() {
            return false;
        }
        // Where the allowed words that end here or later begin.
        let mut covered = vec![usize::MAX; text.len() + 1];
        for (start, end) in self.allowed.found(text) {
            covered[end] = covered[end].min(start);
        }
        for end in (0..text.len()).rev() {
            covered[end] = covered[end].min(covered[end + 1]);
        }
        let hit = self
            .words
            .found(text)
            .any(|(start, end)| covered[end] > start);
        hit
    }
}

/// How many different members and roles the texts mention.
pub(super) fn mentions(texts: &[&str]) -> usize {
    let parts = texts.iter().flat_map(|text| text.split("<@").skip(1));
    let found = parts.filter_map(|part| {
        let (id, _) = part.split_once('>')?;
        // `<@!1>` is an older form of `<@1>`.
        let id = id.strip_prefix('!').unwrap_or(id);
        let digits = id.strip_prefix('&').unwrap_or(id);
        (!digits.is_empty() && digits.bytes().all(|b| b.is_ascii_digit())).then_some(id)
    });
    found.collect::<BTreeSet<_>>().len()
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn hits(words: &[&str], allowed: &[&str], text: &str) -> bool {
        let [words, allowed] =
            [words, allowed].map(|list| list.iter().map(|w| (*w).to_owned()).collect::<Vec<_>>());
        WordFilter::new(&words, &allowed).hits(&fold(text))
    }

    #[test]
    fn a_word_is_found_however_it_is_written() {
        for (word, found, not) in [
            (
                "cat",
                "Cat|a cat.|_cat_|cat's|**CAT**|x\ncat",
                "catch|wildcat|ca t|c.a.t",
            ),
            ("cat*", "catch|Catapult|CAttLE|cat", "wildcat|location"),
            ("*cat", "wildcat|copyCat|cat", "catch|location"),
            ("*cat*", "location|eduCation|cat", "ca t|act"),
            (
                "the mat",
                "on The  Mat!|the\n\u{2800}mat",
                "the mats|them at|bathe mat",
            ),
            ("cat", "ｃａｔ|𝐜𝐚𝐭|ⓒⓐⓣ|çåt|c\u{301}a\u{20dd}t", "ç|сat"),
            (
                "cat",
                "c\u{200b}at|c\u{ad}a\u{2060}t|c\u{e0061}at|\u{202e}cat|ca\u{fe0f}t",
                "c-at",
            ),
            ("çát", "cat|çát", "at"),
            ("c++", "c++|C++11|(c++)", "abc++|c+"),
            (
                "discord.gg/*",
                "https://discord.gg/abc|DISCORD.GG/x",
                "discord.gg",
            ),
            ("ano", "ANO|áno", "año|AÑO|an\u{303}o"),
            ("año", "AÑO|an\u{303}o|áñó", "ano"),
            ("ıstanbul", "İSTANBUL|istanbul", "stanbul"),
            ("坏", "你坏蛋|坏", "好"),
            ("*か*", "はか", "はが|か\u{3099}"),
            ("*しね*", "しね|しね\u{3099}|しね\u{ff9e}", "しま"),
            ("*시바*", "시바견|시바\u{1161}|시바\u{11ff}\u{11ff}", "시발"),
            ("ㅠㅠ", "ㅠㅠ|bad ㅠㅠ", "ㅠ|큐"),
            // A mark that belongs to no letter before it hides nothing.
            (
                "bad",
                "bad\u{3099}|bad\u{1161}|bad\u{11ff}|\u{11ff}bad|b\u{309a}ad",
                "bab",
            ),
            (
                "*bad*",
                "bad\u{3099}x|bad\u{1161}|xbad\u{11ff}|bad\u{309a}\u{309a}",
                "ba",
            ),
            (
                "bad",
                "b\u{488}ad|ba\u{489}d|b\u{fff9}a\u{fffa}d\u{fffb}|b\u{a670}ad",
                "b",
            ),
        ] {
            for text in found.split('|') {
                assert!(hits(&[word], &[], text), "{word} in {text:?}");
            }
            for text in not.split('|') {
                assert!(!hits(&[word], &[], text), "{word} not in {text:?}");
            }
        }
    }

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

    #[test]
    fn an_allowed_word_covers_only_itself() {
        assert!(!hits(
            &["*ass*"],
            &["class", "grass*"],
            "Class on GRASSland"
        ));
        assert!(hits(&["*ass*"], &["class"], "class, ass"));
        assert!(hits(&["*ass*"], &["class"], "classes"));
        assert!(!hits(&["bad"], &["*bad*"], "bad"));
        assert!(hits(&["kill you"], &["kill"], "kill you"));
        // It has to begin with the word or before it.
        assert!(hits(&["*ass*"], &["*ss*"], "ass"));
        // A word inside the beginning of another one.
        assert!(hits(&["*abcd*", "*bc*"], &[], "abcx"));
        // The longer of two words that end together counts.
        assert!(hits(&["you", "kill you"], &["you"], "kill you"));
        assert!(!hits(&["papa"], &["papá"], "Mi PAPÁ, papa\u{301}"));
        assert!(hits(&["papa"], &["papá"], "papá papa"));
        assert!(hits(&["papa"], &["papa"], "papá"));
    }

    #[test]
    fn mentions_count_once_for_each_member_and_role() {
        assert_eq!(mentions(&["<@1> <@!1> <@&1>", "<@1><@2>"]), 3);
        assert_eq!(mentions(&["<@> <@a> <@1 <#1> <@!> <@&> @1 <@-1>"]), 0);
    }

    /// The worst texts for the most rules. This build is not optimized.
    #[test]
    fn the_longest_text_and_the_most_words_stay_cheap() {
        let list = |stem: &str| -> Vec<String> {
            let word = |n: usize| format!("*{}{n:02}*", stem.repeat(56 / stem.len()));
            (0..100).map(word).collect()
        };
        let nested: Vec<_> = (0..100)
            .map(|n| format!("*{}*", "a".repeat(n % 58 + 1)))
            .collect();
        for (words, allowed, text) in [
            (list("a"), list("a"), "a".repeat(2_000)),
            (list("ab"), list("b"), "ab".repeat(1_000)),
            (nested.clone(), nested, "a".repeat(2_000)),
            // Four letters and two edges in one character.
            (list("(20)"), list("a"), "\u{2487}".repeat(2_000)),
        ] {
            let rules: Vec<_> = (0..6).map(|_| WordFilter::new(&words, &allowed)).collect();
            let once = || {
                let began = Instant::now();
                let folded = fold(&text);
                assert!(!rules.iter().any(|rule| rule.hits(&folded)));
                began.elapsed()
            };
            // Other work on the machine only makes it slower.
            let took = (0..5).map(|_| once()).min().unwrap();
            println!("{} letters: {took:?}", fold(&text).len());
            assert!(took < Duration::from_millis(200), "{took:?}");
        }
    }
}
