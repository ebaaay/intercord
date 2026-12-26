//! Reads a few plain-text fields from an HTML page. Nothing is rendered or run.
use html5gum::{
    emitters::callback::{CallbackEmitter, CallbackEvent},
    Span, Tokenizer,
};
use icu_properties::{
    props::{GeneralCategory, GeneralCategoryGroup},
    CodePointMapData,
};
use std::convert::Infallible;

const TITLE_CHARS: usize = 256;
const DESCRIPTION_CHARS: usize = 512;
const SITE_NAME_CHARS: usize = 100;
/// Marks and joiners after one character. Real writing systems need up to four or five.
const MAX_MARKS: usize = 5;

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
struct Best(usize, Option<String>);

impl Default for Best {
    fn default() -> Self {
        Self(usize::MAX, None)
    }
}

impl Best {
    fn offer(&mut self, names: &[&str], name: &str, value: impl FnOnce() -> Option<String>) {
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
    let mut reader = Reader::default();
    // Returns nothing for every event. The tokenizer queues what a callback returns, and it can
    // report several errors for each byte.
    let mut emitter = CallbackEmitter::new(|event: CallbackEvent<'_>, _: Span<()>| {
        reader.event(event);
        None::<Infallible>
    });
    // Keeps markup inside scripts, styles and titles as text.
    emitter.naively_switch_states(true);
    let Ok(()) = Tokenizer::new_with_emitter(html, emitter).finish();

    let title_tag = reader.title_tag;
    Page {
        title: reader
            .title
            .1
            .or_else(|| title_tag.and_then(|title| clean(&title, TITLE_CHARS))),
        description: reader.description.1,
        site_name: reader.site_name.1,
        image: reader.image.1,
    }
}

const CONTENT: usize = 0;
const ATTRIBUTES: [&[u8]; 3] = [b"content", b"property", b"name"];

#[derive(Default)]
struct Reader {
    title: Best,
    description: Best,
    site_name: Best,
    image: Best,
    /// The text of the first title tag.
    title_tag: Option<Vec<u8>>,
    in_title: bool,
    in_meta: bool,
    /// Values of `ATTRIBUTES` in the current meta tag, and which one is being read.
    values: [Option<Vec<u8>>; 3],
    current: Option<usize>,
}

impl Reader {
    fn event(&mut self, event: CallbackEvent<'_>) {
        match event {
            CallbackEvent::OpenStartTag { name } => {
                self.in_meta = name == b"meta";
                self.values = Default::default();
                self.current = None;
                if name == b"title" {
                    self.in_title = self.title_tag.is_none();
                    self.title_tag.get_or_insert_default();
                }
            }
            CallbackEvent::AttributeName { name } if self.in_meta => {
                // The first attribute of a name counts, even without a value.
                self.current = ATTRIBUTES
                    .iter()
                    .position(|known| *known == name)
                    .filter(|index| self.values[*index].is_none());
                if let Some(index) = self.current {
                    self.values[index] = Some(Vec::new());
                }
            }
            CallbackEvent::AttributeValue { value } => {
                if let Some(index) = self.current {
                    self.values[index]
                        .get_or_insert_default()
                        .extend_from_slice(value);
                }
            }
            CallbackEvent::CloseStartTag { .. } => {
                if std::mem::take(&mut self.in_meta) {
                    self.meta();
                }
                self.current = None;
            }
            CallbackEvent::EndTag { .. } => self.in_title = false,
            CallbackEvent::String { value } if self.in_title => {
                if let Some(title) = &mut self.title_tag {
                    title.extend_from_slice(value);
                }
            }
            _ => {}
        }
    }

    fn meta(&mut self) {
        let Some(content) = &self.values[CONTENT] else {
            return;
        };
        for key in self.values[CONTENT + 1..].iter().flatten() {
            let Ok(key) = std::str::from_utf8(key) else {
                continue;
            };
            let key = key.trim().to_ascii_lowercase();
            self.title
                .offer(TITLE, &key, || clean(content, TITLE_CHARS));
            self.description
                .offer(DESCRIPTION, &key, || clean(content, DESCRIPTION_CHARS));
            self.site_name
                .offer(SITE_NAME, &key, || clean(content, SITE_NAME_CHARS));
            self.image.offer(IMAGE, &key, || {
                let url = std::str::from_utf8(content).ok()?.trim();
                (!url.is_empty() && url.len() <= crate::fetch::MAX_URL).then(|| url.to_owned())
            });
        }
    }
}

