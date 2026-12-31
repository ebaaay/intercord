//! The width and height of attached pictures, so that a client can keep room for
//! one before it has loaded it.
//!
//! `measure` reads the header and the orientation, and decodes nothing. A picture
//! that it cannot read is stored without dimensions, and its upload is not
//! refused for that.
//!
//! `attachment_dimensions` has one small row for each picture. The rows of
//! `attachments` can hold whole files, which a page of messages must not read,
//! and an older worker refuses a message with a field that it does not know.
use super::{
    attachment::{self, Reference},
    chat::{exact_key, Message},
    corrupt, ClientSession, Document, MongoResult, Store,
};
use mongodb::bson::doc;
use serde::Serialize;
use std::collections::HashMap;

pub(super) const DIMENSIONS: &str = "attachment_dimensions";
/// The limits of services/media.
const MAX_SIDE: u32 = 16_384;
const MAX_PIXELS: u32 = 40_000_000;

/// As the picture is shown, so after the orientation in its EXIF data.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub(super) struct Dimensions {
    width: u32,
    height: u32,
}

impl Dimensions {
    fn new(width: u32, height: u32) -> Option<Self> {
        let sides = 1..=MAX_SIDE;
        // Two such sides cannot overflow.
        (sides.contains(&width) && sides.contains(&height) && width * height <= MAX_PIXELS)
            .then_some(Self { width, height })
    }

    /// The caller checks the key.
    pub(super) fn from_row(row: &Document) -> MongoResult<Self> {
        let side = |name| {
            let side = row.get_i32(name).ok();
            side.and_then(|side| u32::try_from(side).ok())
        };
        side("width")
            .zip(side("height"))
            .filter(|_| row.len() == 3)
            .and_then(|(width, height)| Self::new(width, height))
            .ok_or_else(corrupt)
    }
}

/// Whether the client shows files of this type as pictures.
fn is_picture(content_type: &str) -> bool {
    matches!(content_type, "image/png" | "image/jpeg" | "image/webp")
}

/// The dimensions of a file that has the format its type names.
pub(super) fn measure(content_type: &str, bytes: &[u8]) -> Option<Dimensions> {
    let Header {
        width,
        height,
        exif,
    } = match content_type {
        "image/png" => png(bytes),
        "image/jpeg" => jpeg(bytes),
        "image/webp" => webp(bytes),
        _ => None,
    }?;
    // These four put the first row of pixels on the left or the right side.
    if matches!(exif.and_then(orientation), Some(5..=8)) {
        Dimensions::new(height, width)
    } else {
        Dimensions::new(width, height)
    }
}

/// The sides as they are stored, and the EXIF data that may turn them.
struct Header<'a> {
    width: u32,
    height: u32,
    exif: Option<&'a [u8]>,
}

/// The orientation from 1 to 8. Damaged data has none, as in services/media and
/// the client, and the first entry decides.
fn orientation(exif: &[u8]) -> Option<u32> {
    // Belongs to JPEG only, but some programs write it into the other formats too.
    let data = exif.strip_prefix(b"Exif\0\0").unwrap_or(exif);
    let big = match data.first_chunk()? {
        b"II\x2a\0" => false,
        b"MM\0\x2a" => true,
        _ => return None,
    };
    let short = |at: usize| {
        let bytes = *data.get(at..)?.first_chunk()?;
        Some(if big {
            u16::from_be_bytes(bytes)
        } else {
            u16::from_le_bytes(bytes)
        })
    };
    let long = |at: usize| {
        let bytes = *data.get(at..)?.first_chunk()?;
        Some(if big {
            u32::from_be_bytes(bytes)
        } else {
            u32::from_le_bytes(bytes)
        })
    };
    let start = usize::try_from(long(4)?).ok()?;
    // At most 65,535 entries, and the first one past the end stops this.
    for entry in 0..usize::from(short(start)?) {
        let at = start + 2 + entry * 12;
        if short(at)? == 0x0112 {
            let value = match (short(at + 2)?, long(at + 4)?) {
                (3, 1) => short(at + 8)?.into(),
                (4, 1) => long(at + 8)?,
                _ => return None,
            };
            return (1..=8).contains(&value).then_some(value);
        }
    }
    None
}

