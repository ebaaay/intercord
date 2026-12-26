# Thumbnail maker

`intercord-media` turns one image into a small one. It is a separate process because image files from strangers are a common way to attack a program. It has no network, database or secrets, and it never learns who sent the image.

**Nothing calls it yet.** Storing thumbnails and showing them to members come in later changes.

## What it does

- **Types.** PNG, JPEG and WebP, decided by the content. It ignores names and claimed types.
- **Size.** It reads the announced size first and refuses an image that is too large before it decodes a pixel.
- **Output.** At most 512 by 512 pixels, never larger than the original. JPEG, or PNG if the image has transparency.
- **Metadata.** The thumbnail is written from pixels alone. EXIF, GPS positions, color profiles, comments and data after the image are gone. Photos are turned upright first.
- **Animations.** Only the first frame.

| Limit | Value |
| --- | --- |
| Input | 8 MiB, the attachment limit |
| Width and height | 16,384 pixels |
| Total | 40 million pixels, or 20 million for 16-bit RGBA |
| Time | 10 seconds, then the process ends |
| Memory, set by the unit | 512 MiB |

## Protocol, version 1

The program reads one request from standard input, writes one answer to standard output and exits. Each frame is a length in four bytes, big endian, followed by that many bytes. Erlang calls this `{packet, 4}`.

A request is two frames. The first has at most 256 bytes and exactly this content. The second is the image.

```json
{"version": 1}
```

The answer is one JSON frame. After `ok`, a second frame carries exactly `length` bytes, the thumbnail.

```json
{"version": 1, "status": "ok", "original": {"type": "image/jpeg", "width": 3024, "height": 4032}, "thumbnail": {"type": "image/jpeg", "width": 384, "height": 512}, "length": 24817}
```

```json
{"version": 1, "status": "refused", "reason": "too_many_pixels"}
```

Both sizes are those of the upright image. The reasons are `invalid_request`, `unsupported_type`, `too_many_pixels` and `cannot_decode`.

An early end without a full answer is a failure. It means that the image crashed the decoder, or needed too much time or memory. Other requests are not affected. Do not try the same image again.

## Install

Build with `cargo build --locked --release` in this directory. Then run as root from the repository root:

```sh
install -D -m 755 services/media/target/release/intercord-media /usr/local/lib/intercord/intercord-media
install -m 644 deploy/intercord-media.socket deploy/intercord-media@.service /etc/systemd/system/
install -d -m 755 /var/lib/intercord-media
systemctl daemon-reload
```

`systemctl enable --now intercord-media.socket` turns it on. Only root and the `intercord` group can use `/run/intercord-media.sock`. systemd starts one process for each request, two at most, under a user of its own. Two at once can use 1 GiB.

The [unit](../../deploy/intercord-media@.service) shows the process nothing but itself, the system libraries and the name of the operating system. `/var/lib/intercord-media` is the empty directory it sees as `/`. Without it the service does not start. It has no network, cannot open a socket or use io_uring, and cannot write data to any file.

## Tests

`cargo test` makes every test image in code. CI also runs two more checks:

- `tests/unit.py` runs the real unit on a disposable machine, with the costliest and most hostile images. It prints time and peak memory, and tries to break out of the sandbox.
- `cargo fuzz run thumbnail` in `fuzz/` runs for five minutes. It needs a nightly compiler and [cargo-fuzz](https://github.com/rust-fuzz/cargo-fuzz).

## Known gaps

- Color profiles are dropped, not applied. Photos in a wide color space such as Display P3 look slightly duller, and CMYK colors are approximate.
- A JPEG that is cut off gives a thumbnail that is partly gray, as in browsers.
