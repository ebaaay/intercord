//! Every test image is made here. Nothing is copied from elsewhere.
use image::{
    codecs::{jpeg::JpegEncoder, png::PngEncoder, webp::WebPEncoder},
    DynamicImage, ImageBuffer, ImageEncoder, Rgb, RgbImage, Rgba, RgbaImage,
};
use jpeg_encoder::{ColorType, Encoder, SamplingFactor};

pub const RED: [u8; 3] = [220, 30, 30];
pub const GREEN: [u8; 3] = [30, 200, 40];
pub const BLUE: [u8; 3] = [30, 40, 220];
pub const WHITE: [u8; 3] = [250, 250, 250];

/// Stands for anything a person did not mean to share.
pub const SECRET: &str = "Example Street 12, taken by Example Person";
/// 52 degrees, 31 minutes, 12.34 seconds.
pub const LATITUDE: [u32; 6] = [52, 1, 31, 1, 1234, 100];

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Format {
    Jpeg,
    Png,
    WebP,
}
pub const FORMATS: [Format; 3] = [Format::Jpeg, Format::Png, Format::WebP];

/// Red, green, blue and white quarters, so that every rotation looks different.
pub fn quarters(width: u32, height: u32) -> RgbImage {
    RgbImage::from_fn(width, height, |x, y| {
        Rgb(match (x < width / 2, y < height / 2) {
            (true, true) => RED,
            (false, true) => GREEN,
            (true, false) => BLUE,
            (false, false) => WHITE,
        })
    })
}

/// The left half is opaque red. The right half is invisible, with green behind it.
pub fn half_transparent(width: u32, height: u32) -> RgbaImage {
    RgbaImage::from_fn(width, height, |x, _| {
        if x < width / 2 {
            Rgba([RED[0], RED[1], RED[2], 255])
        } else {
            Rgba([0, 255, 0, 0])
        }
    })
}

pub fn encode(format: Format, image: &DynamicImage, exif: Option<Vec<u8>>) -> Vec<u8> {
    fn write(mut to: impl ImageEncoder, image: &DynamicImage, exif: Option<Vec<u8>>) {
        if let Some(exif) = exif {
            to.set_exif_metadata(exif).unwrap();
        }
        let (width, height) = (image.width(), image.height());
        to.write_image(image.as_bytes(), width, height, image.color().into())
            .unwrap();
    }
    let mut out = Vec::new();
    match format {
        Format::Jpeg => write(JpegEncoder::new_with_quality(&mut out, 92), image, exif),
        Format::Png => write(PngEncoder::new(&mut out), image, exif),
        Format::WebP => write(WebPEncoder::new_lossless(&mut out), image, exif),
    }
    out
}

pub fn photo(format: Format, width: u32, height: u32) -> Vec<u8> {
    encode(format, &quarters(width, height).into(), None)
}

/// EXIF data with an orientation, a description, a camera owner and a GPS position.
pub fn exif(orientation: u16) -> Vec<u8> {
    let text = format!("{SECRET}\0");
    let count = text.len() as u32;
    // Header, 3 entries, then the GPS directory with 2 entries, then the values.
    let gps = 8 + 2 + 3 * 12 + 4;
    let values = gps + 2 + 2 * 12 + 4;
    let entry = |tag: u16, kind: u16, count: u32, value: u32| {
        let mut entry = [tag.to_le_bytes(), kind.to_le_bytes()].concat();
        entry.extend(count.to_le_bytes());
        entry.extend(value.to_le_bytes());
        entry
    };
    let mut out = b"II\x2a\0\x08\0\0\0\x03\0".to_vec();
    out.extend(entry(0x010e, 2, count, values + 24));
    out.extend(entry(0x0112, 3, 1, orientation.into()));
    out.extend(entry(0x8825, 4, 1, gps));
    out.extend([0; 4]);
    out.extend(b"\x02\0");
    out.extend(entry(1, 2, 2, u32::from(b'N')));
    out.extend(entry(2, 5, 3, values));
    out.extend([0; 4]);
    out.extend(LATITUDE.iter().flat_map(|part| part.to_le_bytes()));
    out.extend(text.as_bytes());
    out
}

