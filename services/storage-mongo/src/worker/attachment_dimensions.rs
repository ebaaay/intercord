//! The width and height of attached pictures, so that a client can keep room for
//! one before it has loaded it.
//!
//! `measure` reads the header only and decodes nothing. A picture that it cannot
//! read is stored without dimensions, and its upload is not refused for that.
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

/// As the header has them. The orientation in the EXIF data is not applied, and
/// the client does not apply it to its boxes either.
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

/// The dimensions in the header of a file that has the format its type names.
pub(super) fn measure(content_type: &str, bytes: &[u8]) -> Option<Dimensions> {
    let (width, height) = match content_type {
        "image/png" => png(bytes),
        "image/jpeg" => jpeg(bytes),
        "image/webp" => webp(bytes),
        _ => None,
    }?;
    Dimensions::new(width, height)
}

fn png(bytes: &[u8]) -> Option<(u32, u32)> {
    let header = bytes.strip_prefix(b"\x89PNG\r\n\x1a\n\0\0\0\x0dIHDR")?;
    // Five more bytes of the header and its checksum follow.
    let [a, b, c, d, e, f, g, h, _, _, _, _, _, _, _, _, _, ..] = *header else {
        return None;
    };
    Some((
        u32::from_be_bytes([a, b, c, d]),
        u32::from_be_bytes([e, f, g, h]),
    ))
}

/// Walks over the segments before the first frame. Each step moves forward.
fn jpeg(bytes: &[u8]) -> Option<(u32, u32)> {
    let mut rest = bytes.strip_prefix(b"\xff\xd8")?;
    loop {
        let after = rest.strip_prefix(b"\xff")?;
        // More of these may fill the space before a marker.
        let marker = after.iter().position(|byte| *byte != 0xff)?;
        let (marker, after) = after[marker..].split_first()?;
        // Markers without a length, the end, and the pixels before any frame.
        if matches!(marker, 0x00 | 0x01 | 0xd0..=0xda) {
            return None;
        }
        let length = u16::from_be_bytes(*after.first_chunk()?);
        let (segment, next) = after.split_at_checked(length.into())?;
        // Of these, DHT, JPG and DAC are no frames.
        if matches!(marker, 0xc0..=0xcf) && !matches!(marker, 0xc4 | 0xc8 | 0xcc) {
            let [_, _, _, a, b, c, d, _, ..] = *segment else {
                return None;
            };
            return Some((
                u16::from_be_bytes([c, d]).into(),
                u16::from_be_bytes([a, b]).into(),
            ));
        }
        // The length counts its own two bytes.
        if length < 2 {
            return None;
        }
        rest = next;
    }
}

/// The first chunk is the canvas, or the only frame.
fn webp(bytes: &[u8]) -> Option<(u32, u32)> {
    let (size, rest) = bytes.strip_prefix(b"RIFF")?.split_first_chunk()?;
    if usize::try_from(u32::from_le_bytes(*size)).ok()? != rest.len() {
        return None;
    }
    let (name, rest) = rest.strip_prefix(b"WEBP")?.split_first_chunk::<4>()?;
    let (length, rest) = rest.split_first_chunk()?;
    let data = rest.get(..usize::try_from(u32::from_le_bytes(*length)).ok()?)?;
    match (name, data) {
        (b"VP8X", &[_, _, _, _, a, b, c, d, e, f]) => Some((
            u32::from_le_bytes([a, b, c, 0]) + 1,
            u32::from_le_bytes([d, e, f, 0]) + 1,
        )),
        // Two bits of each side say how to scale it. The first bit is not set in a key frame.
        (b"VP8 ", &[tag, _, _, 0x9d, 0x01, 0x2a, a, b, c, d, ..]) if tag & 1 == 0 => Some((
            (u16::from_le_bytes([a, b]) & 0x3fff).into(),
            (u16::from_le_bytes([c, d]) & 0x3fff).into(),
        )),
        (b"VP8L", &[0x2f, a, b, c, d, ..]) => {
            let bits = u32::from_le_bytes([a, b, c, d]);
            // The last three are the version.
            (bits >> 29 == 0).then_some(((bits & 0x3fff) + 1, (bits >> 14 & 0x3fff) + 1))
        }
        _ => None,
    }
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
        // The orientation does not swap the sides.
        let turned = b"Exif\0\0MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\x06\0\0\0\0\0\0";
        let file = jpeg_of(&[segment(0xe1, turned), frame(0xc0, 640, 480)]);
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
            assert_eq!(jpeg(&file), expected, "{bad:x?}");
        }
        // A frame that ends inside its sides, although more bytes follow.
        let short = jpeg_of(&[segment(0xc0, &[8, 1, 0, 1]), vec![1; 20]]);
        assert_eq!(measure(JPEG, &short), None);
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
