mod samples;

use flate2::{write::ZlibEncoder, Compression};
use image::{DynamicImage, GenericImageView, Rgba, RgbaImage};
use intercord_media::{make, thumbnail, Options, Reason, Thumbnail, MAX_INPUT, MAX_THUMBNAIL};
use jpeg_encoder::ColorType;
use samples::*;
use std::io::Write;

/// Decodes the thumbnail and checks what must be true for each of them.
fn check(input: &[u8]) -> (Thumbnail, DynamicImage) {
    let result = thumbnail(input).unwrap();
    let image = image::load_from_memory(&result.bytes).unwrap();
    assert_eq!(image.dimensions(), (result.info.width, result.info.height));
    assert!(image.width().max(image.height()) <= MAX_THUMBNAIL);
    only_pixels(&result);
    (result, image)
}

/// Walks the whole file and allows nothing but the parts that an image needs.
fn only_pixels(result: &Thumbnail) {
    let bytes = &result.bytes;
    if result.info.kind == "image/png" {
        let mut at = 8;
        let mut names = Vec::new();
        while at < bytes.len() {
            let length = u32::from_be_bytes(bytes[at..at + 4].try_into().unwrap());
            names.push(&bytes[at + 4..at + 8]);
            at += 12 + length as usize;
        }
        names.dedup();
        assert_eq!(names, [b"IHDR", b"IDAT", b"IEND"]);
        return;
    }
    assert_eq!(result.info.kind, "image/jpeg");
    assert_eq!(bytes[..2], [0xff, 0xd8]);
    let mut at = 2;
    loop {
        let (marker, length) = (
            bytes[at + 1],
            usize::from(u16::from_be_bytes([bytes[at + 2], bytes[at + 3]])),
        );
        assert_eq!(bytes[at], 0xff);
        match marker {
            0xe0 => assert!(length == 16 && bytes[at + 4..].starts_with(b"JFIF\0")),
            0xc0 | 0xc4 | 0xda | 0xdb => {}
            other => panic!("unexpected segment {other:x}"),
        }
        at += 2 + length;
        if marker == 0xda {
            break;
        }
    }
    // In the pixel data 0xff is always followed by 0, so the first end marker is the real one.
    let end = bytes[at..].windows(2).position(|part| part == [0xff, 0xd9]);
    assert_eq!(at + end.unwrap() + 2, bytes.len());
}

/// The colors in the middle of the four quarters, from the top left to the bottom right.
fn corners(image: &DynamicImage) -> [[u8; 3]; 4] {
    let (w, h) = image.dimensions();
    [(1, 1), (3, 1), (1, 3), (3, 3)].map(|(x, y)| {
        let Rgba([r, g, b, _]) = image.get_pixel(w * x / 4, h * y / 4);
        [r, g, b]
    })
}

#[track_caller]
fn close(actual: &[[u8; 3]], expected: &[[u8; 3]]) {
    let near = |a: &[u8; 3], b: &[u8; 3]| a.iter().zip(b).all(|(a, b)| a.abs_diff(*b) <= 12);
    assert_eq!(actual.len(), expected.len());
    assert!(
        actual.iter().zip(expected).all(|(a, b)| near(a, b)),
        "{actual:?} is not {expected:?}"
    );
}

#[test]
fn makes_a_small_upright_image_from_each_format() {
    let kinds = ["image/jpeg", "image/png", "image/webp"];
    for (format, kind) in FORMATS.into_iter().zip(kinds) {
        for (size, small) in [
            ((1600, 1200), (512, 384)),
            ((900, 1700), (271, 512)),
            ((600, 513), (512, 438)),
            // Never larger than the original.
            ((512, 512), (512, 512)),
            ((40, 30), (40, 30)),
        ] {
            let (result, image) = check(&photo(format, size.0, size.1));
            assert_eq!(result.original.kind, kind);
            assert_eq!((result.original.width, result.original.height), size);
            assert_eq!(image.dimensions(), small);
            assert_eq!(result.info.kind, "image/jpeg");
            close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
        }
    }
}

