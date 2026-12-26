# Audio SFU

This service forwards voice audio between the members of a room on one Intercord host. It is one small process with one thread, built on [str0m](https://github.com/algesten/str0m). The [protocol document](../../docs/sfu-protocol.md) defines what it accepts and guarantees, and the [voice contract](../../docs/voice-chat.md) defines the system around it.

**It is not part of a working voice feature yet.** The gateway does not connect to it, and no TURN server or client audio is in place.

## Run it

It needs Unix sockets, so it runs on Linux. Building needs a C compiler, because str0m's certificate library brings AWS-LC with it.

```sh
cargo build --release --locked
target/release/intercord-sfu /etc/intercord/sfu.json
```

```json
{
  "version": 1,
  "socket": "/run/intercord-sfu/control.sock",
  "media": "10.77.3.2:3479",
  "relay": "10.77.3.1",
  "communities": [
    {
      "origin": "https://chat.example",
      "community": "0194ad36-298f-7b7a-aee5-a860e50fef23",
      "public_key": "s3f0-9HDW8xJy6hJjS-g57ijKqNRcefVR1hzT7rroA8"
    }
  ],
  "limits": {"seats": 128, "rooms": 32, "seats_per_room": 64, "seats_per_member": 3}
}
```

- `socket` must be in a directory with mode `0700` that belongs to the same user. The gateway must run as that user, on the same host.
- `media` is the only address used for audio. `relay` is the TURN server's relay address, the only one audio may come from. Both must be private or loopback. Make sure with your network setup that nothing else reaches `media`.
- `public_key` is the unpadded base64url form of `Intercord.Gateway.VoiceGrant.public_key/1`. It is not secret, but whoever can change it can admit anyone.
- `limits` is optional.

## Check it

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

The tests start the service and connect real WebRTC clients to it over loopback UDP. str0m plays the client. On Windows a loopback TCP connection replaces the Unix socket, and the tests of the program itself are skipped.

`tests/fixtures/elixir_grant.json` was signed by `Intercord.Gateway.VoiceGrant` with a test key of the bytes 0 to 31. `tests/fixtures/chromium_publish.sdp` and `chromium_listen.sdp` are offers from desktop Chrome 159 with one bundled transport.

## Where things are

| File | Work |
| --- | --- |
| `contract.rs` | The numbers shared with the client signaling format |
| `grant.rs`, `config.rs`, `wire.rs`, `offer.rs` | Strict decoding of everything that comes in |
| `engine.rs` | Seats, rooms, expiry and forwarding |
| `slots.rs`, `meter.rs`, `ended.rs` | Receive slots, rate limits and speaking, ended seats |
| `peer.rs` | The only code that calls str0m, with its memory caps and panic guard |
| `server.rs`, `control.rs` | The event loop and the gateway connection |
