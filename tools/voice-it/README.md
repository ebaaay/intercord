# Two-network voice harness

This is the media harness for milestone 15. Two real Chromium browsers sit in separate networks and can only meet through a real coturn and an SFU that no client can reach. Tones are measured where they are heard, so packet counters alone never pass a check. A tone counts only if it plays for a second without a gap, with no other track audible and any other sound at least 20 dB weaker.

```
 [client a] 10.77.1.0/24 --\                              /-- [SFU]
   Chromium, 440 Hz         >-- [TURN host, 10.77.0.1] ---
 [client b] 10.77.2.0/24 --/     coturn, no forwarding
   Chromium, 880 Hz
```

Both clients get the same TURN addresses, UDP first. The network of client b drops UDP, so b has to fall back to TCP. The browsers are driven through pipes, so no control traffic crosses the networks.

There are two kinds of run:

- **`run.sh`** checks the call engine with test-only stubs for the SFU, the signaling and the TURN configuration. It is quick, and it never accepts milestone 15.
- **`real-client.sh`** makes calls with every part real. Its [seven groups](#runs-with-real-parts) together are the acceptance check of milestone 15. `NOT_IMPLEMENTED` in [lib/checks.mjs](lib/checks.mjs) names what is still missing. It is empty.

## Run it

You need Linux on x86_64, Node 24, Rust, a C compiler, `make`, `curl`, `unzip`, iproute2, util-linux and unprivileged user namespaces. Root is not needed and nothing is installed. The kernel module `sch_netem` must be loaded for the packet loss check, for example with `sudo modprobe sch_netem`. Ubuntu 24.04 also needs `sudo sysctl -w kernel.apparmor_restrict_unprivileged_userns=0`. Do that only on a machine you will throw away.

| Command | What it does |
| --- | --- |
| `bash run.sh` | Runs every check. Exits with 3 while a check is not implemented or a part is a stub, and with 1 if a check fails |
| `bash run.sh --allow-not-implemented` | The same, but accepts the unfinished checks. CI uses this, because three parts stay stubs here |
| `bash run.sh --prove` | Breaks one thing per check and requires that check to fail for that reason |
| `bash cleanup-test.sh` | Kills a running harness with SIGKILL, SIGTERM and SIGINT, then twice during its downloads. No process, namespace or file may be left, except an unfinished download that the next setup clears |
| `npm test` | Tests the verdict. Works on any system |

The first run downloads Chrome for Testing 152 (the Chromium major in Discord desktop 1.0.9275) and builds coturn 4.19.2 and libevent 2.1.13 from source. [pins.txt](pins.txt) and [debian13-libs.txt](debian13-libs.txt) hold the URL and SHA-256 of every download. They are kept in `~/.cache/intercord-voice-it`, or in `VOICE_IT_CACHE`.

## Production SFU component run

On a disposable hosted Linux runner, `bash real-sfu.sh` runs the production Rust SFU as a non-root user in the same isolated networks. The test signaling part signs synthetic grants and sends control messages over a Unix socket. The run checks relay selection, bidirectional tones, mute, signaling resume, acknowledged removal and capture cleanup. It still uses synthetic signaling and a test TURN configuration.

## Runs with real parts

On a disposable hosted Linux runner, after `npm ci` in the repository, `bash real-client.sh GROUP` runs the plugin's own client code against the real gateway, storage worker, MongoDB, SFU and relay. It needs `sudo` for the networks, and `nft`, `nginx`, `openssl` and `jq`. Everything happens in namespaces that disappear afterwards. The gateway, the worker, MongoDB and nginx run as the calling user, and the SFU and coturn as others.

| Group | What it checks |
| --- | --- |
| `calls` | Hearing each other through the relay, over UDP and TCP, mute, deafen, a lost signaling line, kicks, the plugin's own buttons, and every way out of a call |
| `access` | Who may join, and every way to lose the right: kick, ban, timeout, role, channel, leaving, signing out. For the first change of each check while the client asks for a seat, while it talks, while the gateway holds its seat, and while it asks for the held seat again. The others go on hearing each other |
| `room` | The 17th speaker and the 65th person, slots and names, who speaks, and two devices of one member |
| `lease` | Old and foreign grants, renewals, wrong clocks, and a gateway that stands still |
| `restarts` | The gateway and its worker ending, and who comes back |
| `network` | A changed client, TLS to the relay and to the host, a change of network, packet loss, and the SFU and coturn ending |
| `long` | One call until 16 minutes after the sign-in. By then a lease (1 minute), a permission at the relay (5), a relay and its channel (10) and a sign-in (15) would all be over without a renewal |

A third client, c, stays in the calls of `access` and is the crowd of a full room. `real-client.sh --prove GROUP` breaks one thing for each check and requires it to fail for that reason. `VOICE_IT_CLIENT_CHECKS` names the checks to run, separated by commas. The gateway takes no voice decision in its first 95 seconds, so each run begins with that wait.

| Part | What is real |
| --- | --- |
| Page | `voiceCall.ts`, the engine, the decoder, the microphone and playback code, in Chromium |
| Screens | The panel, the channel's view and the list of people. [parts/screens.mjs](parts/screens.mjs) draws them with plain elements in place of Discord's components and a few lines in place of React, and presses their buttons |
| Main process | `desktopMembership.ts`, `voiceBridge.ts` and `voiceTransport.ts`, in Node. The harness carries the calls that Electron's IPC carries in Discord |
| Host | Sign-in with proofs of a test key, the roles, the voice channel, the moderation, the socket, the grants and the media |
| Relay | The script, configuration, user, private link, routes and firewall table of `deploy/coturn`, with a certificate. Only systemd is missing, which `deploy/coturn/test/units.sh` has |
| Web server | One check only: the nginx configuration of `deploy/web` with a certificate, reached by the plugin's own route on port 443 |

These things differ from a real host: the harness says that the host offers voice, because no host does yet. Outside of the check for HTTPS the main process reaches the gateway directly over loopback and without TLS. The browsers and the main process trust an authority made for the run, and find the host in a hosts file. The relay has an address that counts as public, and nothing leaves the sandbox.

**After a restart of the gateway, its worker or both, the calls come back alone.** `restarts` kills them with SIGKILL and presses nothing afterwards. It requires a closed microphone and the same words in the panel for as long as the host gives no seat, then both tones, each with a new seat. Somebody who was kicked or got a timeout meanwhile has to stay out.

## How a run is judged

[lib/checks.mjs](lib/checks.mjs) lists the exact names. [lib/verdict.mjs](lib/verdict.mjs) runs outside the sandbox and reads only the result lines. A name that is missing, repeated, skipped or unknown fails the run. So does a run that stops early, an unfinished check that claims a pass, a run that does not name its four parts exactly once, and an implemented check without an entry in `proofs`. The verdict prints the file of each part.

With `VOICE_IT_RESULTS=FOLDER`, `real-client.sh` leaves the result lines of its group there. `node lib/verdict.mjs --acceptance FOLDER/*.jsonl` judges all groups together: each group exactly once, each of its checks passed once, each with an entry in the list of faults, and every part the reviewed file of this repository. It exits with 0 only if nothing is left in `NOT_IMPLEMENTED` either, and with 3 if only that is missing. `real-client.sh` judges its own group the same way at its end.

CI runs the groups side by side on separate machines. All seven run once a day, by hand, and for a pull request that changes voice, and are then judged together. A pull request that changes only the sign-in code or the web server files that voice shares with everything else runs six of them, without `long`, and accepts nothing. [needs-long.sh](needs-long.sh) decides that.

To implement an unfinished check, move its name to a group of `ACCEPTANCE`, add its function to the file of the group and add a fault that it catches. A run already fails if there is none, and `--prove` runs them. `LATER` names what is wanted but not part of the milestone.

## Replaceable parts

`parts/page.mjs`, the engine alone, is the default page. Set a variable to the path of a module to replace a stub. Each module exports a default function. It counts as a stub unless it exports `stub = false` and is the reviewed file for its kind in this repository: `parts/sfu.mjs`, `parts/signaling.mjs`, `parts/client-page.mjs` or `parts/turn.mjs`. `real-client.sh` uses all four.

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
- The stubs speak the real signaling format through its decoder, but admit every member and offer. Rate limits and message sizes belong to the tests of the gateway and the SFU.
- The clocks of the pages were a day wrong. The gateway and the SFU share one clock, and nobody has moved it during a call.
- The people of a full room: 16 speakers in real calls, a few of them speaking at a time, and 48 listeners with a seat but without audio.
- coturn's peer rule covers an address, not a port. A client with a TURN password can reach any port of the SFU address, so the SFU must expose nothing else there. The relay check reads the settings of the running coturn, which must deny every address and allow only the SFU's. It also asks for a relay to fixed addresses and to new random ones from the private, loopback, link-local, metadata and CGNAT ranges, and prints them. coturn 4.19.2 always refuses 169.254.0.0/16, so no fault shows that this part of the check can fail.
- There is no IPv6, no public network, no real microphone, no Discord and no Electron. Nothing ran longer than the long call above.