#[test]
fn keeps_at_least_one_pixel_of_a_thin_image() {
    for format in FORMATS {
        assert_eq!(check(&photo(format, 9000, 1)).1.dimensions(), (512, 1));
        assert_eq!(check(&photo(format, 3, 9000)).1.dimensions(), (1, 512));
        assert_eq!(check(&photo(format, 1, 1)).1.dimensions(), (1, 1));
    }
}

#[test]
fn drops_everything_but_the_pixels() {
    let position: Vec<u8> = LATITUDE.iter().flat_map(|n| n.to_le_bytes()).collect();
    let has = |bytes: &[u8], part: &[u8]| bytes.windows(part.len()).any(|window| window == part);
    for format in FORMATS {
        let input = with_metadata(format, 1);
        // The input really has all of it, or finding nothing would mean nothing.
        assert!(has(&input, &position) && input.ends_with(SECRET.as_bytes()));
        let count = input
            .windows(SECRET.len())
            .filter(|part| *part == SECRET.as_bytes())
            .count();
        assert!(count >= 3, "{format:?} has {count}");

        let (result, image) = check(&input);
        close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
        for part in [
            &position[..],
            SECRET.as_bytes(),
            b"Exif",
            b"MM\0\x2a",
            b"II\x2a\0",
        ] {
            assert!(!has(&result.bytes, part));
        }
        // The same pixels without metadata give the same file, byte for byte.
        let plain = thumbnail(&photo(format, 800, 600)).unwrap();
        assert!(result.bytes == plain.bytes);
    }
}

#[test]
fn turns_photos_upright() {
    let (r, g, b, w) = (RED, GREEN, BLUE, WHITE);
    let expected = [
        (1, [r, g, b, w]),
        (2, [g, r, w, b]),
        (3, [w, b, g, r]),
        (4, [b, w, r, g]),
        (5, [r, b, g, w]),
        (6, [b, r, w, g]),
        (7, [w, g, b, r]),
        (8, [g, w, r, b]),
        // Not a valid orientation.
        (9, [r, g, b, w]),
    ];
    for format in FORMATS {
        for (orientation, colors) in expected {
            let (result, image) = check(&with_metadata(format, orientation));
            close(&corners(&image), &colors);
            let (size, small) = match orientation {
                5..=8 => ((600, 800), (384, 512)),
                _ => ((800, 600), (512, 384)),
            };
            assert_eq!((result.original.width, result.original.height), size);
            assert_eq!(image.dimensions(), small);
        }
    }
}

#[test]
fn finds_the_orientation_in_every_form() {
    let picture = quarters(80, 60);
    let turned = [BLUE, RED, WHITE, GREEN];
    let plain = |format| encode(format, &picture.clone().into(), None);
    let jpeg = |exif: &[u8]| {
        let data = [&b"Exif\0\0"[..], exif].concat();
        let length = (data.len() as u16 + 2).to_be_bytes();
        let file = plain(Format::Jpeg);
        [&file[..2], &[0xff, 0xe1], &length, &data, &file[2..]].concat()
    };
    let png = |exif: &[u8], late: bool| {
        let file = plain(Format::Png);
        let at = if late { file.len() - 12 } else { 33 };
        [&file[..at], &png_chunk(b"eXIf", exif), &file[at..]].concat()
    };
    let webp = |exif: &[u8]| {
        let mut out = webp_extended(8, 80, 60);
        out.extend(&plain(Format::WebP)[12..]);
        out.extend(webp_chunk(b"EXIF", exif));
        webp_length(out)
    };
    for exif in exif_forms(6) {
        let prefixed = [&b"Exif\0\0"[..], &exif].concat();
        for input in [
            jpeg(&exif),
            png(&exif, false),
            png(&exif, true),
            png(&prefixed, false),
            webp(&exif),
            webp(&prefixed),
        ] {
            close(&corners(&check(&input).1), &turned);
        }
        // A cut or senseless one changes nothing.
        for length in 0..exif.len().min(30) {
            let input = webp(&exif[..length]);
            assert!(thumbnail(&input).is_ok(), "{length}");
        }
    }
    // The first of two counts, as in Pillow. Text before it in the same kind of segment does not.
    let six = jpeg(&exif(6));
    let segment = |data: &[u8]| {
        let length = (data.len() as u16 + 2).to_be_bytes();
        [&[0xff, 0xe1], &length[..], data].concat()
    };
    let upright = [&b"Exif\0\0"[..], &exif(1)].concat();
    let xmp = segment(b"http://ns.adobe.com/xap/1.0/\0<x/>");
    let after = six.len() - plain(Format::Jpeg).len() + 2;
    for second in [segment(&upright), segment(b"Exif\0\0broken")] {
        let input = [
            &six[..2],
            &xmp,
            &[0xff],
            &six[2..after],
            &second,
            &six[after..],
        ]
        .concat();
        close(&corners(&check(&input).1), &turned);
    }
    for wrong in [0, 9, 262, u16::MAX] {
        for exif in exif_forms(wrong) {
            let (_, image) = check(&webp(&exif));
            close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
        }
    }
}