/// Everything a photo can carry besides its pixels, and data after its end.
pub fn with_metadata(format: Format, orientation: u16) -> Vec<u8> {
    let plain = encode(format, &quarters(800, 600).into(), Some(exif(orientation)));
    let mut out = match format {
        Format::Jpeg => {
            let mut out = plain[..2].to_vec();
            for (marker, start) in [
                (0xfe, ""),
                (0xe1, "http://ns.adobe.com/xap/1.0/\0"),
                (0xe2, "ICC_PROFILE\0\x01\x01"),
                (0xed, "Photoshop 3.0\0"),
            ] {
                let length = (2 + start.len() + SECRET.len()) as u16;
                out.extend([0xff, marker]);
                out.extend(length.to_be_bytes());
                out.extend(start.as_bytes());
                out.extend(SECRET.as_bytes());
            }
            out.extend(&plain[2..]);
            out
        }
        Format::Png => {
            let mut out = plain[..33].to_vec();
            let text = format!("Comment\0{SECRET}");
            out.extend(png_chunk(b"tEXt", text.as_bytes()));
            let text = format!("XML:com.adobe.xmp\0\0\0\0\0{SECRET}");
            out.extend(png_chunk(b"iTXt", text.as_bytes()));
            out.extend(png_chunk(b"prVt", SECRET.as_bytes()));
            out.extend(&plain[33..]);
            out
        }
        Format::WebP => {
            let mut out = plain;
            // Announces the XMP part.
            out[20] |= 4;
            out.extend(webp_chunk(b"XMP ", SECRET.as_bytes()));
            webp_length(out)
        }
    };
    out.extend(SECRET.as_bytes());
    out
}

pub fn png_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = (data.len() as u32).to_be_bytes().to_vec();
    out.extend(name);
    out.extend(data);
    let mut crc = u32::MAX;
    for byte in &out[4..] {
        crc ^= u32::from(*byte);
        for _ in 0..8 {
            crc = (crc >> 1) ^ (0xedb8_8320 * (crc & 1));
        }
    }
    out.extend((!crc).to_be_bytes());
    out
}

pub fn png_header(width: u32, height: u32, bits: u8, color: u8) -> Vec<u8> {
    let mut data = [width.to_be_bytes(), height.to_be_bytes()].concat();
    data.extend([bits, color, 0, 0, 0]);
    let mut out = b"\x89PNG\r\n\x1a\n".to_vec();
    out.extend(png_chunk(b"IHDR", &data));
    out
}

pub fn webp_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let mut out = name.to_vec();
    out.extend((data.len() as u32).to_le_bytes());
    out.extend(data);
    out.resize(out.len().next_multiple_of(2), 0);
    out
}

/// Writes the length of the whole file into its header.
pub fn webp_length(mut file: Vec<u8>) -> Vec<u8> {
    let length = file.len() as u32 - 8;
    file[4..8].copy_from_slice(&length.to_le_bytes());
    file
}

fn three_bytes(value: u32) -> [u8; 3] {
    let [a, b, c, _] = value.to_le_bytes();
    [a, b, c]
}

pub fn webp_extended(flags: u8, width: u32, height: u32) -> Vec<u8> {
    let mut data = vec![flags, 0, 0, 0];
    data.extend(three_bytes(width - 1));
    data.extend(three_bytes(height - 1));
    let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
    out.extend(webp_chunk(b"VP8X", &data));
    out
}

/// Two frames of one color each.
pub fn animated(format: Format, width: u32, height: u32, colors: [[u8; 3]; 2]) -> Vec<u8> {
    let frames = colors.map(|color| RgbImage::from_pixel(width, height, Rgb(color)).into());
    animate(format, width, height, frames)
}

