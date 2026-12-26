# Two-network voice harness

This is the media harness for milestone 15. Two real Chromium browsers sit in separate networks and can only meet through a real coturn and an SFU that no client can reach. Tones are measured where they are heard, so packet counters alone never pass a check.

```
 [client a] 10.77.1.0/24 --\                     /-- 10.77.3.0/24 [SFU]
   Chromium, 440 Hz         >-- [TURN host] ----
 [client b] 10.77.2.0/24 --/     coturn, no forwarding
   Chromium, 880 Hz
```

Client a uses TURN over UDP and client b TURN over TCP. The browsers are driven through pipes, so no control traffic crosses the networks.

**Milestone 15 is not accepted by a green run today.** The SFU, the signaling and the page code are test-only stubs. Nine checks need the gateway, signed grants and MongoDB, and are reported as `not implemented`.

## Run it

You need Linux on x86_64, Node 24, Rust, a C compiler, `make`, `curl`, `unzip`, iproute2, util-linux and unprivileged user namespaces. Root is not needed and nothing is installed. Ubuntu 24.04 also needs `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. Do that only on a machine you will throw away.

| Command | What it does |
| --- | --- |
| `bash run.sh` | Runs every check. Exits with 3 while a check is not implemented or a part is a stub, and with 1 if a check fails |
| `bash run.sh --allow-not-implemented` | The same, but accepts the unfinished checks. CI uses this until the second half of 15G |
| `bash run.sh --prove` | Breaks one thing per check and requires that check to fail for that reason |
| `bash cleanup-test.sh` | Kills a running harness with SIGKILL, SIGTERM and SIGINT and requires that nothing is left |
| `npm test` | Tests the verdict. Works on any system |

The first run downloads Chrome for Testing 152 (the Chromium major in Discord desktop 1.0.9275) and builds coturn 4.19.2 and libevent 2.1.13 from source. [pins.txt](pins.txt) and [debian13-libs.txt](debian13-libs.txt) hold the URL and SHA-256 of every download. They are kept in `~/.cache/intercord-voice-it`, or in `VOICE_IT_CACHE`.

## How a run is judged

[lib/checks.mjs](lib/checks.mjs) lists the exact names. [lib/verdict.mjs](lib/verdict.mjs) runs outside the sandbox and reads only the result lines. A name that is missing, repeated, skipped or unknown fails the run. So does a run that stops early, and an unfinished check that claims a pass.

To implement an unfinished check, move its name to `IMPLEMENTED`, add its function to `checks` in [lib/run.mjs](lib/run.mjs) and add at least one entry to `proofs`. `--prove` fails if an implemented check has no proof.

## Replaceable parts

Set a variable to the path of a module to replace a stub. Each module exports a default function and `stub = false`. Leave that out and the part counts as a stub.

| Variable | Default export | Must return |
| --- | --- | --- |
| `VOICE_IT_SFU` (15C) | `createSfu(env)` | `start()`, `kill()`, `pid`, and `control` for the signaling part |
| `VOICE_IT_SIGNALING` (15E) | `createSignaling(env, sfu)` | `start()`, `stop()`, `connect({ user, turnUrl, send })`, `remove(user)` |
| `VOICE_IT_PAGE` (15F) | `createPage(env)` | JavaScript source that defines `window.voiceClient` |

`env` holds `spawnIn(network, command, args, options)`, `kill(child)`, `log(name)` (a file descriptor), `work` (a directory in memory), `address` (where the SFU listens), `turnSecret` and `turnRelayAddress`.

**SFU.** `start()` resolves when the SFU accepts seats, and works again after `kill()`. `kill()` sends SIGKILL and resolves when the process is gone. The process must run in the `sfu` network through `spawnIn`. `control` is private to the SFU and signaling parts.

**Signaling.** `connect` opens one client connection and returns `receive(text)` and `close()`. `user` is `a` or `b`. `turnUrl` is the only TURN address that client can reach. `send(text)` delivers a frame to the page. The harness never interprets frames; it only looks for ICE candidates in what the page sends. `remove(user)` ends the seat and resolves on the acknowledgement that the check is timed from.

**Page.** The code talks through `window.voiceWire`: call `send(text)` and set `onmessage`. It defines `window.voiceClient` with three async functions:
- `join(channel)` drops any earlier seat, joins, and resolves once media is connected. It rejects if that fails. The harness opens a new signaling connection before each call.
- `setMuted(muted)` resolves when the control has been applied.
- `leave()` ends the call.

The harness wraps `RTCPeerConnection` and `getUserMedia` before the page code loads. Readings and faults therefore stay outside the parts, and the same proofs apply to the real ones.

## What it does not show

- Levels are read from the received track, before the page's own playback. Deafen, push-to-talk and speaking indicators need more checks once 15F exists.
- After a restart the harness calls `join` again. It does not show that a client notices by itself.
- The stub SFU admits every offer. Nothing here tests grants, seats, expiry or limits.
- coturn's peer rule covers an address, not a port. A client with a TURN password can reach any port of the SFU address, so the SFU must expose nothing else there.
- There is no IPv6, no TURN over TLS, no packet loss, no public network and no real microphone.
