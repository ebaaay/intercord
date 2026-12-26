# Audio SFU

This service forwards voice audio between the members of a room on one Intercord host. It is one small process with one thread, built on [str0m](https://github.com/algesten/str0m). The [protocol document](../../docs/sfu-protocol.md) defines what it accepts and guarantees, and the [voice contract](../../docs/voice-chat.md) defines the system around it.

**It is not part of a working voice feature yet.** The gateway does not connect to it, and no TURN server or client audio is in place.

## Run it

It needs Unix sockets, so it runs on Linux. Building needs a C compiler, because str0m uses AWS-LC for encryption.

```sh
cargo build --release --locked
target/release/intercord-sfu /etc/intercord/sfu.json
```

```json
{
  "version": 1,
  "socket": "/run/intercord-sfu/control.sock",
  "gateway_uid": 998,
  "media": "10.77.3.2:3479",
  "relay": "10.77.3.1",
  "communities": [
    {
      "origin": "https://chat.example",
      "community": "0194ad36-298f-7b7a-aee5-a860e50fef23",
      "public_key": "s3f0-9HDW8xJy6hJjS-g57ijKqNRcefVR1hzT7rroA8"
    }
  ],
  "limits": {"seats": 128, "rooms": 32, "seats_per_room": 64, "seats_per_member": 1}
}
```

- **Run it as its own user**, not as the gateway's. It handles packets from strangers, and as the gateway's user it could read the gateway's secrets. For example, create the user `intercord-sfu` with the main group `intercord-voice`, and add the gateway's user to that group. Use the group for nothing else.
- `socket` must be in a directory that belongs to `intercord-sfu:intercord-voice` with mode `0750`. With systemd, `User=intercord-sfu`, `Group=intercord-voice`, `RuntimeDirectory=intercord-sfu` and `RuntimeDirectoryMode=0750` do this.
- `gateway_uid` is the number that `id -u` prints for the gateway's user. Nobody else may connect. The gateway must run on the same host.
- `media` is the only address used for audio. `relay` is the TURN server's relay address, the only one audio may come from. Both must be private or loopback. Make sure with your network setup that nothing else reaches `media`, and that nothing else listens on that address on any port.
- `public_key` is the unpadded base64url form of `Intercord.Gateway.VoiceGrant.public_key/1`. It is not secret, but whoever can change it can admit anyone.
- `limits` is optional.

## Check it

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

The tests start the service and connect real WebRTC clients to it over loopback UDP. str0m plays the client. On Windows a loopback TCP connection replaces the Unix socket, and the tests of the program itself are skipped.

## Capacity

`examples/load.rs` measures how many people one process carries. These are its results on a GitHub-hosted Ubuntu 24.04 machine (4 cores of an Intel Xeon 6975P-C, 16 GB) on 2026-12-26. Nothing else ran there, but the clients shared the other three cores. Each speaker sent 50 packets of 80 bytes a second without a pause, and there was no TURN server in between.

| Rooms of 64 people | Packets sent a second | Lost | SFU, of one core | Memory |
| --- | --- | --- | --- | --- |
| 1, with 3 talking | 9,300 | 0.04% | 7% | 36 MB |
| 1, with 16 talking | 49,700 | none | 24% | 40 MB |
| 2, with 16 talking | 98,800 | none | 48% | 71 MB |
| 3, with 16 talking | 146,800 | none | 71% | 101 MB |

On a small Debian 13 virtual machine (3 cores), with another build running, one full room took 56% of a core, also without loss.

The default of 128 seats is two such rooms. The SFU uses one thread, so one core is the end. Measure on your own machine before you raise the limit.

`tests/fixtures/elixir_grant.json` was signed by `Intercord.Gateway.VoiceGrant` with a test key of the bytes 0 to 31. `tests/fixtures/chromium_publish.sdp` and `chromium_listen.sdp` are offers from desktop Chrome 159 with one bundled transport.

## Where things are

| File | Work |
| --- | --- |
| `contract.rs` | The numbers shared with the client signaling format |
| `grant.rs`, `config.rs`, `wire.rs`, `offer.rs` | Strict decoding of everything that comes in |
| `engine.rs` | Seats, rooms, expiry and forwarding |
| `slots.rs`, `meter.rs`, `ended.rs` | Receive slots, rate limits and speaking, ended seats |
| `peer.rs`, `dtls.rs` | The only code that calls str0m, with its memory caps and panic guard, and the shared certificate |
| `server.rs`, `control.rs` | The event loop and the gateway connection |
