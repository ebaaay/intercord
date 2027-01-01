//! Reads the WebP container, so that the decoder gets one image whose real size is known.
//! The decoder alone trusts the size of the canvas, whatever the image inside says.

use crate::{exif, fits, Reason};
use image::metadata::Orientation;

pub struct Frame {
    /// A new file with only the first image in it.
    pub file: Vec<u8>,
    pub canvas: (u32, u32),
    /// Where the image goes on the canvas.
    pub at: (u32, u32),
    pub orientation: Orientation,
}

const ANIMATION: u8 = 0x02;
const ALPHA: u8 = 0x10;

/// Whether the file says that it is an animation, which also is how browsers decide.
pub fn animated(input: &[u8]) -> bool {
    matches!(input, [_, _, _, _, _, _, _, _, _, _, _, _, b'V', b'P', b'8', b'X', _, _, _, _, flags, ..] if flags & ANIMATION != 0)
}

pub fn first_frame(input: &[u8]) -> Result<Frame, Reason> {
    let broken = Reason::CannotDecode;
    let header = input.first_chunk::<12>().ok_or(broken)?;
    let [_, _, _, _, a, b, c, d, ..] = *header;
    let end = (u32::from_le_bytes([a, b, c, d]) as usize).saturating_add(8);
    let parts = Parts(input.get(12..end.min(input.len())).ok_or(broken)?);

    let Some((b"VP8X", info)) = parts.clone().next() else {
        let image = Image::find(parts)?;
        return Ok(Frame {
            file: image.file(false),
            canvas: image.size,
            at: (0, 0),
            orientation: Orientation::NoTransforms,
        });
    };
    if info.len() < 10 {
        return Err(broken);
    }
    let canvas = (three_bytes(&info[4..]) + 1, three_bytes(&info[7..]) + 1);
    fits(canvas)?;
    let (at, size, image) = if info[0] & ANIMATION == 0 {
        ((0, 0), canvas, Image::find(parts.clone())?)
    } else {
        let mut frames = parts.clone().filter(|(name, _)| *name == b"ANMF");
        let (_, frame) = frames.next().ok_or(broken)?;
        let (place, content) = frame.split_at_checked(16).ok_or(broken)?;
        let value = |at: usize| three_bytes(&place[at..]);
        let (at, size) = ((value(0) * 2, value(3) * 2), (value(6) + 1, value(9) + 1));
        (at, size, Image::find(Parts(content))?)
    };
    if image.size != size || at.0 + size.0 > canvas.0 || at.1 + size.1 > canvas.1 {
        return Err(broken);
    }
    let exif = parts.clone().find(|(name, _)| *name == b"EXIF");
    Ok(Frame {
        file: image.file(info[0] & ALPHA != 0),
        canvas,
        at,
        orientation: exif::orientation(exif.map(|(_, data)| data)),
    })
}

fn three_bytes(data: &[u8]) -> u32 {
    u32::from_le_bytes([data[0], data[1], data[2], 0])
}

/// Ends at the first part that is cut off.
#[derive(Clone)]
struct Parts<'a>(&'a [u8]);

impl<'a> Iterator for Parts<'a> {
    type Item = (&'a [u8; 4], &'a [u8]);

    fn next(&mut self) -> Option<Self::Item> {
        let (name, rest) = self.0.split_first_chunk::<4>()?;
        let (length, rest) = rest.split_first_chunk::<4>()?;
        let (data, rest) = rest.split_at_checked(u32::from_le_bytes(*length) as usize)?;
        self.0 = rest.get(data.len() % 2..).unwrap_or_default();
        Some((name, data))
    }
}

struct Image<'a> {
    name: &'static [u8; 4],
    data: &'a [u8],
    /// The transparency of a lossy image, which has no size of its own.
    alpha: Option<&'a [u8]>,
    size: (u32, u32),
    transparent: bool,
}

impl<'a> Image<'a> {
    fn find(parts: Parts<'a>) -> Result<Self, Reason> {
        let mut alpha = None;
        for (name, data) in parts {
            match (name, data) {
                (b"ALPH", _) => alpha = alpha.or(Some(data)),
                (b"VP8 ", [tag, _, _, 0x9d, 0x01, 0x2a, a, b, c, d, ..]) if tag & 1 == 0 => {
                    let side = |low, high| u32::from(u16::from_le_bytes([low, high]) & 0x3fff);
                    return Self {
                        name: b"VP8 ",
                        data,
                        alpha,
                        size: (side(*a, *b), side(*c, *d)),
                        transparent: alpha.is_some(),
                    }
                    .checked();
                }
                (b"VP8L", [0x2f, a, b, c, d, ..]) => {
                    let header = u32::from_le_bytes([*a, *b, *c, *d]);
                    return Self {
                        name: b"VP8L",
                        data,
                        alpha: None,
                        size: ((header & 0x3fff) + 1, (header >> 14 & 0x3fff) + 1),
                        transparent: header >> 28 & 1 != 0,
                    }
                    .checked();
                }
                (b"VP8 " | b"VP8L", _) => break,
                _ => {}
            }
        }
        Err(Reason::CannotDecode)
    }

    fn checked(self) -> Result<Self, Reason> {
        fits(self.size)?;
        Ok(self)
    }

    /// The container may announce transparency that only a later frame has. A lossless image can
    /// carry it without saying so itself. A lossy one has it only in its own part.
    fn file(&self, announced: bool) -> Vec<u8> {
        let mut info = [0; 10];
        if self.transparent || (announced && self.name == b"VP8L") {
            info[0] = ALPHA;
        }
        info[4..7].copy_from_slice(&(self.size.0 - 1).to_le_bytes()[..3]);
        info[7..].copy_from_slice(&(self.size.1 - 1).to_le_bytes()[..3]);
        let mut file = b"RIFF\0\0\0\0WEBP".to_vec();
        let alpha = self.alpha.map(|data| (b"ALPH", data));
        for (name, data) in [(b"VP8X", &info[..])]
            .into_iter()
            .chain(alpha)
            .chain([(self.name, self.data)])
        {
            file.extend(name);
            file.extend((data.len() as u32).to_le_bytes());
            file.extend(data);
            file.resize(file.len().next_multiple_of(2), 0);
        }
        let length = file.len() as u32 - 8;
        file[4..8].copy_from_slice(&length.to_le_bytes());
        file
    }
}