#[test]
fn reads_lossy_webp_with_transparency() {
    // Still and animated, whether the container announces transparency or not.
    for flags in [0, 0x10, 0x02, 0x12] {
        let (result, image) = check(&lossy_alpha(flags, (8, 8), None));
        assert_eq!(result.info.kind, "image/png");
        for (x, _, pixel) in image.pixels() {
            if x < 4 {
                close(&[[pixel[0], pixel[1], pixel[2]]], &[[200, 30, 40]]);
                assert_eq!(pixel[3], 255);
            } else {
                assert_eq!(pixel, Rgba([0; 4]));
            }
        }
    }
}

/// Ordinary for an animation in which only a later frame has transparency.
#[test]
fn reads_opaque_lossy_webp_that_announces_transparency() {
    let picture = &LOSSY_WEBP[12..];
    let mut still = webp_extended(0x10, 8, 8);
    still.extend(picture);
    let mut animation = webp_extended(0x12, 8, 8);
    animation.extend(webp_chunk(b"ANIM", &[0; 6]));
    animation.extend(webp_frame((0, 0), (8, 8), picture));
    // A second frame with transparency, which is never decoded.
    let second = [&webp_chunk(b"ALPH", &[0; 65]), picture].concat();
    animation.extend(webp_frame((0, 0), (8, 8), &second));
    for input in [still, animation] {
        let (result, image) = check(&webp_length(input));
        assert_eq!(result.info.kind, "image/jpeg");
        close(&corners(&image), &[[200, 30, 40]; 4]);
    }
}

#[test]
fn puts_a_small_first_frame_in_its_place() {
    let frame = photo(Format::WebP, 40, 30);
    let mut out = webp_extended(2, 160, 120);
    out.extend(webp_chunk(b"ANIM", &[0; 6]));
    out.extend(webp_frame((100, 60), (40, 30), &frame[12..]));
    let (result, image) = check(&webp_length(out));
    assert_eq!((result.original.width, result.original.height), (160, 120));
    for (x, y, pixel) in image.pixels() {
        let inside = (100..140).contains(&x) && (60..90).contains(&y);
        assert_eq!(pixel[3], if inside { 255 } else { 0 });
    }
    close(
        &corners(&image.crop_imm(100, 60, 40, 30)),
        &[RED, GREEN, BLUE, WHITE],
    );
}

