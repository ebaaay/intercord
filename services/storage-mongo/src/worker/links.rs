//! Which link of a text gets a card.
//!
//! The first `https` link to a site by its name. As in Discord, a link in `<…>`,
//! in code or in a spoiler has none. Discord's own addresses have none here,
//! because they lead to messages and invites that a card would say nothing about.
//! `packages/protocol/link-vectors.json` has the cases, which the client shares.
use super::mentions::outside_code;
use std::ops::Range;

const SCHEME: &str = "https://";
/// What `intercord-unfurl` accepts.
const MAX_BYTES: usize = 2_048;
const OWN: [&str; 3] = ["discord.com", "discord.gg", "discordapp.com"];

pub(super) fn first_link(text: &str) -> Option<&str> {
    // Spaces in place of what cannot hold a link, so that all places stay the same.
    let mut open = vec![b' '; text.len()];
    for part in outside_code(text) {
        let start = part.as_ptr() as usize - text.as_ptr() as usize;
        open[start..start + part.len()].copy_from_slice(part.as_bytes());
    }
    for spoiler in spoilers(&open) {
        open[spoiler].fill(b' ');
    }
    let open = String::from_utf8(open).ok()?;
    open.match_indices(SCHEME).find_map(|(start, _)| {
        let rest = &open[start..];
        let end = rest.find(|c: char| c.is_whitespace() || c == '<' || c == '>');
        let end = end.unwrap_or(rest.len());
        if open[..start].ends_with('<') && rest[end..].starts_with('>') {
            return None;
        }
        let link = trimmed(&rest[..end]);
        cardworthy(link).then(|| &text[start..start + link.len()])
    })
}

/// Each `||…||` with its bars. One without an end is only text.
fn spoilers(text: &[u8]) -> Vec<Range<usize>> {
    let bars = |from: usize| {
        let found = text[from..].windows(2).position(|pair| pair == b"||");
        found.map(|at| from + at)
    };
    let (mut found, mut at) = (Vec::new(), 0);
    while let Some(start) = bars(at) {
        let Some(end) = bars(start + 2) else {
            break;
        };
        found.push(start..end + 2);
        at = end + 2;
    }
    found
}

/// Without the punctuation of the sentence around it. A closing bracket belongs to
/// the link only if it was opened there. The brackets are counted once, because a
/// text can have hundreds of links with a thousand brackets behind them.
fn trimmed(mut link: &str) -> &str {
    let count = |wanted: char| link.chars().filter(|c| *c == wanted).count();
    let (opened, mut closed) = (count('('), count(')'));
    while let Some(last) = link.chars().next_back() {
        match last {
            '.' | ',' | ':' | ';' | '!' | '?' | '"' | '\'' | ']' | '*' | '_' | '~' | '|' => {}
            ')' if closed > opened => closed -= 1,
            _ => break,
        }
        link = &link[..link.len() - last.len_utf8()];
    }
    link
}

fn cardworthy(link: &str) -> bool {
    let Some(rest) = link.strip_prefix(SCHEME) else {
        return false;
    };
    let host = rest.split(['/', '?', '#', '\\']).next().unwrap_or("");
    let host = host.to_ascii_lowercase();
    let label = |label: &str| {
        (1..=63).contains(&label.len())
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
            && !label.starts_with('-')
            && !label.ends_with('-')
    };
    let own = |own: &&str| {
        let before = host.strip_suffix(*own);
        before.is_some_and(|before| before.is_empty() || before.ends_with('.'))
    };
    link.len() <= MAX_BYTES
        // The last two are spaces to the client or the gateway, which would refuse
        // the whole page for such a link.
        && !link.chars().any(|c| c.is_control() || matches!(c, '\u{180e}' | '\u{feff}'))
        && host.len() <= 253
        && host.contains('.')
        && host.split('.').all(label)
        // An address in numbers ends in one. No name does.
        && host.rsplit('.').next().is_some_and(|last| !last.starts_with(|c: char| c.is_ascii_digit()))
        && !OWN.iter().any(own)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        text: String,
        link: Option<String>,
    }

    #[test]
    fn the_shared_cases_hold() {
        let cases = include_str!("../../../../packages/protocol/link-vectors.json");
        let cases: Vec<Case> = serde_json::from_str(cases).unwrap();
        assert!(cases.len() > 25);
        for case in cases {
            assert_eq!(
                first_link(&case.text),
                case.link.as_deref(),
                "{}",
                case.text
            );
        }
    }

    #[test]
    fn a_link_has_a_largest_length_and_strange_text_is_no_trouble() {
        let longest = format!("https://example.org/{}", "a".repeat(MAX_BYTES - 20));
        assert_eq!(first_link(&longest), Some(longest.as_str()));
        assert_eq!(first_link(&format!("{longest}a")), None);
        // Places stay right behind characters of several bytes, in code and outside.
        for before in ["🟩 ", "`🟩` ", "||漢|| ", "\\` ", "```é "] {
            let text = format!("{before}https://example.org/漢 ");
            assert_eq!(first_link(&text), Some("https://example.org/漢"), "{text}");
        }
        for text in [
            "https://",
            "||||",
            "|||",
            "<https://",
            "https://.",
            "https://a..b/",
        ] {
            assert_eq!(first_link(text), None, "{text}");
        }
        assert_eq!(first_link(&"https://".repeat(250)), None);
        // The longest message with the most brackets to take away. Counting them again
        // for each one took minutes for a page of fifty.
        let brackets = format!("{}{}", "https://".repeat(125), ")".repeat(1_000));
        let started = std::time::Instant::now();
        for _ in 0..50 {
            assert_eq!(first_link(&brackets), None);
        }
        assert!(started.elapsed().as_secs() < 10, "{:?}", started.elapsed());
    }
}