/// One line of visible text with at most `max` characters, or nothing.
fn clean(raw: &[u8], max: usize) -> Option<String> {
    let mut text = Vec::with_capacity(max + 2);
    let mut space = false;
    let mut marks = 0;
    let categories = CodePointMapData::<GeneralCategory>::new();
    for c in String::from_utf8_lossy(raw).chars() {
        if c.is_whitespace() {
            space = !text.is_empty();
            marks = 0;
        } else if !hidden(c) {
            // Piled up without a limit, marks cover the lines above and below.
            let joiner = matches!(c, '\u{200c}' | '\u{200d}');
            if joiner || GeneralCategoryGroup::Mark.contains(categories.get(c)) {
                marks += 1;
                if marks > MAX_MARKS {
                    continue;
                }
            } else {
                marks = 0;
            }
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
            | '\u{fff0}'..='\u{fffd}' | '\u{1bca0}'..='\u{1bca3}' | '\u{1d173}'..='\u{1d17a}' | '\u{e0000}'..='\u{10ffff}')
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
    fn the_first_attribute_of_a_name_counts() {
        let first = "<meta property=og:title property=og:image content=a content=b>";
        assert_eq!(title(first).as_deref(), Some("a"));
        let empty = "<meta property=og:title content content=b><title>Tag</title>";
        assert_eq!(title(empty).as_deref(), Some("Tag"));
        // Attributes of an end tag belong to nothing.
        let end = "<meta property=og:title></p content=a><meta content=b><p content=c>";
        assert_eq!(read(end.as_bytes()), Page::default());
    }

    #[test]
    fn limits_marks_on_one_character() {
        let pile = "\u{301}".repeat(50);
        let kept = "\u{301}".repeat(MAX_MARKS);
        assert_eq!(
            title(&format!("<title>a{pile}b {pile}c</title>")),
            Some(format!("a{kept}b {kept}c"))
        );
        // A joiner or a hidden character does not start a new count.
        let mixed = "\u{301}\u{200d}\u{200b}".repeat(50);
        let text = title(&format!("<title>a{mixed}b</title>")).unwrap();
        assert_eq!(text.chars().count(), 2 + MAX_MARKS);
        // Hebrew, Burmese, Tibetan, Vietnamese and an emoji keep every mark.
        let real = "\u{5d1}\u{5bc}\u{5b0}\u{5e8}\u{5b5}\u{591} \u{1019}\u{103c}\u{103e}\u{1031}\u{102c}\u{1004}\u{103a}\u{1038} \
                    \u{f56}\u{f66}\u{f92}\u{fb2}\u{f74}\u{f56} e\u{302}\u{301} \u{2764}\u{fe0f}\u{200d}\u{1f525}";
        assert_eq!(title(&format!("<title>{real}</title>")), Some(real.into()));
    }

    #[test]
    fn removes_hidden_and_reordering_characters() {
        assert_eq!(
            title(
                "<title>a\u{202e}b\u{0}\u{7}c\u{200b}\u{2066}d\u{feff}\u{e0041}\u{1bca0}\u{1bca3}\u{1d173}\u{1d17a}\u{2028}e</title>"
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

    /// Pages of the full size, each made to be expensive in its own way.
    fn hostile_pages() -> Vec<(String, Vec<u8>)> {
        let size = crate::fetch::MAX_PAGE;
        let mut pages = Vec::new();
        for unit in [
            "\0",
            "<",
            "<\0",
            "<a>",
            "</a>",
            "</a \0=\0>",
            "<title>",
            "<title",
            "</title",
            "<!--",
            "<!---->",
            "<!doctype>",
            "<?a?>",
            "<a b='",
            "<a b b>",
            "<meta ",
            "<meta property=og:title content=x",
            "&",
            "&#x",
            "&#0;",
            "&notit;",
            "<script>",
            "<![CDATA[",
            "<meta property=og:title content='&#x202e;'>",
            "\"'><",
        ] {
            pages.push((unit.into(), unit.repeat(size / unit.len()).into_bytes()));
        }
        for start in [
            "<title>",
            "<!--",
            "<script>",
            "<a ",
            "<a b='",
            "<meta property=og:title content='",
        ] {
            for fill in *b"x\0\xff" {
                let mut page = start.as_bytes().to_vec();
                page.resize(size - 2, fill);
                page.extend(b"'>");
                pages.push((format!("{start} and {fill:#x}"), page));
            }
        }
        let mut attributes = String::from("<meta property=og:title content=ok");
        for index in 0.. {
            if attributes.len() > size - 16 {
                break;
            }
            attributes.push_str(&format!(" a{index}"));
        }
        attributes.push('>');
        assert_eq!(title(&attributes).as_deref(), Some("ok"));
        pages.push(("attributes".into(), attributes.into_bytes()));
        let mut state = 1u32;
        let noise = (0..size)
            .map(|_| {
                state = state.wrapping_mul(1664525).wrapping_add(1013904223);
                b"<>/=\"'&;!-amt \xff\x00"[(state >> 24) as usize % 16]
            })
            .collect();
        pages.push(("noise".into(), noise));
        pages
    }

    /// The unit allows 64 MiB for the whole process, with up to 4 MiB for the image.
    #[test]
    fn hostile_pages_stay_within_memory_and_time() {
        let mut worst = (0, String::new());
        for (name, page) in hostile_pages() {
            let started = Instant::now();
            let used = crate::memory::peak(|| drop(read(&page)));
            let took = started.elapsed();
            println!("{:>9} bytes {took:>9.1?} {name:?}", used);
            // Unoptimized and next to other tests. A release build is many times faster.
            assert!(took < Duration::from_secs(5), "{name:?} took {took:?}");
            worst = worst.max((used, name));
        }
        assert!(worst.0 < 16 * 1024 * 1024, "{worst:?}");
        assert_eq!(title("<title>Open").as_deref(), Some("Open"));
    }
}
