//! Reads a few plain-text fields from an HTML page. Nothing is rendered or run.
use html5gum::{DefaultEmitter, Token, Tokenizer};

const TITLE_CHARS: usize = 256;
const DESCRIPTION_CHARS: usize = 512;
const SITE_NAME_CHARS: usize = 100;

#[derive(Debug, Default, PartialEq, Eq)]
pub struct Page {
    pub title: Option<String>,
    pub description: Option<String>,
    pub site_name: Option<String>,
    /// As written in the page, unchecked. Never leaves this process.
    pub image: Option<String>,
}

/// Meta names in order of preference. The first usable value of the first name wins.
const TITLE: &[&str] = &["og:title", "twitter:title"];
const DESCRIPTION: &[&str] = &["og:description", "twitter:description", "description"];
const SITE_NAME: &[&str] = &["og:site_name"];
const IMAGE: &[&str] = &[
    "og:image:secure_url",
    "og:image",
    "og:image:url",
    "twitter:image",
    "twitter:image:src",
];

/// The best value so far, with its place in the list of names.
struct Best<T>(usize, Option<T>);

impl<T> Best<T> {
    fn new() -> Self {
        Self(usize::MAX, None)
    }

    fn offer(&mut self, names: &[&str], name: &str, value: impl FnOnce() -> Option<T>) {
        let Some(rank) = names.iter().position(|known| *known == name) else {
            return;
        };
        if rank < self.0 {
            if let Some(value) = value() {
                *self = Self(rank, Some(value));
            }
        }
    }
}

pub fn read(html: &[u8]) -> Page {
    let mut emitter = DefaultEmitter::default();
    // Keeps markup inside scripts, styles and titles as text.
    emitter.naively_switch_states(true);

    let (mut title, mut description) = (Best::new(), Best::new());
    let (mut site_name, mut image) = (Best::new(), Best::new());
    let mut title_tag: Option<Vec<u8>> = None;
    let mut in_title = false;

    for Ok(token) in Tokenizer::new_with_emitter(html, emitter) {
        match token {
            Token::StartTag(tag) if tag.name.as_slice() == b"title" => {
                in_title = title_tag.is_none();
                if in_title {
                    title_tag = Some(Vec::new());
                }
            }
            Token::String(text) if in_title => {
                if let Some(title) = &mut title_tag {
                    title.extend_from_slice(&text);
                }
            }
            Token::EndTag(_) => in_title = false,
            Token::StartTag(tag) if tag.name.as_slice() == b"meta" => {
                let attribute = |name: &[u8]| tag.attributes.get(name).map(|value| &value[..]);
                let Some(content) = attribute(b"content") else {
                    continue;
                };
                for key in [attribute(b"property"), attribute(b"name")] {
                    let Some(key) = key.and_then(|key| std::str::from_utf8(key).ok()) else {
                        continue;
                    };
                    let key = key.trim().to_ascii_lowercase();
                    title.offer(TITLE, &key, || clean(content, TITLE_CHARS));
                    description.offer(DESCRIPTION, &key, || clean(content, DESCRIPTION_CHARS));
                    site_name.offer(SITE_NAME, &key, || clean(content, SITE_NAME_CHARS));
                    image.offer(IMAGE, &key, || {
                        let url = std::str::from_utf8(content).ok()?.trim();
                        (!url.is_empty() && url.len() <= crate::fetch::MAX_URL)
                            .then(|| url.to_owned())
                    });
                }
            }
            _ => {}
        }
    }

    Page {
        title: title
            .1
            .or_else(|| title_tag.and_then(|title| clean(&title, TITLE_CHARS))),
        description: description.1,
        site_name: site_name.1,
        image: image.1,
    }
}

/// One line of visible text with at most `max` characters, or nothing.
fn clean(raw: &[u8], max: usize) -> Option<String> {
    let mut text = Vec::with_capacity(max + 2);
    let mut space = false;
    for c in String::from_utf8_lossy(raw).chars() {
        if c.is_whitespace() {
            space = !text.is_empty();
        } else if !hidden(c) {
            if space {
                text.push(' ');
                space = false;
            }
            text.push(c);
            if text.len() > max {
                text.truncate(max - 1);
                text.push('…');
                break;
            }
        }
    }
    // Joiners and variation selectors are fine inside a word but show nothing alone.
    let visible = |c: &char| !matches!(c, '\u{200c}' | '\u{200d}' | '\u{fe00}'..='\u{fe0f}');
    text.iter().any(visible).then(|| text.into_iter().collect())
}

