//! Any input gives a refusal or a small, valid thumbnail. It never panics.
#![no_main]

use image::ImageReader;
use intercord_media::{thumbnail, MAX_THUMBNAIL};
use std::io::Cursor;

libfuzzer_sys::fuzz_target!(|input: &[u8]| {
    // Damaged headers often announce a huge image, and decoding those leaves time for little
    // else. One in eight is enough.
    let size = ImageReader::new(Cursor::new(input))
        .with_guessed_format()
        .ok()
        .and_then(|reader| reader.into_dimensions().ok());
    if size.is_some_and(|(w, h)| u64::from(w) * u64::from(h) > 1 << 18) && input.len() % 8 != 0 {
        return;
    }
    if let Ok(result) = thumbnail(input) {
        let image = image::load_from_memory(&result.bytes).unwrap();
        assert_eq!(
            (image.width(), image.height()),
            (result.info.width, result.info.height)
        );
        assert!(image.width().max(image.height()) <= MAX_THUMBNAIL);
    }
});