/// The decoder goes by the canvas alone. The image inside may have another size.
#[test]
fn refuses_webp_images_that_do_not_fit_their_canvas() {
    for flags in [0, 0x10, 0x02, 0x12] {
        for huge in [(12_000, 6_000), (16_383, 16_383), (8_000, 5_001)] {
            let input = lossy_alpha(flags, (8, 8), Some(huge));
            assert_eq!(thumbnail(&input).unwrap_err(), Reason::TooManyPixels);
        }
        for (canvas, inner) in [
            ((8, 8), (20, 20)),
            ((8, 8), (4, 16)),
            ((8, 8), (7, 8)),
            ((64, 64), (20, 20)),
            ((8, 8), (0, 8)),
        ] {
            let input = lossy_alpha(flags, canvas, Some(inner));
            assert_eq!(thumbnail(&input).unwrap_err(), Reason::CannotDecode);
        }
    }
    // The same for lossless images, and for a frame that hangs over the edge.
    let small = photo(Format::WebP, 40, 30);
    for (at, size) in [((0, 0), (41, 30)), ((0, 0), (80, 60)), ((42, 0), (40, 30))] {
        let mut out = webp_extended(2, 80, 60);
        out.extend(webp_chunk(b"ANIM", &[0; 6]));
        out.extend(webp_frame(at, size, &small[12..]));
        let reason = thumbnail(&webp_length(out)).unwrap_err();
        assert_eq!(reason, Reason::CannotDecode);
    }
    let mut out = webp_extended(0, 80, 60);
    out.extend(&small[12..]);
    assert_eq!(
        thumbnail(&webp_length(out)).unwrap_err(),
        Reason::CannotDecode
    );
}

#[test]
fn keeps_transparency_and_hides_nothing_behind_it() {
    for format in [Format::Png, Format::WebP] {
        for (width, height) in [(1500, 900), (700, 600), (100, 60)] {
            let input = encode(format, &half_transparent(width, height).into(), None);
            let (result, image) = check(&input);
            assert_eq!(result.info.kind, "image/png");
            let image = image.into_rgba8();
            for (x, _, Rgba([r, g, b, a])) in image.enumerate_pixels() {
                if *a == 0 {
                    assert_eq!([*r, *g, *b], [0; 3]);
                } else {
                    // The invisible green never shows, not even at the edge.
                    assert!(*r >= 200 && *g <= 45, "{r} {g} {b} {a} at {x}");
                }
            }
            assert_eq!(image.get_pixel(1, 1)[3], 255);
            assert_eq!(image.get_pixel(image.width() - 2, 1)[3], 0);
        }
    }
    let gray = image::GrayAlphaImage::from_pixel(700, 700, image::LumaA([200, 100]));
    let (_, image) = check(&encode(Format::Png, &gray.into(), None));
    let Rgba([r, _, _, a]) = image.get_pixel(256, 256);
    assert!(a.abs_diff(100) <= 1 && r.abs_diff(200) <= 2);
}

#[test]
fn an_unused_alpha_channel_is_dropped() {
    let image: DynamicImage = quarters(800, 600).into();
    let input = encode(Format::Png, &image.into_rgba8().into(), None);
    let (result, image) = check(&input);
    assert_eq!(result.info.kind, "image/jpeg");
    close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
}

#[test]
fn makes_a_picture_as_small_as_asked() {
    for side in [1, 128, 512] {
        for format in [Format::Png, Format::Jpeg, Format::WebP] {
            let options = Options { side, still: true };
            let result = make(&photo(format, 800, 600), options).unwrap();
            only_pixels(&result);
            let image = image::load_from_memory(&result.bytes).unwrap();
            assert_eq!(image.dimensions(), (side, (side * 3 / 4).max(1)));
        }
    }
    // Smaller than without `side`, which is a limit of its own.
    let options = Options {
        side: 128,
        still: true,
    };
    let middle = make(&photo(Format::Png, 300, 200), options).unwrap();
    assert_eq!((middle.info.width, middle.info.height), (128, 85));
    // Never larger than it was.
    let small = make(
        &photo(Format::Png, 8, 6),
        Options {
            side: 128,
            still: true,
        },
    )
    .unwrap();
    assert_eq!((small.info.width, small.info.height), (8, 6));
    for side in [0, 513] {
        let options = Options { side, still: false };
        let refused = make(&photo(Format::Png, 8, 6), options).unwrap_err();
        assert_eq!(refused, Reason::InvalidRequest);
    }
}

