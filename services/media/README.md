# Thumbnail maker

`intercord-media` turns one image into a small one. It is a separate process because image files from strangers are a common way to attack a program. It has no network, database or secrets, and it never learns who sent the image.

**The [community host](../../deploy/host/README.md) installs it and connects the gateway to it.** The gateway [asks it for a thumbnail](../elixir/gateway/lib/gateway/thumbnails.ex) when a member changes the picture of the community, [adds an emoji or a sticker or changes the icon of a role or the banner](../../docs/expressions.md), and when one asks for the [thumbnail of an attachment](../elixir/gateway/lib/gateway/attachment_thumbnails.ex). Without it, the pictures that are there can still be shown and removed, attachments have no thumbnails, and everything else works.

## What it does

- **Types.** PNG, JPEG and WebP, decided by the content. It ignores names and claimed types.
- **Size.** It reads the announced size first and refuses an image that is too large before it decodes a pixel. A WebP announces two sizes, for the canvas and for the image on it. Both count, and they must match.
- **Output.** At most 512 by 512 pixels, never larger than the original. JPEG, or PNG if the image has transparency.
- **Metadata.** The thumbnail is written from pixels alone. EXIF, GPS positions, color profiles, comments and data after the image are gone. So are colors behind full transparency, if the file says that it has transparency. Photos are turned upright first.
- **Animations.** Only the first frame, or a refusal if the caller wants a still image.

| Limit | Value |
| --- | --- |
| Input | 8 MiB, the attachment limit |
| Width and height | 16,384 pixels |
| Total | 40 million pixels, or 20 million for 16-bit RGBA |
| Time | 10 seconds, then the process ends |
| Memory, set by the unit | 512 MiB |

## Protocol, version 1

The program reads one request from standard input, writes one answer to standard output and exits. Each frame is a length in four bytes, big endian, followed by that many bytes. Erlang calls this `{packet, 4}`.

First the program sends this frame, before it reads anything:

```json
{"version": 1, "status": "ready"}
```

The caller waits for it and then sends the request, which is two frames. The first has at most 256 bytes. The second is the image.

```json
{"version": 1}
```

Two more fields can stand in the first frame. `side` is the longest side of the result, from 1 to 512. Without it, it is 512. With `"still": true`, an animated PNG or WebP is refused instead of becoming its first frame. A program from before these fields refuses them as `invalid_request`.

```json
{"version": 1, "side": 128, "still": true}
```

The result is one JSON frame. After `ok`, one more frame carries exactly `length` bytes, the thumbnail.

```json
{"version": 1, "status": "ok", "original": {"type": "image/jpeg", "width": 3024, "height": 4032}, "thumbnail": {"type": "image/jpeg", "width": 384, "height": 512}, "length": 24817}
```

```json
{"version": 1, "status": "refused", "reason": "too_many_pixels"}
```

Both sizes are those of the upright image. The reasons are `invalid_request`, `unsupported_type`, `too_many_pixels`, `cannot_decode` and, only if the request asks for a still image, `animated`.

### What the caller must do

- **Queue.** Open no more connections at once than `MaxConnections` allows, which is one. systemd closes any further one at once. It may also do so for a moment after the last request, until that process has left.
- **Know the two kinds of early end.** If the connection closes before `ready`, nobody has seen the request. If it closes after `ready` but before the full result, the image probably needed too much time or memory or crashed the decoder. When the host itself runs short of memory, the kernel also ends this process first, so one later retry is fair. Other requests are not affected.
- **Set deadlines.** A deadline that passes counts like a close at that point. Close the connection.

  | Step | Deadline | If it fails |
  | --- | --- | --- |
  | `ready` | 5 seconds after connecting | Wait 100 milliseconds and connect again, for 20 seconds in all, because an abandoned request can hold the only place for 10. Then report the unit as unavailable |
  | Full result | 20 seconds after `ready` | Try this image once more, 5 minutes later. Then give up on it |

- **Treat the result as hostile.** A broken decoder could be made to say anything. Refuse a JSON frame above 512 bytes and a thumbnail above 1,100,000 bytes. Accept only `image/jpeg` and `image/png`, check that the first bytes agree, and that both sides are between 1 and 512, or the side that it asked for.
- **Do not take `ok` for undamaged.** A damaged or cut JPEG can give a gray or garbled picture, as in browsers.

## Install

`deploy/host/intercord-host.sh` does all of this for a community host. Do not do it by hand there. The steps below are for any other gateway.

Build with `cargo build --locked --release` in this directory. Then run as root from the repository root:

```sh
groupadd --system --force intercord
install -D -m 755 services/media/target/release/intercord-media /usr/local/lib/intercord/intercord-media
install -m 644 deploy/intercord-media.socket deploy/intercord-media@.service /etc/systemd/system/
install -d -m 755 /var/lib/intercord-media
systemctl daemon-reload
```

The socket belongs to the group `intercord`. The first line creates it, or does nothing if it exists. The user that runs the gateway must be in this group, and nobody else has to be. For the user `intercord` from the [host guide](../../deploy/README.md) it is the main group already. If you create that user after this step, add `-g intercord` to its `useradd` command. For any other user, run `usermod -aG intercord <user>` and restart the gateway.

`systemctl enable --now intercord-media.socket` turns it on. Only root and the `intercord` group can use `/run/intercord-media.sock`. systemd starts one process for each request, one at a time, under a user of its own. To allow more, raise `MaxConnections` and plan 512 MiB for each.

Then set `INTERCORD_MEDIA_SOCKET=/run/intercord-media.sock` for the gateway and restart it. Without this setting the gateway never connects. The gateway sends one image at a time, so a higher `MaxConnections` does not make it faster.

The [unit](../../deploy/intercord-media@.service) shows the process nothing but itself, the system libraries, the name of the operating system and, read-only, `/sys`. That holds information about the hardware and the kernel, and it can include the names of other services on the host. `/var/lib/intercord-media` is the empty directory it sees as `/`. Without it the service does not start. It has no network, cannot open a socket or use io_uring, and cannot write data to any file.

## Tests

`cargo test` makes every test image in code. CI also runs two more checks:

- `tests/unit.py` runs the real unit on a disposable machine, with the costliest and most hostile images. It prints time and peak memory, and tries to break out of the sandbox.
- `cargo fuzz run thumbnail` in `fuzz/` runs for five minutes. It needs a nightly compiler and [cargo-fuzz](https://github.com/rust-fuzz/cargo-fuzz).

## Known gaps

- Color profiles are dropped, not applied. Photos in a wide color space such as Display P3 look slightly duller, and CMYK colors are approximate.
- A small WebP can make the decoder ask for more than 800 MiB, with up to 65,536 sets of Huffman tables. The kernel ends the process at 512 MiB, so such an image gives no result. Counting the sets first would take a second decoder for that format.
