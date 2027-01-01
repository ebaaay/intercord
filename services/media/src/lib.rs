//! Turns one untrusted image into a small, freshly encoded one. See README.md for the limits.
#![forbid(unsafe_code)]

mod exif;
mod webp;

use image::{
    codecs::{jpeg::JpegEncoder, png::PngEncoder},
    error::LimitErrorKind,
    imageops::{self, FilterType},
    metadata::Orientation,
    DynamicImage, GenericImageView, ImageDecoder, ImageEncoder, ImageError, ImageFormat,
    ImageReader, ImageResult, Limits, RgbaImage,
};
use serde::Serialize;
use std::io::Cursor;
use webp::Frame;

/// The attachment limit, 8 MiB.
pub const MAX_INPUT: usize = 8 * 1024 * 1024;
/// The longest side of a thumbnail.
pub const MAX_THUMBNAIL: u32 = 512;
const MAX_SIDE: u32 = 16_384;
const MAX_PIXELS: u64 = 40_000_000;
/// Four bytes for each pixel. Images with 16 bits per channel reach it earlier.
const MAX_DECODED: u64 = 4 * MAX_PIXELS;
/// For compressed metadata in a PNG, which could unpack to gigabytes. Pixels are not counted.
const MAX_METADATA: u64 = 2 * MAX_INPUT as u64;
const JPEG_QUALITY: u8 = 80;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Reason {
    InvalidRequest,
    UnsupportedType,
    TooManyPixels,
    CannotDecode,
    /// Only for a caller that asks for a still image.
    Animated,
}

/// What the caller wants.
#[derive(Clone, Copy, Debug)]
pub struct Options {
    /// The longest side of the result, from 1 to `MAX_THUMBNAIL`.
    pub side: u32,
    /// Refuse an animation instead of taking its first frame.
    pub still: bool,
}

impl Default for Options {
    fn default() -> Self {
        Self {
            side: MAX_THUMBNAIL,
            still: false,
        }
    }
}

/// An image without its bytes. The sizes are those of the upright image.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Info {
    pub kind: &'static str,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug)]
pub struct Thumbnail {
    pub original: Info,
    pub info: Info,
    pub bytes: Vec<u8>,
}

/// A thumbnail as large as it can be.
pub fn thumbnail(input: &[u8]) -> Result<Thumbnail, Reason> {
    make(input, Options::default())
}

/// Checks the size before it decodes a pixel. Nothing but pixels reaches the result.
pub fn make(input: &[u8], options: Options) -> Result<Thumbnail, Reason> {
    if input.len() > MAX_INPUT || !(1..=MAX_THUMBNAIL).contains(&options.side) {
        return Err(Reason::InvalidRequest);
    }
    let format = image::guess_format(input).map_err(|_| Reason::UnsupportedType)?;
    let kind = match format {
        ImageFormat::Jpeg => "image/jpeg",
        ImageFormat::Png => "image/png",
        ImageFormat::WebP => "image/webp",
        _ => return Err(Reason::UnsupportedType),
    };
    let animated = match format {
        ImageFormat::WebP => webp::animated(input),
        ImageFormat::Png => exif::png_part(input, b"acTL").is_some(),
        _ => false,
    };
    if options.still && animated {
        return Err(Reason::Animated);
    }

    let frame = match format {
        ImageFormat::WebP => Some(webp::first_frame(input)?),
        _ => None,
    };
    let file = frame.as_ref().map_or(input, |frame| &frame.file);

    // The decoders check the sides themselves, before they reserve memory for a row.
    let mut limits = Limits::no_limits();
    limits.max_image_width = Some(MAX_SIDE);
    limits.max_image_height = Some(MAX_SIDE);
    limits.max_alloc = Some(MAX_METADATA);
    let mut reader = ImageReader::with_format(Cursor::new(file), format);
    reader.limits(limits);
    let decoder = reader.into_decoder().map_err(refusal)?;
    fits(decoder.dimensions())?;
    if decoder.total_bytes() > MAX_DECODED {
        return Err(Reason::TooManyPixels);
    }
    let orientation = match &frame {
        Some(frame) => frame.orientation,
        None if format == ImageFormat::Png => exif::orientation(exif::png_part(input, b"eXIf")),
        None => exif::orientation(exif::in_jpeg(input)),
    };
    let mut image = DynamicImage::from_decoder(decoder).map_err(refusal)?;
    if let Some(Frame { canvas, at, .. }) = frame {
        if canvas != image.dimensions() {
            // The first frame of an animation may cover a part of the canvas only.
            let mut whole = RgbaImage::new(canvas.0, canvas.1);
            imageops::replace(&mut whole, &image.into_rgba8(), at.0.into(), at.1.into());
            image = whole.into();
        }
    }
    let (width, height) = image.dimensions();

    let mut small = shrink(image, options.side);
    small.apply_orientation(orientation);
    let (kind_out, bytes) = encode(&small).map_err(refusal)?;
    let (width, height) = match orientation {
        Orientation::Rotate90
        | Orientation::Rotate270
        | Orientation::Rotate90FlipH
        | Orientation::Rotate270FlipH => (height, width),
        _ => (width, height),
    };
    Ok(Thumbnail {
        original: Info {
            kind,
            width,
            height,
        },
        info: Info {
            kind: kind_out,
            width: small.width(),
            height: small.height(),
        },
        bytes,
    })
}