#[test]
fn the_costliest_small_picture_stays_far_below_256_kib() {
    // Noise with transparency, which no PNG can make smaller.
    let mut seed = 1_u32;
    let noise = RgbaImage::from_fn(128, 128, |_, _| {
        Rgba([0; 4].map(|_: u8| {
            seed = seed.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
            (seed >> 24) as u8 | 1
        }))
    });
    let input = encode(Format::Png, &noise.into(), None);
    let result = make(
        &input,
        Options {
            side: 128,
            still: true,
        },
    )
    .unwrap();
    assert_eq!(result.info.kind, "image/png");
    assert!(result.bytes.len() < 70_000, "{}", result.bytes.len());
}

#[test]
fn refuses_an_animation_only_for_who_wants_a_still_image() {
    let still = Options {
        side: 128,
        still: true,
    };
    for format in [Format::Png, Format::WebP] {
        let moving = animated(format, 40, 40, [GREEN, BLUE]);
        assert_eq!(make(&moving, still).unwrap_err(), Reason::Animated);
        assert!(make(
            &moving,
            Options {
                side: 128,
                still: false
            }
        )
        .is_ok());
    }
    // Transparency is another flag of the same byte.
    assert!(make(&with_metadata(Format::WebP, 1), still).is_ok());
}

#[test]
fn shows_the_first_frame_of_an_animation() {
    for format in [Format::Png, Format::WebP] {
        for size in [900, 60] {
            let (_, image) = check(&animated(format, size, size, [GREEN, BLUE]));
            close(&corners(&image), &[GREEN; 4]);
            let (_, image) = check(&animated(format, size, size, [BLUE, GREEN]));
            close(&corners(&image), &[BLUE; 4]);

            let clear = || half_transparent(size, size).into();
            let (_, image) = check(&animate(format, size, size, [clear(), clear()]));
            let middle = image.height() / 2;
            assert_eq!(image.get_pixel(1, middle)[3], 255);
            assert_eq!(image.get_pixel(image.width() - 2, middle)[3], 0);
        }
    }
}

#[test]
fn reads_unusual_kinds() {
    for color in [ColorType::Cmyk, ColorType::CmykAsYcck] {
        let (_, image) = check(&cmyk(800, 600, color));
        close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
    }
    let pixels = quarters(800, 600).into_raw();
    let (_, image) = check(&special_jpeg(&pixels, (800, 600), ColorType::Rgb, true));
    close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);

    let wide = sixteen_bits(800, 600);
    let (_, image) = check(&encode(Format::Png, &wide, None));
    close(&corners(&image), &[RED, GREEN, BLUE, WHITE]);
    for image in [
        DynamicImage::ImageRgba16(wide.to_rgba16()),
        DynamicImage::ImageLuma16(wide.to_luma16()),
        DynamicImage::ImageLumaA16(wide.to_luma_alpha16()),
        DynamicImage::ImageLuma8(wide.to_luma8()),
    ] {
        let small = check(&encode(Format::Png, &image, None)).1;
        let gray = !image.color().has_color();
        let dark = corners(&small)[0];
        assert!(!gray || dark[0].abs_diff(dark[1]) <= 2);
        assert!(corners(&small)[3][0] > 240);
    }
    let gray = DynamicImage::ImageLuma8(wide.to_luma8());
    check(&encode(Format::Jpeg, &gray, None));

    let (_, image) = check(LOSSY_WEBP);
    close(&corners(&image), &[[200, 30, 40]; 4]);
}

#[test]
fn goes_by_the_content_and_takes_three_types() {
    let mut avif = b"\0\0\0\x20ftypavif".to_vec();
    avif.resize(64, 0);
    for other in [
        &b""[..],
        b"\0",
        b"GIF89a\x01\0\x01\0\0\0\0;",
        b"BM\x3a\0\0\0\0\0\0\0\x36\0\0\0",
        b"II\x2a\0\x08\0\0\0",
        b"\0\0\x01\0\x01\0\x10\x10",
        b"<svg xmlns=\"http://www.w3.org/2000/svg\"/>",
        b"%PDF-1.7",
        b"P6 1 1 255 abc",
        b"qoif\0\0\0\x01\0\0\0\x01\x03\0",
        b"RIFF\x04\0\0\0WAVE",
        &avif,
        &[0; 4096],
    ] {
        assert_eq!(thumbnail(other).unwrap_err(), Reason::UnsupportedType);
    }
    for start in [
        &b"\x89PNG\r\n\x1a\n"[..],
        b"\xff\xd8\xff",
        b"RIFF\0\0\0\0WEBP",
    ] {
        assert_eq!(thumbnail(start).unwrap_err(), Reason::CannotDecode);
    }
}

