//! Any input gives a refusal or a small, valid thumbnail. It never panics.
#![no_main]

use intercord_media::{thumbnail, MAX_THUMBNAIL};

libfuzzer_sys::fuzz_target!(|input: &[u8]| {
    if let Ok(result) = thumbnail(input) {
        let image = image::load_from_memory(&result.bytes).unwrap();
        assert_eq!(
            (image.width(), image.height()),
            (result.info.width, result.info.height)
        );
        assert!(image.width().max(image.height()) <= MAX_THUMBNAIL);
    }
});