fn fits((width, height): (u32, u32)) -> Result<(), Reason> {
    if width == 0 || height == 0 {
        return Err(Reason::CannotDecode);
    }
    if width > MAX_SIDE || height > MAX_SIDE || u64::from(width) * u64::from(height) > MAX_PIXELS {
        return Err(Reason::TooManyPixels);
    }
    Ok(())
}

fn refusal(error: ImageError) -> Reason {
    match error {
        ImageError::Limits(error) if error.kind() == LimitErrorKind::DimensionError => {
            Reason::TooManyPixels
        }
        _ => Reason::CannotDecode,
    }
}

/// Makes the longest side at most `side`, as 8-bit RGB or, if it has transparency, RGBA.
/// Smaller images keep their size.
fn shrink(image: DynamicImage, side: u32) -> DynamicImage {
    let transparent = image.color().has_alpha();
    let mut image = if transparent {
        // Without this, invisible colors would bleed into the edges.
        let mut pixels = image.into_rgba8();
        for pixel in pixels.pixels_mut() {
            let alpha = u16::from(pixel[3]);
            for channel in &mut pixel.0[..3] {
                *channel = ((u16::from(*channel) * alpha + 127) / 255) as u8;
            }
        }
        DynamicImage::ImageRgba8(pixels)
    } else {
        image
    };
    let (width, height) = fit(image.width(), image.height(), side);
    // Averaging whole blocks first is fast and needs little memory. The filter does the rest.
    if image.width() > 2 * width && image.height() > 2 * height {
        image = image.thumbnail_exact(2 * width, 2 * height);
    }
    if (image.width(), image.height()) != (width, height) {
        image = image.resize_exact(width, height, FilterType::CatmullRom);
    }
    if !transparent {
        return DynamicImage::ImageRgb8(image.into_rgb8());
    }
    let mut pixels = image.into_rgba8();
    if pixels.pixels().all(|pixel| pixel[3] == 255) {
        return DynamicImage::ImageRgb8(DynamicImage::ImageRgba8(pixels).into_rgb8());
    }
    for pixel in pixels.pixels_mut() {
        let alpha = u16::from(pixel[3]);
        for channel in &mut pixel.0[..3] {
            // Alpha 0 clears the color, so nothing hides behind it.
            *channel = (u16::from(*channel) * 255 + alpha / 2)
                .checked_div(alpha)
                .map_or(0, |value| value.min(255) as u8);
        }
    }
    DynamicImage::ImageRgba8(pixels)
}

fn fit(width: u32, height: u32, most: u32) -> (u32, u32) {
    let longest = width.max(height);
    if longest <= most {
        return (width, height);
    }
    let scale = |side: u32| ((side * most + longest / 2) / longest).max(1);
    (scale(width), scale(height))
}

/// PNG keeps transparency. Everything else becomes a JPEG.
fn encode(image: &DynamicImage) -> ImageResult<(&'static str, Vec<u8>)> {
    let (width, height, color) = (image.width(), image.height(), image.color().into());
    let mut bytes = Vec::new();
    let kind = if image.color().has_alpha() {
        PngEncoder::new(&mut bytes).write_image(image.as_bytes(), width, height, color)?;
        "image/png"
    } else {
        JpegEncoder::new_with_quality(&mut bytes, JPEG_QUALITY).write_image(
            image.as_bytes(),
            width,
            height,
            color,
        )?;
        "image/jpeg"
    };
    Ok((kind, bytes))
}