#[test]
fn refuses_too_many_bytes() {
    let mut input = photo(Format::Jpeg, 80, 60);
    input.resize(MAX_INPUT, 0);
    assert!(thumbnail(&input).is_ok());
    input.push(0);
    assert_eq!(thumbnail(&input).unwrap_err(), Reason::InvalidRequest);
}

/// A few bytes that announce a huge image. None of them has pixel data, so any attempt to
/// decode one would give `CannotDecode` instead.
#[test]
fn refuses_decompression_bombs_by_their_announced_size() {
    let png = |width, height, bits, color| {
        let mut out = png_header(width, height, bits, color);
        out.extend(png_chunk(b"IDAT", b""));
        out
    };
    let jpeg = |width: u16, height: u16, progressive: bool| {
        let pixels = [200; 16 * 16 * 3];
        let mut out = special_jpeg(&pixels, (16, 16), ColorType::Rgb, progressive);
        let marker = [0xff, if progressive { 0xc2 } else { 0xc0 }];
        let at = out.windows(2).position(|part| part == marker).unwrap();
        out[at + 5..at + 7].copy_from_slice(&height.to_be_bytes());
        out[at + 7..at + 9].copy_from_slice(&width.to_be_bytes());
        out
    };
    let lossless = |width: u32, height: u32| {
        let size = (width - 1) | (height - 1) << 14;
        let mut data = vec![0x2f];
        data.extend(size.to_le_bytes());
        let mut out = b"RIFF\0\0\0\0WEBP".to_vec();
        out.extend(webp_chunk(b"VP8L", &data));
        webp_length(out)
    };
    let lossy = |width: u16, height: u16| {
        let mut out = LOSSY_WEBP.to_vec();
        out[26..28].copy_from_slice(&width.to_le_bytes());
        out[28..30].copy_from_slice(&height.to_le_bytes());
        out
    };
    let animated = |width, height| {
        let mut out = webp_extended(2, width, height);
        out.extend(webp_chunk(b"ANIM", &[0; 6]));
        out.extend(webp_chunk(b"ANMF", &[0; 32]));
        webp_length(out)
    };
    for bomb in [
        png(20_000, 20_000, 1, 0),
        png(16_385, 1, 8, 2),
        png(1, 16_385, 8, 2),
        png(8_000, 5_001, 8, 2),
        png(i32::MAX as u32, i32::MAX as u32, 16, 6),
        // Few enough pixels, but eight bytes for each.
        png(5_000, 4_001, 16, 6),
        jpeg(u16::MAX, u16::MAX, false),
        jpeg(u16::MAX, u16::MAX, true),
        jpeg(16_385, 16, false),
        jpeg(8_000, 5_001, false),
        lossless(16_384, 16_384),
        lossless(8_000, 5_001),
        lossy(16_383, 16_383),
        lossy(8_000, 5_001),
        animated(1 << 24, 1),
        animated(16_384, 16_384),
        animated(8_000, 5_001),
    ] {
        assert!(bomb.len() < 1000);
        assert_eq!(thumbnail(&bomb).unwrap_err(), Reason::TooManyPixels);
    }
    // One step below the limit it does try to decode them.
    for small in [png(8_000, 5_000, 8, 2), lossless(8_000, 5_000)] {
        assert_eq!(thumbnail(&small).unwrap_err(), Reason::CannotDecode);
    }
}