/// Controls, direction overrides, blank fillers, broken UTF-8, private use and noncharacters.
fn hidden(c: char) -> bool {
    c.is_control()
        || c as u32 & 0xfffe == 0xfffe
        || matches!(c,
            '\u{ad}' | '\u{34f}' | '\u{61c}' | '\u{115f}' | '\u{1160}' | '\u{17b4}' | '\u{17b5}'
            | '\u{180b}'..='\u{180f}' | '\u{200b}' | '\u{200e}' | '\u{200f}'
            | '\u{202a}'..='\u{202e}' | '\u{2060}'..='\u{206f}' | '\u{2800}' | '\u{3164}'
            | '\u{e000}'..='\u{f8ff}' | '\u{fdd0}'..='\u{fdef}' | '\u{feff}' | '\u{ffa0}'
            | '\u{fff0}'..='\u{fffd}' | '\u{e0000}'..='\u{10ffff}')
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::{Duration, Instant};

    fn title(html: &str) -> Option<String> {
        read(html.as_bytes()).title
    }

    #[test]
    fn reads_the_preferred_fields() {
        let page = read(
            br#"<!doctype html><html><head><title>Tag</title>
            <META NAME="Description" CONTENT="Plain">
            <meta name="twitter:title" content="Card">
            <meta property="og:title" content="Tom &amp; &lt;b&gt;Jerry&lt;/b&gt;">
            <meta property="og:title" content="Second">
            <meta property="og:description" content="  Two
                lines ">
            <meta property="og:site_name" content="Example">
            <meta property="og:image" content=" /a.png?x=1&amp;y=2 ">"#,
        );
        assert_eq!(page.title.as_deref(), Some("Tom & <b>Jerry</b>"));
        assert_eq!(page.description.as_deref(), Some("Two lines"));
        assert_eq!(page.site_name.as_deref(), Some("Example"));
        assert_eq!(page.image.as_deref(), Some("/a.png?x=1&y=2"));
    }

    #[test]
    fn ignores_markup_inside_scripts_comments_and_empty_values() {
        let page = read(
            br#"<script>"<meta property='og:title' content='script'>"</script>
            <!-- <meta property="og:title" content="comment"> -->
            <meta property="og:title" content=" &#8203; "><title>Real</title>
            <svg><title>Icon</title></svg>"#,
        );
        assert_eq!(page.title.as_deref(), Some("Real"));
        assert_eq!(read(b"<p>Nothing here</p>"), Page::default());
        assert_eq!(read(b""), Page::default());
    }

    #[test]
    fn removes_hidden_and_reordering_characters() {
        assert_eq!(
            title(
                "<title>a\u{202e}b\u{0}\u{7}c\u{200b}\u{2066}d\u{feff}\u{e0041}\u{2028}e</title>"
            ),
            Some("abcd e".into())
        );
        assert_eq!(title("<title>\u{200d}\u{fe0f}\u{200e}</title>"), None);
        // Family emoji and Persian text need their joiners.
        let joined = "\u{1f468}\u{200d}\u{1f469} \u{645}\u{6cc}\u{200c}\u{62e}";
        assert_eq!(
            title(&format!("<title>{joined}</title>")),
            Some(joined.into())
        );
    }

    #[test]
    fn survives_bad_utf8() {
        let page = read(b"<title>Caf\xe9 \xff\xfe\xf0\x9f ok</title>");
        assert_eq!(page.title.as_deref(), Some("Caf ok"));
        assert_eq!(read(b"<title>\xff\xfe\xc0\x80</title>").title, None);
    }

    #[test]
    fn cuts_long_text_between_characters() {
        let exact = "é".repeat(TITLE_CHARS);
        assert_eq!(
            title(&format!("<title>{exact}</title>")),
            Some(exact.clone())
        );
        let long = title(&format!("<title>{exact}x</title>")).unwrap();
        assert_eq!(long.chars().count(), TITLE_CHARS);
        assert!(long.ends_with("é…"));
    }

    #[test]
    fn broken_and_hostile_html_stays_in_bounds() {
        let size = crate::fetch::MAX_PAGE;
        let started = Instant::now();
        for unit in [
            "<",
            "<title>",
            "<title",
            "</title",
            "<!--",
            "<a b='",
            "<meta ",
            "<meta property=og:title content=x",
            "&",
            "&#x",
            "&notit;",
            "<script>",
            "<![CDATA[",
            "\0",
            "<meta property=og:title content='&#x202e;'>",
            "\"'><",
        ] {
            read(unit.repeat(size / unit.len()).as_bytes());
        }
        let mut attributes = String::from("<meta property=og:title content=ok");
        for index in 0.. {
            if attributes.len() > size {
                break;
            }
            attributes.push_str(&format!(" a{index}"));
        }
        attributes.push('>');
        assert_eq!(title(&attributes).as_deref(), Some("ok"));
        let mut state = 1u32;
        let noise: Vec<u8> = (0..size)
            .map(|_| {
                state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                b"<>/=\"'&;!-amt \xff\x00"[(state >> 24) as usize % 16]
            })
            .collect();
        read(&noise);
        assert!(started.elapsed() < Duration::from_secs(20));
        assert_eq!(title("<title>Open").as_deref(), Some("Open"));
    }
}
