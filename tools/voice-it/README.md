# Two-network voice harness

This is the media harness for milestone 15. Two real Chromium browsers sit in separate networks and can only meet through a real coturn and an SFU that no client can reach. Tones are measured where they are heard, so packet counters alone never pass a check. A tone counts only if it plays for a second without a gap, with no other track audible and any other sound at least 20 dB weaker.

```
 [client a] 10.77.1.0/24 --\                              /-- [SFU]
   Chromium, 440 Hz         >-- [TURN host, 10.77.0.1] ---
 [client b] 10.77.2.0/24 --/     coturn, no forwarding
   Chromium, 880 Hz
```

Both clients get the same TURN addresses, UDP first. The network of client b drops UDP, so b has to fall back to TCP. The browsers are driven through pipes, so no control traffic crosses the networks.

**A green run does not accept milestone 15 today.** The page runs the plugin's own call engine. The SFU, the signaling and the TURN configuration are test-only stubs. Everything the [voice contract](../../docs/voice-chat.md) also requires of a real call is reported as `not implemented`.

## Run it

You need Linux on x86_64, Node 24, Rust, a C compiler, `make`, `curl`, `unzip`, iproute2, util-linux and unprivileged user namespaces. Root is not needed and nothing is installed. The kernel module `sch_netem` must be loaded for the packet loss check, for example with `sudo modprobe sch_netem`. Ubuntu 24.04 also needs `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. Do that only on a machine you will throw away.

| Command | What it does |
| --- | --- |
| `bash run.sh` | Runs every check. Exits with 3 while a check is not implemented or a part is a stub, and with 1 if a check fails |
| `bash run.sh --allow-not-implemented` | The same, but accepts the unfinished checks. CI uses this until the second half of 15G |
| `bash run.sh --prove` | Breaks one thing per check and requires that check to fail for that reason |
| `bash cleanup-test.sh` | Kills a running harness with SIGKILL, SIGTERM and SIGINT, then twice during its downloads. No process, namespace or file may be left, except an unfinished download that the next setup clears |
| `npm test` | Tests the verdict. Works on any system |

The first run downloads Chrome for Testing 152 (the Chromium major in Discord desktop 1.0.9275) and builds coturn 4.19.2 and libevent 2.1.13 from source. [pins.txt](pins.txt) and [debian13-libs.txt](debian13-libs.txt) hold the URL and SHA-256 of every download. They are kept in `~/.cache/intercord-voice-it`, or in `VOICE_IT_CACHE`.

## Production SFU component run

On a disposable hosted Linux runner, `bash real-sfu.sh` runs the production Rust SFU as a non-root user in the same isolated networks. The test signaling part signs synthetic grants and sends control messages over a Unix socket. The run checks relay selection, bidirectional tones, mute, signaling resume, acknowledged removal and capture cleanup. It still uses synthetic signaling and a test TURN configuration.

## Real client run

On a disposable hosted Linux runner, after `npm ci` in the repository, `bash real-client.sh` runs the plugin's own client code against the real gateway, storage worker, MongoDB and SFU. It needs `sudo` for the networks. The gateway, the worker and MongoDB run as the calling user, and the SFU as another one.

| Part | What is real |
| --- | --- |
| Page | `voiceCall.ts`, the engine, the decoder, the microphone and playback code, in Chromium |
| Screens | The panel, the channel's view and the list of people. [parts/screens.mjs](parts/screens.mjs) draws them with plain elements in place of Discord's components and a few lines in place of React, and presses their buttons |
| Main process | `desktopMembership.ts`, `voiceBridge.ts` and `voiceTransport.ts`, in Node. The harness carries the calls that Electron's IPC carries in Discord |
| Host | Sign-in with proofs of a test key, the roles, the voice channel, the kick, the socket, the grants and the media |

The clients run in two networks, with relay over UDP for a and TCP for b. The run also cuts the signaling line of one client, kicks it, also while the SFU is stopped, closes its view while the call goes on, starts a call in a stand-in for Discord, and ends its call in every other way. The gateway takes no voice decision in its first 95 seconds, so the run takes about three minutes after the build. `VOICE_IT_CLIENT_CHECKS` names the checks to run, separated by commas.

Four things differ from a real host: the harness says that the host offers voice, because no host does yet, the main process reaches the gateway directly over loopback and without TLS, coturn has test settings, and the harness accepts the private address of its own relay, which the plugin refuses. This run does not accept milestone 15 either.

## How a run is judged

[lib/checks.mjs](lib/checks.mjs) lists the exact names. [lib/verdict.mjs](lib/verdict.mjs) runs outside the sandbox and reads only the result lines. A name that is missing, repeated, skipped or unknown fails the run. So does a run that stops early, an unfinished check that claims a pass, a run that does not name its four parts exactly once, and an implemented check without an entry in `proofs`. Milestone 15 counts as accepted only when no name is left in `NOT_IMPLEMENTED` and no part is a stub. The verdict prints the file of each part.

To implement an unfinished check, move its name to `IMPLEMENTED`, add its function to `checks` in [lib/run.mjs](lib/run.mjs) and add at least one entry to `proofs`. A normal run already fails if there is none, and `--prove` runs them.

## Replaceable parts

`parts/page.mjs` is the real page part and the default. Set a variable to the path of a module to replace a stub. Each module exports a default function. It counts as a stub unless it exports `stub = false` and is the reviewed file for its kind in this repository: `parts/sfu.mjs`, `parts/signaling.mjs`, `parts/page.mjs` or `parts/turn.mjs`. Only the page exists so far.

| Variable | Default export | Must return |
| --- | --- | --- |
| `VOICE_IT_TURN` (15D) | `createTurn(env)` | `sfu`, `ports`, `urls`, `createSfuNetwork()`, `start()`, `kill()`, `pid` |
| `VOICE_IT_SFU` (15C) | `createSfu(env)` | `start()`, `kill()`, `pid`, and `control` for the signaling part |
| `VOICE_IT_SIGNALING` (15E) | `createSignaling(env, sfu)` | `start()`, `kill()`, `pid`, `connect({ user, send, closed })`, `remove(user)` |
| `VOICE_IT_PAGE` (15F) | `createPage(env)` | JavaScript that defines `window.voiceClient`. It runs in an async function |

For all of them, `start()` resolves when the part is ready and works again after `kill()`. `kill()` acts like SIGKILL and resolves when the process is gone. `pid` changes with every start.

Every `env` has `spawnIn(network, command, args, options)`, `kill(child)`, `log(name)` (a file descriptor) and `work` (a directory in memory).

**TURN.** `env` also has `program` (coturn), `listen` (the address clients use) and `secret` (64 hex digits). The part creates the network of the SFU itself, because the deployed relay sets up its own link. `sfu` names it: `network`, `host` (the relay's address on that link) and `address` (the SFU's). `ports` are the first and last port of its relays, which the faults reuse. `urls` are the one to four addresses that the gateway gives to every client. **A part is real only if it runs the deployed configuration**, not settings of its own.

**SFU.** `env` also has `sfu` from the TURN part. The process must run in `sfu.network` through `spawnIn` and listen on `sfu.address`. `control` is private to the SFU and signaling parts.

**Signaling.** This is the gateway. `env` also has `sfu`, `turnSecret` and `turnUrls`. `connect` opens one client connection for `a` or `b` and returns `receive(text)` and `close()`. The part calls `send(text)` for each frame and `closed()` when the connection ends on its side, also when the gateway dies. `close()` means that the connection dropped, so the part must hold the seat as the contract says and let a `join` with `resume` continue it. The harness never interprets frames. It only looks for ICE candidates in what the page sends. `remove(user)` ends the seat and resolves on the acknowledgement that the check is timed from.

**Page.** `window.voiceWire.open()` opens a signaling connection and returns an object with `send(text)`, `close()`, `onmessage` and `onclose`, like a small WebSocket. The page may open a new one at any time, for example when `onclose` tells it that the last one ended. It defines `window.voiceClient` with these functions, all async except `state()`:
- `join(channel)` drops any earlier seat, joins, and resolves once media is connected. It rejects if that fails.
- `setMuted(muted)` and `setDeafened(deafened)` resolve when the control has been applied. The next call keeps both.
- `leave()` ends the call.
- `state()` returns `phase`, `ended`, `muted`, `deafened`, `microphone`, `participants` and `speaking`.

The harness wraps `RTCPeerConnection` and `getUserMedia` before the page code loads. Readings and faults therefore stay outside the parts, and the same proofs apply to the real ones. The component run also verifies this interface with the production SFU.

## What it does not show

- Levels are read from the received track, before the page's own playback. The deafen check also counts the audio elements that are playing and not muted, but nothing listens to a real speaker.
- The packet loss check uses a steady tone, which Chromium can repair well. It does not show how speech sounds.
- The stubs speak the real signaling format through its decoder, but admit every member and offer. The production SFU component run uses synthetic grants and tests seat removal. Membership authorization, expiry and limits still need an end-to-end run. Room size, rate limits and message sizes belong to the tests of the gateway and the SFU.
- coturn's peer rule covers an address, not a port. A client with a TURN password can reach any port of the SFU address, so the SFU must expose nothing else there. The relay check reads the settings of the running coturn, which must deny every address and allow only the SFU's. It also asks for a relay to fixed addresses and to new random ones from the private, loopback, link-local, metadata and CGNAT ranges, and prints them. coturn 4.19.2 always refuses 169.254.0.0/16, so no fault shows that this part of the check can fail.
- There is no IPv6, no public network and no real microphone. Long calls, a full room, TURN over TLS and clock skew are still open.