#[test]
fn a_cut_file_is_refused_or_partly_gray() {
    for format in FORMATS {
        let whole = photo(format, 80, 60);
        for length in 0..whole.len() {
            match thumbnail(&whole[..length]) {
                // Browsers show the first part of a cut JPEG too.
                Ok(result) => {
                    let end = whole.len() - 12;
                    assert!(
                        format == Format::Jpeg || length >= end,
                        "{format:?} {length}"
                    );
                    assert_eq!((result.info.width, result.info.height), (80, 60));
                }
                Err(reason) => assert!(
                    reason == Reason::CannotDecode
                        || reason == Reason::UnsupportedType && length < 12
                ),
            }
        }
    }
}

/// A short, repeatable version of the fuzzing in `fuzz/`.
#[test]
fn damaged_files_never_break_the_rules() {
    let mut state = 0x2545_f491_4f6c_dd1du64;
    let mut random = |below: usize| {
        state ^= state << 13;
        state ^= state >> 7;
        state ^= state << 17;
        (state % below as u64) as usize
    };
    let mut decoded = 0;
    for sample in small_samples() {
        for _ in 0..150 {
            let mut input = sample.clone();
            for _ in 0..=random(4) {
                let at = random(input.len());
                match random(4) {
                    0 => input[at] = random(256) as u8,
                    1 => input[at] ^= 1 << random(8),
                    2 => input.truncate(at.max(1)),
                    _ => {
                        let end = input.len().min(at + random(16));
                        input.drain(at..end);
                    }
                }
                if input.is_empty() {
                    break;
                }
            }
            if thumbnail(&input).is_ok() {
                check(&input);
                decoded += 1;
            }
        }
    }
    assert!(decoded > 50, "only {decoded} got through");
}

/// Worst cases that pass the size check. Noise does not compress, which makes them large.
#[test]
fn the_largest_result_is_bounded() {
    let mut state = 1u32;
    let noise = RgbaImage::from_fn(512, 512, |_, _| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let [_, a, b, c] = state.to_le_bytes();
        Rgba([a, b, c, a | 1])
    });
    let input = encode(Format::Png, &noise.into(), None);
    let (result, _) = check(&input);
    assert_eq!(result.info.kind, "image/png");
    assert!(result.bytes.len() <= 1_100_000, "{}", result.bytes.len());
}

fn small_samples() -> Vec<Vec<u8>> {
    let mut out = vec![LOSSY_WEBP.to_vec()];
    for flags in [0x10, 0x12] {
        out.push(lossy_alpha(flags, (8, 8), None));
        out.push(lossy_alpha(flags, (24, 24), Some((8, 8))));
    }
    for format in FORMATS {
        out.push(photo(format, 40, 30));
        out.push(with_metadata(format, 6));
    }
    for format in [Format::Png, Format::WebP] {
        out.push(animated(format, 20, 20, [RED, BLUE]));
        out.push(encode(format, &half_transparent(40, 30).into(), None));
    }
    out.push(encode(Format::Png, &sixteen_bits(40, 30), None));
    out.push(cmyk(40, 30, ColorType::Cmyk));
    out.push(cmyk(40, 30, ColorType::CmykAsYcck));
    let pixels = quarters(40, 30).into_raw();
    out.push(special_jpeg(&pixels, (40, 30), ColorType::Rgb, true));
    out
}

/// Writes files for the fuzzer and for `unit.py` into the directories they name.
#[test]
#[ignore = "writes files"]
fn write_samples() {
    if let Ok(seeds) = std::env::var("MEDIA_SEEDS") {
        for (number, sample) in small_samples().into_iter().enumerate() {
            std::fs::write(format!("{seeds}/{number}"), sample).unwrap();
        }
    }
    if let Ok(large) = std::env::var("MEDIA_LARGE") {
        for (name, bytes) in large_samples() {
            std::fs::write(format!("{large}/{name}"), bytes).unwrap();
        }
    }
}