pub fn animate(format: Format, width: u32, height: u32, frames: [DynamicImage; 2]) -> Vec<u8> {
    let clear = frames[0].color().has_alpha();
    let frames = frames.map(|frame| encode(format, &frame, None));
    match format {
        Format::Jpeg => panic!("JPEG has no animation"),
        Format::Png => {
            let data = |file: &[u8]| {
                let start = file.windows(4).position(|part| part == b"IDAT").unwrap();
                let length = u32::from_be_bytes(file[start - 4..start].try_into().unwrap());
                file[start + 4..][..length as usize].to_vec()
            };
            let control = |number: u32| {
                let mut out = Vec::new();
                for value in [number, width, height, 0, 0] {
                    out.extend(value.to_be_bytes());
                }
                out.extend([0, 1, 0, 10, 0, 0]);
                png_chunk(b"fcTL", &out)
            };
            let mut second = 2u32.to_be_bytes().to_vec();
            second.extend(data(&frames[1]));
            let mut out = png_header(width, height, 8, if clear { 6 } else { 2 });
            out.extend(png_chunk(b"acTL", &[0, 0, 0, 2, 0, 0, 0, 0]));
            out.extend(control(0));
            out.extend(png_chunk(b"IDAT", &data(&frames[0])));
            out.extend(control(1));
            out.extend(png_chunk(b"fdAT", &second));
            out.extend(png_chunk(b"IEND", b""));
            out
        }
        Format::WebP => {
            let mut out = webp_extended(if clear { 0x12 } else { 2 }, width, height);
            out.extend(webp_chunk(b"ANIM", &[0; 6]));
            for frame in frames {
                out.extend(webp_frame((0, 0), (width, height), &frame[12..]));
            }
            webp_length(out)
        }
    }
}

/// Uses `jpeg-encoder` for what the image crate cannot write.
pub fn special_jpeg(
    pixels: &[u8],
    (width, height): (u16, u16),
    color: ColorType,
    progressive: bool,
) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = Encoder::new(&mut out, 90);
    encoder.set_progressive(progressive);
    encoder.set_sampling_factor(SamplingFactor::F_1_1);
    encoder.encode(pixels, width, height, color).unwrap();
    out
}

pub fn cmyk(width: u16, height: u16, color: ColorType) -> Vec<u8> {
    let image = quarters(width.into(), height.into());
    let pixels: Vec<u8> = image
        .pixels()
        .flat_map(|Rgb([r, g, b])| [255 - r, 255 - g, 255 - b, 0])
        .collect();
    special_jpeg(&pixels, (width, height), color, false)
}

pub fn sixteen_bits(width: u32, height: u32) -> DynamicImage {
    let image = quarters(width, height);
    let wide = ImageBuffer::from_fn(width, height, |x, y| {
        Rgb(image.get_pixel(x, y).0.map(|value| u16::from(value) * 257))
    });
    DynamicImage::ImageRgb16(wide)
}

/// Written by libwebp from one color, 8 by 8 pixels. The image crate writes only lossless files.
pub const LOSSY_WEBP: &[u8] = b"RIFF\x34\0\0\0WEBPVP8 \x28\0\0\0\x90\x01\0\x9d\x01\x2a\x08\0\x08\0\
\x02\xc0\x4c\x25\xa0\x02\x74\xba\0\x03\x98\0\xfe\xed\x4d\xde\xbb\xc5\xa5\x1a\xff\xe7\xa6\x7f\x5b\
\x7f\x1f\xf8\xc8\0";

/// A lossy WebP of 8 by 8 pixels with its own transparency: the left half is opaque.
/// `flags` is what the container announces, `canvas` how large it claims to be, and
/// `inner` replaces the size in the lossy image.
pub fn lossy_alpha(flags: u8, canvas: (u32, u32), inner: Option<(u16, u16)>) -> Vec<u8> {
    let mut image = LOSSY_WEBP[12..].to_vec();
    if let Some((width, height)) = inner {
        image[14..16].copy_from_slice(&width.to_le_bytes());
        image[16..18].copy_from_slice(&height.to_le_bytes());
    }
    // Uncompressed, as large as the canvas claims to be.
    let mut alpha = vec![0];
    alpha.extend((0..canvas.0 * canvas.1).map(|at| if at % 8 < 4 { 255 } else { 0 }));
    let image = [webp_chunk(b"ALPH", &alpha), image].concat();
    let mut out = webp_extended(flags, canvas.0, canvas.1);
    if flags & 2 == 0 {
        out.extend(image);
    } else {
        out.extend(webp_chunk(b"ANIM", &[0; 6]));
        out.extend(webp_frame((0, 0), canvas, &image));
        out.extend(webp_frame((0, 0), canvas, &image));
    }
    webp_length(out)
}