fn png(bytes: &[u8]) -> Option<Header<'_>> {
    let header = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")?;
    // Five more bytes of the header and its checksum follow.
    let [a, b, c, d, e, f, g, h, _, _, _, _, _, _, _, _, _, chunks @ ..] = header else {
        return None;
    };
    Some(Header {
        width: u32::from_be_bytes([*a, *b, *c, *d]),
        height: u32::from_be_bytes([*e, *f, *g, *h]),
        exif: png_exif(chunks),
    })
}

/// It may stand before or after the pixels. Each step moves forward.
fn png_exif(mut rest: &[u8]) -> Option<&[u8]> {
    loop {
        let (length, tail) = rest.split_first_chunk()?;
        let (name, tail) = tail.split_first_chunk::<4>()?;
        let length = usize::try_from(u32::from_be_bytes(*length)).ok()?;
        let (data, tail) = tail.split_at_checked(length)?;
        // The checksum.
        rest = tail.get(4..)?;
        match name {
            b"eXIf" => return Some(data),
            b"IEND" => return None,
            _ => {}
        }
    }
}

/// Walks over the segments before the pixels. Each step moves forward.
fn jpeg(bytes: &[u8]) -> Option<Header<'_>> {
    let mut rest = bytes.strip_prefix(b"\xff\xd8")?;
    let (mut sides, mut exif) = (None, None);
    while let Some((marker, data, next)) = segment(rest) {
        // Of these, DHT, JPG and DAC are no frames.
        let frame = matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc);
        if frame && sides.is_none() {
            let [_, a, b, c, d, _, ..] = *data else {
                return None;
            };
            sides = Some((u16::from_be_bytes([c, d]), u16::from_be_bytes([a, b])));
        } else if marker == 0xe1 && exif.is_none() && data.starts_with(b"Exif\0\0") {
            exif = Some(data);
        }
        rest = next;
    }
    let (width, height) = sides?;
    Some(Header {
        width: width.into(),
        height: height.into(),
        exif,
    })
}

/// The marker and the content of a segment, and what follows it.
fn segment(bytes: &[u8]) -> Option<(u8, &[u8], &[u8])> {
    let after = bytes.strip_prefix(b"\xff")?;
    // More of these may fill the space before a marker.
    let marker = after.iter().position(|byte| *byte != 0xff)?;
    let (marker, after) = after[marker..].split_first()?;
    // Markers without a length, the end, and the pixels.
    if matches!(marker, 0x00 | 0x01 | 0xd0..=0xda) {
        return None;
    }
    let length = u16::from_be_bytes(*after.first_chunk()?);
    let (segment, next) = after.split_at_checked(length.into())?;
    // The length counts its own two bytes.
    Some((*marker, segment.get(2..)?, next))
}

/// The first chunk is the canvas, or the only frame.
fn webp(bytes: &[u8]) -> Option<Header<'_>> {
    let (size, rest) = bytes.strip_prefix(b"RIFF")?.split_first_chunk()?;
    if usize::try_from(u32::from_le_bytes(*size)).ok()? != rest.len() {
        return None;
    }
    let (name, data, rest) = webp_chunk(rest.strip_prefix(b"WEBP")?)?;
    let mut exif = None;
    let (width, height) = match (name, data) {
        (b"VP8X", &[_, _, _, _, a, b, c, d, e, f]) => {
            // Only a file with a canvas has room for it.
            let mut chunks = std::iter::successors(webp_chunk(rest), |chunk| webp_chunk(chunk.2));
            exif = chunks.find(|chunk| chunk.0 == b"EXIF").map(|chunk| chunk.1);
            (
                u32::from_le_bytes([a, b, c, 0]) + 1,
                u32::from_le_bytes([d, e, f, 0]) + 1,
            )
        }
        // Two bits of each side say how to scale it. The first bit is not set in a key frame.
        (b"VP8 ", &[tag, _, _, 0x9d, 0x01, 0x2a, a, b, c, d, ..]) if tag & 1 == 0 => (
            (u16::from_le_bytes([a, b]) & 0x3fff).into(),
            (u16::from_le_bytes([c, d]) & 0x3fff).into(),
        ),
        (b"VP8L", &[0x2f, a, b, c, d, ..]) => {
            let bits = u32::from_le_bytes([a, b, c, d]);
            // The last three are the version.
            if bits >> 29 != 0 {
                return None;
            }
            ((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1)
        }
        _ => return None,
    };
    Some(Header {
        width,
        height,
        exif,
    })
}