/// The most expensive images that pass the size check, and one large photo.
fn large_samples() -> Vec<(&'static str, Vec<u8>)> {
    let (width, height) = (8_000, 5_000);
    let size = (width as u16, height as u16);
    let image = quarters(width, height);
    let clear = half_transparent(width, height);
    vec![
        ("photo.jpg", noisy_photo()),
        (
            "progressive.jpg",
            special_jpeg(image.as_raw(), size, ColorType::Rgb, true),
        ),
        ("cmyk.jpg", {
            let pixels: Vec<u8> = image.pixels().flat_map(|p| [p[0], p[1], p[2], 0]).collect();
            special_jpeg(&pixels, size, ColorType::Cmyk, true)
        }),
        (
            "clear.png",
            encode(Format::Png, &clear.clone().into(), None),
        ),
        (
            "clear.webp",
            encode(Format::WebP, &clear.clone().into(), None),
        ),
        ("deep.png", {
            let deep = sixteen_bits(5_000, 4_000).into_rgba16();
            encode(Format::Png, &deep.into(), None)
        }),
        (
            "animated.webp",
            animate(
                Format::WebP,
                width,
                height,
                [clear.clone(), clear.clone()].map(Into::into),
            ),
        ),
        // Hostile on purpose. Whether they are refused or not, they must stay in bounds.
        ("scans.jpg", many_scans(image.as_raw(), size)),
        ("profile.png", {
            // On the largest image, so that both costs come together.
            let data = [&b"icc\0\0"[..], &gigabytes()].concat();
            let large = encode(Format::Png, &clear.clone().into(), None);
            let profile = png_chunk(b"iCCP", &data[..MAX_INPUT - large.len() - 12]);
            [&large[..33], &profile, &large[33..]].concat()
        }),
        ("text.png", {
            let data = [&b"Raw profile type iptc\0\0"[..], &gigabytes()].concat();
            with_png_chunk(b"zTXt", &data)
        }),
        ("tables.webp", huffman_bomb(width, height)),
        ("overlong.png", {
            let mut out = png_header(8, 8, 8, 2);
            out.extend(png_chunk(b"IDAT", &gigabytes()));
            out.extend(png_chunk(b"IEND", b""));
            out
        }),
    ]
}

fn with_png_chunk(name: &[u8; 4], data: &[u8]) -> Vec<u8> {
    let small = photo(Format::Png, 8, 8);
    [&small[..33], &png_chunk(name, data), &small[33..]].concat()
}

/// Close to 8 MiB of compressed data that unpacks to more than 7 GiB of zeros.
fn gigabytes() -> Vec<u8> {
    let mut encoder = ZlibEncoder::new(Vec::new(), Compression::best());
    encoder.write_all(&[0; 1 << 20]).unwrap();
    encoder.flush().unwrap();
    let start = encoder.get_ref().len();
    encoder.write_all(&vec![0; 64 << 20]).unwrap();
    encoder.flush().unwrap();
    let mut out = encoder.get_ref().clone();
    // Each flushed part stands on its own, so it can be repeated.
    let part = out[start..].to_vec();
    while out.len() + part.len() < MAX_INPUT - 1000 {
        out.extend(&part);
    }
    out
}

/// A progressive photo that repeats its scans until it reaches 8 MiB.
fn many_scans(pixels: &[u8], size: (u16, u16)) -> Vec<u8> {
    let plain = special_jpeg(pixels, size, ColorType::Rgb, true);
    let scans = plain.windows(2).position(|part| part == [0xff, 0xda]);
    let (mut out, scans) = (
        plain[..plain.len() - 2].to_vec(),
        &plain[scans.unwrap()..plain.len() - 2],
    );
    while out.len() + scans.len() < MAX_INPUT {
        out.extend(scans);
    }
    out.extend([0xff, 0xd9]);
    out
}

/// 16 megapixels with enough detail to come close to 8 MiB.
fn noisy_photo() -> Vec<u8> {
    let mut state = 1u32;
    let image = image::RgbImage::from_fn(4_560, 3_420, |x, y| {
        state = state.wrapping_mul(1_664_525).wrapping_add(1_013_904_223);
        let noise = (state >> 26) as u8;
        image::Rgb([
            (x / 20) as u8 / 2 + noise,
            (y / 15) as u8 / 2 + noise,
            ((x + y) / 40) as u8 / 2 + noise,
        ])
    });
    encode(Format::Jpeg, &image.into(), Some(exif(6)))
}
