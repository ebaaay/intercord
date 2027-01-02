# SFU

This service forwards voice audio between the members of a room on one Intercord host. It can also forward cameras and screens, but no host offers them yet. It is one small process with one thread, built on [str0m](https://github.com/algesten/str0m). The [protocol document](../../docs/sfu-protocol.md) defines what it accepts and guarantees, and the [voice contract](../../docs/voice-chat.md) defines the system around it.

A host offers voice only after its operator has [switched it on](../../docs/voice-turn.md#switch-voice-on). The gateway and the app are tested with this service in [real browsers](../../tools/voice-it/README.md) and in [Vesktop](../../tools/client-harness/member/member-voice.mjs).

## Run it

On a community host, [deploy/sfu](../../docs/voice-turn.md#install-the-voice-service) installs it as a systemd service with its own user, limits and network, and writes its settings. This is what it needs without that.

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
  "limits": {"seats": 64, "rooms": 32, "seats_per_room": 64, "seats_per_member": 1, "pictures": 64, "viewers_per_picture": 25}
}
```

- **Run it as its own user**. It refuses to start as root or as the gateway's user. It handles packets from strangers, and as one of those it could read the gateway's secrets. `--same-user-for-tests` allows the gateway's user, never root, and logs a warning. Do not use it outside of tests. For example, create the user `intercord-sfu` with the main group `intercord-voice`, and add the gateway's user to that group. Use the group for nothing else.
- `socket` must be in a directory that belongs to `intercord-sfu:intercord-voice` with mode `0750`. With systemd, `User=intercord-sfu`, `Group=intercord-voice`, `RuntimeDirectory=intercord-sfu` and `RuntimeDirectoryMode=0750` do this.
- `gateway_uid` is the number that `id -u` prints for the gateway's user. Nobody else may connect. The gateway must run on the same host.
- `media` is the only address used for media. `relay` is the TURN server's relay address, the only one media may come from. Both must be private or loopback. Make sure with your network setup that nothing else reaches `media`, and that nothing else listens on that address on any port.
- `public_key` is the unpadded base64url form of `Intercord.Gateway.VoiceGrant.public_key/1`. It is not secret, but whoever can change it can admit anyone.
- `limits` is optional. `pictures` counts the seats that send or watch a camera or screen, and `0` allows none. Each viewer costs your upload up to 1 Mbit/s for a screen and 0.4 Mbit/s for a camera, and the limit of the service is a quarter higher.

Then set `INTERCORD_SFU_SOCKET=/run/intercord-sfu/control.sock` for the gateway and restart it. Without this setting the gateway never connects. The setting does not turn on voice for members.

## Check it

```sh
cargo fmt --all -- --check
cargo clippy --locked --all-targets -- -D warnings
cargo test --locked
```

`services/elixir/gateway/test/voice_sfu_service_test.exs` runs the gateway's side against the program. Build it with `cargo build --locked`, set `INTERCORD_TEST_SFU` to the absolute path of `target/debug/intercord-sfu` and run `mix test test/voice_sfu_service_test.exs` in `services/elixir/gateway`.

The tests start the service and connect real WebRTC clients to it over loopback UDP. str0m plays the client. On Windows a loopback TCP connection replaces the Unix socket, and the tests of the program itself are skipped.

## Capacity

`examples/load.rs` measures how many people one process carries. The result depends on the processor, so run it on your own machine before you raise the limits.

These are its results from 2026-12-26. Each room had 64 people. Each speaker sent 50 packets of 80 bytes a second without a pause. The clients ran on the same machine, on the other cores, and there was no TURN server in between.

| Machine | Rooms and speakers | Packets sent a second | Lost | SFU, of one core | Memory |
| --- | --- | --- | --- | --- | --- |
| Hosted Ubuntu 24.04, 4 cores, Intel Xeon 6975P-C | 1 room, 3 talking | 9,300 | 0.04% | 7% | 36 MB |
| | 1 room, 16 talking | 49,700 | none | 24% | 40 MB |
| | 2 rooms, 16 talking in each | 98,800 | none | 48% | 71 MB |
| | 3 rooms, 16 talking in each | 146,800 | none | 71% | 101 MB |
| Hosted Ubuntu 24.04, 4 cores, Intel Xeon Platinum 8573C | 1 room, 16 talking | 49,600 | 0.01% | 36% | 40 MB |
| | 3 rooms, 16 talking in each | 140,000 | 4% | 100% | 95 MB |
| Hosted Ubuntu 24.04, 4 cores, AMD EPYC 7763 | 1 room, 16 talking | 49,500 | none | 50% | 39 MB |
| | 2 rooms, 16 talking in each | 96,200 to 97,900 | up to 1.7% | 100% | 70 MB |
| Debian 13 virtual machine, 3 cores, other work running | 1 room, 16 talking | 48,500 | none | 56% | 37 MB |

The SFU uses one thread for all rooms, so one core is the end, and beyond it every call loses audio. So the default is 64 seats, one full room, which took between 24% and 56% of a core on these machines.

The table assumes the 50 packets a second that Opus normally sends. The SFU lets each speaker send 100. A full room of 16 modified clients at that limit makes as many packets as two full rooms in the table, about 100,000 a second. On the slowest machine that is a whole core, and every call on the host then loses a little audio.

A shorter abuse concerns the TURN server. A speaker may send half a second of audio at once. If about 12 or more people in one room do that in the same second while the others talk at the best quality, a listener's share goes over `max-bps` for a moment, and the TURN server drops some audio for that listener. The limits hold again right after.

Normal use is far from both. Most people in a call are silent and then send almost nothing, and small rooms cost far less, because the work grows with speakers times listeners. Sixteen rooms of 8 people need fewer packets than one full room even if all of them talk. If your rooms look like that, raise `seats` and watch the CPU time.

### Cameras and screens

`load` also takes how many people in each room watch a screen and a camera. These are its results from 2027-01-02, with 16 people talking, for 10 seconds each. The screen sent 150 packets of 950 bytes a second, which is almost its limit, and the camera 100 packets of 550 bytes.

| Machine | People, viewers of the screen and of the camera | Voice lost | Pictures lost | SFU, of one core | Memory |
| --- | --- | --- | --- | --- | --- |
| Hosted Ubuntu 24.04, 4 cores, Intel Xeon 6975P-C | 26, no picture | none | | 10% | 21 MB |
| | 26, 25 and 0 | none | none | 12% | 29 MB |
| | 26, 25 and 25 | none | none | 13% | 36 MB |
| | 64, no picture | 0.01% | | 24% | 40 MB |
| | 64, 25 and 25 | 0.02% | none | 27% | 54 MB |
| | 64, 50 and 50 | 0.01% | none | 35% | 69 MB |
| Debian 13 virtual machine, 3 cores, other work running | 26, no picture | none | | 28% | 20 MB |
| | 26, 25 and 0 | none | none | 34% | 28 MB |
| | 26, 25 and 25 | none | 0.2% | 35% | 36 MB |
| | 64, 50 and 50 | 7.6% | 2.3% | 59% | 66 MB |

In the last row the clients on the same machine needed more than it had. A picture with 25 viewers costs far less than the voices. What it needs is upload: 25 viewers of a screen at 1 Mbit/s are 25 Mbit/s. That is the reason for the default of 25, and not the processor.

## Where things are

| File | Work |
| --- | --- |
| `contract.rs` | The numbers shared with the client signaling format |
| `grant.rs`, `config.rs`, `wire.rs`, `offer.rs` | Strict decoding of everything that comes in |
| `engine.rs` | Seats, rooms, expiry and forwarding |
| `video.rs` | Cameras and screens: where each viewer is in the stream, and key frames |
| `slots.rs`, `meter.rs`, `ended.rs` | Receive slots, rate limits and speaking, ended seats |
| `peer.rs`, `dtls.rs` | The only code that calls str0m, with its memory caps and panic guard, and the shared certificate |
| `server.rs`, `control.rs` | The event loop and the gateway connection |
