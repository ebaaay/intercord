//! Finds the orientation in EXIF data. The reader in the image crate misses some valid forms.

use image::metadata::Orientation;

/// Broken metadata does not make the picture unusable, so it counts as upright.
pub fn orientation(exif: Option<&[u8]>) -> Orientation {
    exif.and_then(find).unwrap_or(Orientation::NoTransforms)
}

fn find(data: &[u8]) -> Option<Orientation> {
    // Belongs to JPEG only, but some programs write it into the other formats too.
    let data = data.strip_prefix(b"Exif\0\0").unwrap_or(data);
    let big = match data.first_chunk::<4>()? {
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
    for entry in 0..usize::from(short(start)?) {
        let at = start + 2 + entry * 12;
        if short(at)? == 0x0112 {
            let value = match (short(at + 2)?, long(at + 4)?) {
                (3, 1) => short(at + 8)?.into(),
                (4, 1) => long(at + 8)?,
                _ => return None,
            };
            return Orientation::from_exif(u8::try_from(value).ok()?);
        }
    }
    None
}

/// The first one counts if there are several. The decoder would give the last one.
pub fn in_jpeg(input: &[u8]) -> Option<&[u8]> {
    let mut rest = input.get(2..)?;
    loop {
        match rest {
            // The pixels start here.
            [0xff, 0xda, ..] | [] => return None,
            [0xff, marker @ 1..=0xfe, a, b, ..] => {
                let end = 2 + usize::from(u16::from_be_bytes([*a, *b]));
                let data = rest.get(4..end)?;
                if *marker == 0xe1 && data.starts_with(b"Exif\0\0") {
                    return Some(data);
                }
                rest = &rest[end..];
            }
            _ => rest = &rest[1..],
        }
    }
}

/// The EXIF part of a PNG may stand before or after the pixels. The decoder sees only the former.
pub fn png_part<'a>(input: &'a [u8], wanted: &[u8; 4]) -> Option<&'a [u8]> {
    let mut rest = input.get(8..)?;
    loop {
        let (length, tail) = rest.split_first_chunk::<4>()?;
        let (name, tail) = tail.split_first_chunk::<4>()?;
        let (data, tail) = tail.split_at_checked(u32::from_be_bytes(*length) as usize)?;
        if name == wanted {
            return Some(data);
        }
        rest = tail.get(4..)?;
    }
}