/// The name and the content of a chunk, and what follows it.
fn webp_chunk(bytes: &[u8]) -> Option<(&[u8; 4], &[u8], &[u8])> {
    let (name, rest) = bytes.split_first_chunk()?;
    let (length, rest) = rest.split_first_chunk()?;
    let length = usize::try_from(u32::from_le_bytes(*length)).ok()?;
    let (data, rest) = rest.split_at_checked(length)?;
    // The padding can be missing at the very end.
    Some((name, data, rest.get(length % 2..).unwrap_or_default()))
}

impl Store<'_> {
    pub(super) fn store_dimensions(
        &self,
        session: &mut ClientSession,
        attachment: &str,
        Dimensions { width, height }: Dimensions,
    ) -> MongoResult<()> {
        let side = |side| i32::try_from(side).map_err(|_| corrupt());
        self.db
            .collection::<Document>(DIMENSIONS)
            .insert_one(doc! {"_id":attachment::key(self, attachment),
            "width":side(width)?, "height":side(height)?})
            .session(session)
            .run()?;
        Ok(())
    }

    /// Say how large the pictures of these messages are, where that is known.
    pub(super) fn add_dimensions<'a>(
        &self,
        session: &mut ClientSession,
        messages: impl Iterator<Item = &'a mut Message>,
    ) -> MongoResult<()> {
        let pictures: Vec<&mut Reference> = messages
            .flat_map(|message| &mut message.attachments)
            .filter(|file| is_picture(&file.content_type))
            .collect();
        if pictures.is_empty() {
            return Ok(());
        }
        let keys: Vec<_> = pictures
            .iter()
            .map(|file| attachment::key(self, &file.id))
            .collect();
        let mut cursor = self
            .db
            .collection::<Document>(DIMENSIONS)
            .find(doc! {"_id":{"$in":keys}})
            .session(&mut *session)
            .run()?;
        let mut known = HashMap::new();
        for row in cursor.iter(session) {
            let row = row?;
            let key = row.get_document("_id").map_err(|_| corrupt())?;
            let id = key.get_str("attachment").map_err(|_| corrupt())?;
            exact_key(&row, attachment::key(self, id))?;
            known.insert(id.to_owned(), Dimensions::from_row(&row)?);
        }
        for file in pictures {
            file.dimensions = known.get(&file.id).copied();
        }
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PNG: &str = "image/png";
    const JPEG: &str = "image/jpeg";
    const WEBP: &str = "image/webp";

    fn png_of(width: u32, height: u32) -> Vec<u8> {
        let mut file = b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR".to_vec();
        file.extend(width.to_be_bytes());
        file.extend(height.to_be_bytes());
        file.extend([8, 6, 0, 0, 0, 1, 2, 3, 4]);
        file
    }

    fn segment(marker: u8, data: &[u8]) -> Vec<u8> {
        let length = u16::try_from(data.len() + 2).unwrap().to_be_bytes();
        [&[0xff, marker], &length[..], data].concat()
    }

    fn frame(marker: u8, width: u16, height: u16) -> Vec<u8> {
        let ([a, b], [c, d]) = (height.to_be_bytes(), width.to_be_bytes());
        segment(marker, &[8, a, b, c, d, 1, 1, 0x11, 0])
    }

    fn jpeg_of(segments: &[Vec<u8>]) -> Vec<u8> {
        [&[0xff, 0xd8], &segments.concat()[..]].concat()
    }

    fn webp_of(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let length = u32::try_from(data.len()).unwrap();
        let mut chunk = [b"WEBP", &name[..], &length.to_le_bytes(), data].concat();
        chunk.resize(chunk.len().next_multiple_of(2), 0);
        let size = u32::try_from(chunk.len()).unwrap();
        [b"RIFF", &size.to_le_bytes()[..], &chunk].concat()
    }

    fn lossy(width: u16, height: u16) -> Vec<u8> {
        let ([a, b], [c, d]) = (width.to_le_bytes(), height.to_le_bytes());
        webp_of(b"VP8 ", &[0x10, 0, 0, 0x9d, 1, 0x2a, a, b, c, d, 0, 0])
    }

    fn lossless(width: u32, height: u32, version: u32) -> Vec<u8> {
        let bits = (width - 1) | (height - 1) << 14 | version << 29;
        webp_of(b"VP8L", &[&[0x2f], &bits.to_le_bytes()[..]].concat())
    }

    fn canvas(width: u32, height: u32) -> Vec<u8> {
        let (width, height) = ((width - 1).to_le_bytes(), (height - 1).to_le_bytes());
        webp_of(b"VP8X", &[&[0; 4], &width[..3], &height[..3]].concat())
    }

    #[track_caller]
    fn reads(kind: &str, file: &[u8], width: u32, height: u32) {
        assert_eq!(measure(kind, file), Some(Dimensions { width, height }));
    }

    #[test]
    fn each_format_says_its_width_and_height() {
        reads(PNG, &png_of(640, 480), 640, 480);
        reads(WEBP, &lossy(640, 481), 640, 481);
        // The two upper bits are not a part of the side.
        reads(WEBP, &lossy(640 | 0x4000, 480 | 0xc000), 640, 480);
        reads(WEBP, &lossless(641, 480, 0), 641, 480);
        reads(WEBP, &canvas(4_000, 300), 4_000, 300);
        // Baseline, progressive, lossless and arithmetic frames.
        for marker in [0xc0, 0xc1, 0xc2, 0xc3, 0xc9, 0xca] {
            reads(JPEG, &jpeg_of(&[frame(marker, 640, 480)]), 640, 480);
        }
    }

    #[test]
    fn a_jpeg_is_searched_for_its_own_frame_only() {
        let thumbnail = jpeg_of(&[frame(0xc0, 16, 12)]);
        let exif = [b"Exif\0\0", &thumbnail[..]].concat();
        let before = [
            segment(0xe0, b"JFIF"),
            segment(0xe1, &exif),
            segment(0xe1, &exif),
            // Tables have a marker between those of the frames.
            segment(0xc4, &[0; 20]),
            segment(0xc8, &[0; 20]),
            segment(0xcc, &[0; 20]),
            segment(0xfe, b""),
            vec![0xff; 9],
        ];
        let file = jpeg_of(&[before.concat(), frame(0xc2, 640, 480), frame(0xc0, 1, 1)]);
        reads(JPEG, &file, 640, 480);

        for bad in [
            vec![],
            // Another start, the end, a marker without a length, or the pixels come first.
            vec![0xff, 0xd8],
            vec![0xff, 0xd9],
            vec![0xff, 0xd0],
            vec![0xff, 0x01],
            vec![0xff, 0x00],
            segment(0xda, &[0; 10]),
            // Lengths that do not even count themselves, or that go past the end.
            vec![0xff, 0xe0, 0, 0],
            vec![0xff, 0xe0, 0, 1],
            vec![0xff, 0xe0, 0xff, 0xff],
            // Between segments there is nothing else.
            vec![0],
        ] {
            let file = jpeg_of(&[bad.clone(), frame(0xc0, 640, 480)]);
            let expected = bad.is_empty().then_some((640, 480));
            let found = jpeg(&file).map(|header| (header.width, header.height));
            assert_eq!(found, expected, "{bad:x?}");
        }
        // A frame that ends inside its sides, although more bytes follow.
        let short = jpeg_of(&[segment(0xc0, &[8, 1, 0, 1]), vec![1; 20]]);
        assert_eq!(measure(JPEG, &short), None);
    }

    /// EXIF data with one entry, in the byte order that `big` says.
    fn exif_of(big: bool, tag: u16, kind: u16, count: u32, value: u32) -> Vec<u8> {
        let short = |n: u16| {
            if big {
                n.to_be_bytes()
            } else {
                n.to_le_bytes()
            }
        };
        let long = |n: u32| {
            if big {
                n.to_be_bytes()
            } else {
                n.to_le_bytes()
            }
        };
        let start = if big { b"MM\0\x2a" } else { b"II\x2a\0" };
        let mut data = [&start[..], &long(8), &short(1), &short(tag), &short(kind)].concat();
        data.extend(long(count));
        match u16::try_from(value) {
            Ok(value) if kind == 3 => data.extend([short(value), [0; 2]].concat()),
            _ => data.extend(long(value)),
        }
        data.extend([0; 4]);
        data
    }

    fn png_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        let length = u32::try_from(data.len()).unwrap().to_be_bytes();
        [&length[..], name, data, &[1, 2, 3, 4]].concat()
    }

    fn riff_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
        webp_of(name, data).split_off(12)
    }

    fn extended(chunks: &[Vec<u8>]) -> Vec<u8> {
        let mut file = [canvas(23, 41), chunks.concat()].concat();
        let size = u32::try_from(file.len() - 8).unwrap().to_le_bytes();
        file[4..8].copy_from_slice(&size);
        file
    }

    /// A picture of 23 x 41 in each format, with each of these as its EXIF data.
    fn with_exif(parts: &[&[u8]]) -> [(&'static str, Vec<u8>); 3] {
        let all = |part: &dyn Fn(&[u8]) -> Vec<u8>| -> Vec<u8> {
            parts.iter().flat_map(|exif| part(exif)).collect()
        };
        let jpeg = all(&|exif| segment(0xe1, &[b"Exif\0\0", exif].concat()));
        let png = all(&|exif| png_chunk(b"eXIf", exif));
        let webp = all(&|exif| riff_chunk(b"EXIF", exif));
        [
            (JPEG, jpeg_of(&[jpeg, frame(0xc0, 23, 41)])),
            (PNG, [png_of(23, 41), png].concat()),
            (WEBP, extended(&[riff_chunk(b"VP8L", &[0; 5]), webp])),
        ]
    }

    #[test]
    fn a_turned_picture_has_the_sides_that_it_is_shown_with() {
        for value in 0..=9 {
            let (width, height) = match value {
                5..=8 => (41, 23),
                _ => (23, 41),
            };
            for (big, kind) in [(true, 3), (true, 4), (false, 3), (false, 4)] {
                let exif = exif_of(big, 0x0112, kind, 1, value);
                // Some programs write the start of the JPEG form into every format.
                for exif in [exif.clone(), [b"Exif\0\0", &exif[..]].concat()] {
                    for (format, file) in with_exif(&[&exif]) {
                        if format != JPEG || !exif.starts_with(b"Exif") {
                            reads(format, &file, width, height);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn the_first_orientation_before_the_end_counts() {
        let [turned, upright] = [6, 1].map(|value| exif_of(true, 0x0112, 3, 1, value));
        for (format, file) in with_exif(&[&turned, &upright]) {
            reads(format, &file, 41, 23);
        }
        for (format, file) in with_exif(&[&upright, &turned]) {
            reads(format, &file, 23, 41);
        }

        let app = segment(0xe1, &[b"Exif\0\0", &turned[..]].concat());
        let other = segment(0xe1, b"http://ns.adobe.com/xap/1.0/\0");
        let sides = frame(0xc0, 23, 41);
        let pixels = segment(0xda, &[0; 10]);
        let file = jpeg_of(&[other, sides.clone(), app.clone(), pixels.clone()]);
        reads(JPEG, &file, 41, 23);
        reads(JPEG, &jpeg_of(&[sides, pixels, app]), 23, 41);

        let [exif, pixels, end] = [(b"eXIf", &turned[..]), (b"IDAT", &[0; 9]), (b"IEND", &[])]
            .map(|(name, data)| png_chunk(name, data));
        let file = [&png_of(23, 41)[..], &pixels, &exif, &end].concat();
        reads(PNG, &file, 41, 23);
        let file = [&png_of(23, 41)[..], &pixels, &end, &exif].concat();
        reads(PNG, &file, 23, 41);

        // A WebP without a canvas has room for the picture only.
        let mut file = [lossy(23, 41), riff_chunk(b"EXIF", &turned)].concat();
        let size = u32::try_from(file.len() - 8).unwrap().to_le_bytes();
        file[4..8].copy_from_slice(&size);
        reads(WEBP, &file, 23, 41);
    }

    #[test]
    fn a_damaged_orientation_counts_as_not_turned() {
        let good = exif_of(true, 0x0112, 3, 1, 6);
        let changed = |at: usize, bytes: &[u8]| {
            let mut data = good.clone();
            data[at..at + bytes.len()].copy_from_slice(bytes);
            data
        };
        let mut twice = changed(8, &[0, 2, 1, 0x12, 0, 3, 0, 0, 0, 1, 0, 1, 0, 0]);
        twice.splice(22.., good[10..].iter().copied());
        let mut damaged = vec![
            vec![],
            // Another tag, type or count, and values that are no orientation.
            exif_of(true, 0x0113, 3, 1, 6),
            exif_of(true, 0x0112, 1, 1, 6),
            exif_of(true, 0x0112, 3, 2, 6),
            exif_of(true, 0x0112, 3, 0, 6),
            exif_of(true, 0x0112, 4, 1, 0x0001_0006),
            exif_of(true, 0x0112, 4, 1, u32::MAX),
            // Another byte order, or no entries.
            changed(0, b"II"),
            changed(2, &[0x2a, 0]),
            changed(8, &[0, 0]),
            // Entries that begin past the end.
            changed(4, &[0, 0, 0, 26]),
            changed(4, &[0xff; 4]),
            // The first of two entries decides.
            twice,
        ];
        // The value ends at 20.
        damaged.extend((0..20).map(|end| good[..end].to_vec()));
        for exif in &damaged {
            for (format, file) in with_exif(&[exif]) {
                assert!(
                    measure(format, &file) == Dimensions::new(23, 41),
                    "{exif:x?}"
                );
            }
        }
        // A number of entries that is too high does not hide one that is there.
        for (format, file) in with_exif(&[&changed(8, &[0xff, 0xff])]) {
            reads(format, &file, 41, 23);
        }

        for (format, file) in with_exif(&[&good]) {
            reads(format, &file, 41, 23);
            // Any one byte may be wrong, and the file may end anywhere. This must not panic.
            for at in 0..file.len() {
                let _ = measure(format, &file[..at]);
                for byte in [0, 1, 0x7f, 0x80, 0xff] {
                    let mut file = file.clone();
                    file[at] = byte;
                    let _ = measure(format, &file);
                }
            }
        }
        // Lengths that go past the end.
        let file = [
            png_of(23, 41),
            vec![0xff; 4],
            b"eXIf".to_vec(),
            good.clone(),
        ]
        .concat();
        reads(PNG, &file, 23, 41);
        let long = [&b"EXIF"[..], &[0xff; 4], &good].concat();
        reads(WEBP, &extended(&[long]), 23, 41);
        let long = [&[0xff, 0xe1, 0xff, 0xff], &b"Exif\0\0"[..], &good].concat();
        reads(JPEG, &jpeg_of(&[frame(0xc0, 23, 41), long]), 23, 41);
    }

    #[test]
    fn a_file_that_was_cut_is_never_measured_wrong() {
        let files = [
            (PNG, png_of(640, 480), 33),
            (
                JPEG,
                jpeg_of(&[segment(0xe0, b"JFIF"), frame(0xc0, 640, 480)]),
                23,
            ),
            (WEBP, lossy(640, 480), 32),
            (WEBP, lossless(640, 480, 0), 26),
            (WEBP, canvas(640, 480), 30),
        ];
        for (kind, file, whole) in files {
            assert_eq!(file.len(), whole);
            reads(kind, &file, 640, 480);
            for end in 0..whole {
                assert_eq!(measure(kind, &file[..end]), None, "{kind} {end}");
            }
            // Any one byte may be wrong. This must not panic.
            for at in 0..whole {
                for byte in [0, 1, 0x7f, 0x80, 0xff] {
                    let mut file = file.clone();
                    file[at] = byte;
                    let _ = measure(kind, &file);
                }
            }
        }
        // The same if the outer length of a WebP fits what is left.
        for file in [lossy(640, 480), lossless(640, 480, 0), canvas(640, 480)] {
            for end in 8..file.len() {
                let mut file = file[..end].to_vec();
                let size = u32::try_from(end - 8).unwrap().to_le_bytes();
                file[4..8].copy_from_slice(&size);
                // Only the padding of the lossless one can be missing.
                let whole = file.get(12..16) == Some(b"VP8L") && end == 25;
                assert_eq!(measure(WEBP, &file).is_some(), whole, "{end}");
            }
        }
    }

    #[test]
    fn a_header_that_is_not_the_format_says_nothing() {
        // The type and the content must agree.
        assert_eq!(measure(JPEG, &png_of(1, 1)), None);
        assert_eq!(measure("image/gif", &png_of(1, 1)), None);
        assert_eq!(measure("text/plain", &png_of(1, 1)), None);
        for (at, byte) in [(0, 0), (11, 14), (12, b'i')] {
            let mut file = png_of(1, 1);
            file[at] = byte;
            assert_eq!(measure(PNG, &file), None, "{at}");
        }
        let mut endless = lossy(1, 1);
        endless[16..20].copy_from_slice(&[0xff; 4]);
        assert_eq!(measure(WEBP, &endless), None);
        for bad in [
            // Not a key frame, another start code, signature or version.
            webp_of(b"VP8 ", &[0x11, 0, 0, 0x9d, 1, 0x2a, 1, 0, 1, 0]),
            webp_of(b"VP8 ", &[0x10, 0, 0, 0x9d, 1, 0x2b, 1, 0, 1, 0]),
            webp_of(b"VP8L", &[0x2e, 0, 0, 0, 0]),
            lossless(1, 1, 1),
            webp_of(b"VP8X", &[0; 9]),
            webp_of(b"VP8X", &[0; 11]),
            webp_of(b"ICCP", &[0; 10]),
        ] {
            assert_eq!(measure(WEBP, &bad), None, "{bad:x?}");
        }
    }

    #[test]
    fn sides_have_the_limits_of_the_thumbnail_service() {
        for (width, height, fits) in [
            (1, 1, true),
            (MAX_SIDE, 1, true),
            (8_000, 5_000, true),
            (8_000, 5_001, false),
            (MAX_SIDE + 1, 1, false),
            (1, MAX_SIDE + 1, false),
            (0, 0, false),
            (0, 5, false),
            (5, 0, false),
            (1 << 31, 2, false),
            (u32::MAX, u32::MAX, false),
        ] {
            let found = measure(PNG, &png_of(width, height));
            assert_eq!(found.is_some(), fits, "{width} x {height}");
        }
        assert_eq!(measure(WEBP, &canvas(1 << 24, 1 << 24)), None);
        assert_eq!(measure(WEBP, &lossy(0, 0)), None);
        for (width, height) in [(0, 0), (640, 0), (0, 480), (u16::MAX, u16::MAX)] {
            let file = jpeg_of(&[frame(0xc0, width, height)]);
            assert_eq!(measure(JPEG, &file), None);
        }
    }

    #[test]
    fn a_row_holds_two_sides_within_the_limits() {
        let row = doc! {"_id":1, "width":640, "height":480};
        let dimensions = Dimensions::from_row(&row).unwrap();
        assert_eq!((dimensions.width, dimensions.height), (640, 480));
        for bad in [
            doc! {"_id":1, "width":640},
            doc! {"_id":1, "width":0, "height":480},
            doc! {"_id":1, "width":-1, "height":480},
            doc! {"_id":1, "width":640_i64, "height":480},
            doc! {"_id":1, "width":16_385, "height":1},
            doc! {"_id":1, "width":640, "height":480, "extra":1},
        ] {
            assert!(Dimensions::from_row(&bad).is_err(), "{bad}");
        }
    }
}