pub fn webp_frame(at: (u32, u32), size: (u32, u32), image: &[u8]) -> Vec<u8> {
    let mut data = Vec::new();
    for value in [at.0 / 2, at.1 / 2, size.0 - 1, size.1 - 1, 100] {
        data.extend(three_bytes(value));
    }
    data.push(0);
    data.extend(image);
    webp_chunk(b"ANMF", &data)
}

/// A lossless WebP with 65,536 sets of Huffman tables, which no pixel needs. The decoder
/// builds all of them, at about 10 KiB each.
pub fn huffman_bomb(width: u32, height: u32) -> Vec<u8> {
    #[derive(Default)]
    struct Bits(Vec<u8>, usize);
    impl Bits {
        fn put(&mut self, value: u32, count: usize) {
            for bit in 0..count {
                if self.1.is_multiple_of(8) {
                    self.0.push(0);
                }
                *self.0.last_mut().unwrap() |= ((value >> bit & 1) as u8) << (self.1 % 8);
                self.1 += 1;
            }
        }
        /// A table with one symbol, which then takes no bits.
        fn single(&mut self, symbol: u32) {
            self.put(0b101, 3);
            self.put(symbol, 8);
        }
        /// A table with codes of 1 to 10 bits.
        fn table(&mut self) {
            self.put(0, 1);
            self.put(14 - 4, 4);
            // Lengths of the codes for the lengths, in the order of the format.
            for symbol in [17, 18, 0, 1, 2, 3, 4, 5, 16, 6, 7, 8, 9, 10] {
                let length = match symbol {
                    1..=6 => 3,
                    7..=10 => 4,
                    _ => 0,
                };
                self.put(length, 3);
            }
            self.put(1, 1);
            self.put(1, 3);
            self.put(9, 4);
            for length in (1..=10).chain([10]) {
                let (code, count) = if length <= 6 {
                    (length - 1, 3)
                } else {
                    (12 + length - 7, 4)
                };
                // Huffman codes start with their highest bit.
                for bit in (0..count).rev() {
                    self.put(code >> bit, 1);
                }
            }
        }
    }
    let mut bits = Bits::default();
    bits.put(0x2f, 8);
    bits.put(width - 1, 14);
    bits.put(height - 1, 14);
    // No alpha, version 0, no transform, no color cache, but an image that picks the tables.
    bits.put(0, 1 + 3 + 1 + 1);
    bits.put(1, 1);
    bits.put(7, 3);
    bits.put(0, 1);
    for symbol in [255, 255, 0, 0, 0] {
        bits.single(symbol);
    }
    for _ in 0..65_535 * 5 {
        bits.table();
    }
    for symbol in [90, 10, 20, 255, 0] {
        bits.single(symbol);
    }
    bits.put(0, 32);
    bits.put(0, 32);
    let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
    out.extend(webp_chunk(b"VP8L", &bits.0));
    webp_length(out)
}

/// The same data in the other forms that programs write.
pub fn exif_forms(orientation: u16) -> [Vec<u8>; 3] {
    let plain = exif(orientation);
    let mut long = plain.clone();
    // The type of the second entry.
    long[24..26].copy_from_slice(&4u16.to_le_bytes());
    let mut big = b"MM\0\x2a\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01".to_vec();
    big.extend(orientation.to_be_bytes());
    big.extend([0; 6]);
    [plain, long, big]
}
