# Gateway to SFU protocol, version 1

`services/sfu` forwards voice, cameras and screens between the members of a room. The private gateway tells it which seats exist. This document defines that connection and what the SFU guarantees. [Voice chat](voice-chat.md) defines the rest: admission, leases, the grant format and the signaling with clients. Slots, room sizes and the SDP limit come from that signaling. The SFU keeps its copy of those numbers in `services/sfu/src/contract.rs`.

`Intercord.Gateway.VoiceSfu` is the gateway's side. It runs only if the operator sets `INTERCORD_SFU_SOCKET` to the path of the socket. It keeps the connection, confirms the valid seats after each connect and closes a seat when its lease ends. Members reach it only through the [voice socket](voice-chat.md#signaling), which also needs the [TURN settings](voice-turn.md#gateway-settings). `services/sfu/tests/fixtures/gateway_messages.json` holds one message of each type, and the tests of both sides run it.

## Trust

- The SFU holds one Ed25519 **public** key for each community it serves. It has no signing key, member bearer, admission key or database access.
- It verifies every grant itself, even though the gateway forwards it. A gateway bug cannot open a seat without a signed grant.
- It accepts commands from one place, a Unix socket, and only from the gateway's user.
- **It must run as its own user**, and it refuses to start as the gateway's or as root. It reads packets from strangers. If it were taken over while it ran as the gateway's user, it could read the admission key and every other secret of the gateway.
- **The gateway and the SFU must run on the same host.** Grant times are compared with the system clock exactly, without any tolerance. On two hosts with different clocks, valid grants would be refused or live too long.
- It handles decrypted audio and pictures. This is transport encryption, not end-to-end encryption.

## Connection

The SFU listens on the configured path. The two users meet in a group that exists only for this socket:

- The SFU runs as its own user with this group as its main group. The gateway's user is a member of it.
- The directory belongs to that user and group and has mode `0750`. The SFU refuses to start if others can enter it or the group can change it.
- The SFU gives the socket mode `0660`.
- The SFU asks the kernel for the user at the other end and closes the connection unless it is the configured `gateway_uid`.

No other file should belong to this group, because the SFU could read it.

The SFU serves one connection at a time. Another one waits until the first closes.

Every message is one JSON object in UTF-8 behind a 4-byte big-endian length. The body starts with `{`. In Erlang this is `packet: 4` on a `:local` socket. A body from the gateway has 1 to 76,800 bytes, twice the SDP limit and 16 KiB for the rest.

Every object has `"version": 1` and a `type`. A request also has an `id`, an integer from 0 to 2^53 - 1. Exactly one reply carries the same `id`, and replies keep the order of the requests. Messages without an `id` are events.

The SFU closes the connection on a wrong length, an unknown type or version, or a missing, unknown or duplicate field. It does the same when more than 1 MiB of output is waiting to be read, so no reply or event is ever dropped on a connection that stays open. The gateway must check client text against the limits below before it forwards it, so that a client cannot cause this. An offer that it does not forward counts like the refusal `offer`, because it is the client's fault.

## Requests

| `type` | Other fields | Reply |
| --- | --- | --- |
| `open` | `origin`, `community`, `channel_id`, `grant`, `muted`, `deafened`, `sdp` | `answer` with `seat_id`, `expires_at`, `sdp`, `hears` and `heard_by` |
| `restart` | `seat_id`, `sdp` | `restarted` with `sdp` |
| `renew` | `seat_id`, `grant` | `renewed` with `expires_at` |
| `set` | `seat_id`, `muted`, `deafened` | `done` |
| `close` | `seat_id` | `done` |
| `close_community` | `origin`, `community`, `before`, `keep` | `done` |
| `health` | | `health` with `seats`, `connected`, `rooms` and `max_seats` |

The reply can also be `refused` with a `code`, except for `close` and `health`, which always succeed.

| `code` | Meaning |
| --- | --- |
| `grant` | The grant does not verify for this community, room or seat now |
| `ended` | The grant is genuine, but its seat was already opened or has ended. The client needs a fresh admission |
| `offer` | The SDP offer breaks the rules below |
| `limit` | The SFU, room or member has no free place |
| `unsynced` | This connection has not sent `close_community` for the community yet |
| `unknown` | The SFU does not have this seat or does not serve this community. For a camera or screen also: the seat it depends on is missing |

For example:

```json
{"version":1,"id":7,"type":"set","seat_id":"CQkJCQkJCQkJCQkJCQkJCQ","muted":true,"deafened":false}
{"version":1,"id":7,"type":"done"}
```

### Opening

`origin`, `community` and `channel_id` say which room the gateway wants. The SFU picks the public key for that community, checks the signature over the exact encoded bytes, and only then decodes the claims. All of these must hold:

- The prefix is `icvg2.` for voice, and [`icvg3.`](#cameras-and-screens) for a camera or screen. The signature covers it and the encoded payload. Payload and signature are unpadded base64url in their only valid spelling.
- The payload is canonical JSON: the twelve claims of the [grant format](voice-chat.md#room-grant) in sorted key order, without whitespace or needless escapes. A payload that does not encode to the same bytes again is refused, even if it is signed. That covers duplicate keys, spaces, escaped names and another key order.
- `version` is 2, `audience` is `intercord-sfu`, and `origin`, `community` and `channel_id` equal the request.
- `issued_at <= now < expires_at`, at most one minute apart.

The answer also says who is heard where. Both lists hold `{"seat_id", "slot"}` objects:

- `hears`: every publisher in the room, with the slot that carries them at the new seat.
- `heard_by`: every other seat in the room, with the slot that carries the new seat there. Empty for a listen seat. `slot` is `null` if that listener's free slots were all in use less than two seconds ago. A `slot` event follows, and until then the gateway leaves the new publisher out of that listener's `participants`.

A slot is final until one of the two seats ends. The gateway can fill in `participants` messages from them without reading any SDP.

**A `seat_id` opens once.** The SFU remembers it for 15 minutes after the seat has ended, so neither the same grant nor a later one for that seat opens a second transport. A lost reply therefore needs a fresh admission.

### Renewing

A renewal carries a new grant for the same seat. Member, generation, session, seat kind and room must be the same as when the seat was opened, and neither time may be earlier than in the grant it replaces. Repeating the same grant is harmless. A listen seat cannot become a publish seat.

Without a renewal, the SFU closes the seat when its grant expires.

### Restarting ICE

`restart` answers a new offer for a live seat, for example after the client has changed networks. The offer must have the same sections. The seat, its grant, its slots and its flags stay as they are. New ICE credentials in the offer restart ICE, and the client then has 20 seconds to connect again. With the same credentials nothing is restarted and the connection goes on. The offer must reach the SFU before the old connection has been silent for 15 seconds, because the seat ends then.

`offer` as the refusal means that the SFU did not accept the offer. If str0m had already applied a part of it, `seat_closed` follows.

### Muting

`set` replaces both flags, which are kept apart. The gateway sends the current value of both each time.

- While a seat is `muted` or `deafened`, the SFU drops everything it sends. Undeafening a muted seat leaves it muted.
- While it is `deafened`, the SFU also sends it no audio.

Both apply to every packet that arrives after the reply. `open` sets them from the start, so a client can join muted.

### Closing

**`done` means that media has stopped in both directions.** Before it answers, the SFU has forgotten the transport. Nothing the client sends is forwarded and nothing is sent to it, not even a connectivity check. The last thing sent is a DTLS close and an RTCP BYE. Browsers may not react to either, so the gateway must tell the client itself. The gateway waits up to two seconds for this reply before it answers a kick, ban or timeout. After that it must not say that the audio has ended, as the [voice contract](voice-chat.md#cancellation) describes.

- `close` ends one seat. It succeeds for an unknown `seat_id` too and then blocks it, so a close that overtakes its grant still wins.
- `close_community` ends every seat in the community that is not listed in `keep` and refuses every grant issued at or before `before`, in Unix milliseconds. `keep` is a list of seat IDs and is empty when an authority change ends all of them. Unknown IDs in it are ignored. Use the time at which the leases were revoked, or any later one. A time in the future counts as now.

These match the events of `Intercord.Gateway.VoiceLeases`: `:seats` needs a `close` for each seat, and `:community` needs one `close_community` with an empty `keep`.

If the connection breaks before the reply, the outcome is unknown. Before it treats the seat as ended, the gateway must reconnect and close again, or stay disconnected for more than 10 seconds.

The second is no proof if the SFU process itself hung. Its 10 seconds start when it notices the lost connection, so a seat can still be open there until the next connect closes it or its grant expires.

`Intercord.Gateway.VoiceSfu.settled/1` waits for one of the two. The routes for a kick, ban or timeout call it.

### Cameras and screens

No host offers these yet: no gateway opens such a seat. They use the same requests and events, and the grant alone says what the seat is. An SFU from before them refuses their grants as `grant` and keeps the connection, so a newer gateway can find out without harm.

A picture has one sender and any number of viewers, each with a seat and a connection of their own:

- **The grant** starts with `icvg3.` and has thirteen claims: `source` is `camera` or `screen`, and `seat` is `send` or `watch`. Its `version` is 3. `open` needs `muted` and `deafened` to be false, because closing the seat is how a picture stops, and `set` with either one is refused as `unknown`. `hears` and `heard_by` are empty.
- **It depends on other seats.** The same member must have a voice seat in the room, with the same generation and session. A viewer also needs somebody who sends that source. Otherwise the answer is `unknown`.
- **It ends with them.** When a voice seat ends, for whatever reason, the SFU ends the pictures of that member, and when a picture ends, its viewers. This happens before the reply to a `close`, so a kick needs one `close` and nothing is shown afterwards. Each of these seats has a `seat_closed` with the reason `media`. The gateway should close them itself as well.
- **One camera and one screen in a room.** Another one is refused as `limit`, as is the second seat of a member for the same source and direction.
- **A viewer gets its picture from a key frame on,** with packet numbers that start at 1. The SFU asks the sender for one as soon as the viewer is connected, and again every second while a viewer has none. It merges all requests: a sender gets at most one in a second, however many viewers ask.
- **Lost packets** are sent again to the viewer who asks, if they are among the last 256. What is sent again is at most 15% of the whole. The SFU does not adapt the picture to a slow viewer, who then loses parts of it.

## Events

| `type` | Fields | Meaning |
| --- | --- | --- |
| `hello` | `seats` | Always the first message. The seat IDs that are live now |
| `connected` | `seat_id` | The client's transport is up. Sent before any `speaking`, and again when a seat is kept |
| `speaking` | `seat_id`, `speaking` | The seat started or stopped speaking. Sent again when a seat is kept |
| `slot` | `seat_id`, `speaker_id`, `slot` | The listener `seat_id` now hears `speaker_id` in this slot. Sent only after an `open` that answered `null` for that listener |
| `seat_closed` | `seat_id`, `reason` | The SFU ended the seat itself. `expired`: its grant ran out. `media`: it did not connect within 20 seconds, failed, or went silent for about 15 seconds, or it was a camera or screen and a seat that it depends on ended. `unconfirmed`: a new connection did not confirm it in time, as described below. Its slots are free |

A seat that the gateway closes has no `seat_closed` event, because the reply already says so.

`speaking` follows the audio level that the client's packets carry, so a modified client can hide its own indicator. A muted or deafened seat is never speaking.

Events that were not delivered are lost with the connection. What a gateway needs from them comes again when it keeps a seat, as described next.

### Starting a connection

After `hello`, the gateway must send `close_community` for each of its communities with the current time as `before` and the seats it still wants in `keep`. It may keep a seat only if `hello` listed it, its lease is live and the gateway knows its slots. The gateway must already receive lease cancellations when it reads those leases. Until then the SFU refuses every `open` for that community as `unsynced`.

What happens to the seats from the earlier connection:

| The gateway | The seat |
| --- | --- |
| names it in `keep` | Goes on without a break. If it is connected, `connected` and `speaking` with its current state follow the reply |
| sends `close_community` for its community without naming it | Ends before the reply |
| sends nothing about its community | Ends 10 seconds after the earlier connection was lost, with `seat_closed` and `unconfirmed` |

The gateway must then send `set` for every kept seat with the member's current flags, because an earlier `set` may have been lost with the connection.

Only `keep` confirms a seat. Renewing it or changing its flags does not. A grant from before the connection opens nothing, so a client whose `open` was cut off needs a fresh admission.

## When the connection is lost

No seat opens without it. Live seats keep their audio for up to 10 seconds, so a short interruption drops nobody. Then the SFU closes every seat that a new connection has not confirmed. The gateway tries again after 0.25 seconds and doubles the wait up to 5 seconds. A seat whose grant expires earlier ends at that time. Losing the connection again does not extend the 10 seconds of a seat that is still unconfirmed.

The SFU notices when the connection closes, not when the gateway hangs with the connection open. In that case the seats end when their grants expire, within a minute. The gateway closes the connection when the SFU has not answered a request within 5 seconds.

If the SFU stops, all seats have ended. It keeps nothing on disk and does not remember ended seats.

## Offers

Every offer has the same [17 audio sections](voice-chat.md): first the one that sends, then the 16 receive slots in order. Slot `n`, from 0, is section `n + 1`. The SFU accepts an offer only if:

- it has at most 30,208 bytes of printable ASCII and line breaks,
- it has exactly these 17 sections, all audio, each with its own `mid` of 1 to 16 letters or digits,
- the first section is `sendonly` for a publish seat and `inactive` for a listen seat,
- the other sections are `recvonly`, and
- it offers Opus, with one payload type for all sections.

The offer for a camera or screen has one video section instead, `sendonly` for the one who sends and `recvonly` for a viewer, and at most 16,384 bytes. It must offer VP8. The answer has VP8 alone, in one quality.

**The SFU reads only the lines it needs.** It drops every other line of an offer before it parses the rest, above all candidates and stream IDs (`ssrc`). So a client cannot make it contact an address or keep state for streams that do not exist. It is an ICE-lite agent. It never starts a connectivity check, only answers those that carry the seat's credentials, and it hears only the configured relay. The gateway does not need to forward `candidate` messages, and this protocol has none. The answer contains the SFU's only address. A client behind TURN needs it to ask the relay for that peer.

The answer asks for discontinuous transmission (`usedtx=1`). A browser then sends about five small packets a second while its user is silent, not fifty. Most of a large room is silent most of the time.

The SFU makes each seat's ICE name and password with the system's secure generator, for the first offer and for every restart.

**Slots.** A publisher holds one slot at every other seat from `open` until the seat ends, whether they speak or not. A freed slot is silent at once and then stays empty for two seconds, so that late audio of the one who left is not heard under the next name. The slot that has been empty the longest is used first. A room has at most 16 publishers, so every listener has a slot for all of them. The wait never refuses a seat.

## Network

Media uses one configured UDP address, which must be private or loopback. The SFU ignores datagrams from any address but the configured relay, and sends to no other. The host's network must still make sure that only the TURN server can reach the media address. The SFU cannot see who is behind the relay.

**Nothing else may listen on the media address**, on any port. The relay may send to every port that its rules allow there, and it does so for anyone with TURN credentials. An address used only by the SFU, for example in its own network namespace, makes sure of that.

## Limits

| What | Limit |
| --- | --- |
| Seats | 64, configurable up to 1,024. Every seat costs time for every speaker in its room, so measure first. See the README of the service |
| Rooms with a seat | 32, configurable up to 1,024 |
| Seats in one room | 64, and at most 16 of them publish. The 64 can be lowered |
| Voice seats of one member in one community | 1, configurable up to 8. A member has one voice seat, and the gateway closes the old one before it opens a new one |
| Audio from one seat | 12,000 bytes and 100 packets per second, with half a second in a burst. The rest is dropped |
| One datagram from a client | 1,500 bytes. A larger one is dropped |
| Cameras and screens | 64 seats, to send and to watch together, configurable up to 1,024 with the voice seats. They take no place from voice |
| Viewers of one picture | 25, configurable up to 64 |
| Datagrams from a camera | 62,500 bytes and 150 packets per second, with one second in a burst. The rest is dropped before it is decrypted |
| Datagrams from a screen | 156,250 bytes and 300 packets per second, in the same way |
| Everything else from the client of a picture | 25,000 bytes and 100 packets per second, in the same way. Media from a viewer is always dropped |
| Remote addresses of one seat | 8 for each ICE restart |
| Audio streams of one seat | 16 that it really sends, over its whole life. Streams that an offer names do not count, because they are dropped |
| Remembered seat IDs | 65,536. When full, the SFU says so in its log, refuses every `open` as `limit`, and closing an unknown ID also refuses every grant issued so far |

12,000 bytes are Opus at 96 kbit/s, and 100 packets are frames of 10 ms. With 52 bytes of headers for each packet, 16 speakers at both limits send 275,200 bytes per second to one listener. The TURN server carries up to 360,000 (`max-bps`), so a few modified clients cannot cut off a room. Its configuration assumes these limits, so raise neither side alone. In-band error correction (FEC) is part of the Opus bitrate and needs nothing extra. Redundant audio (RED) sends each frame twice. This version does not accept it, and adding it needs a new look at both limits.

The limits for pictures allow 400 kbit/s for a camera and 1 Mbit/s for a screen, and a quarter more. The SFU cannot see the size of a picture, only its bytes. Each viewer has a relay of its own, and a screen at its limit stays below `max-bps`, also with what is sent again.

At most one `open` or `restart` is handled between two rounds of audio, however many arrive together. Media is never queued. If the network cannot take a packet, it is lost.

## Logs

The SFU logs when it starts, when the gateway connects or leaves and how many seats are live, when another user tries to connect, and when it cannot remember more ended seats. It never logs a grant, SDP, address, key, message, or the ID of a seat, member or community.

## Later versions

A gateway and an SFU must speak the same version. What only adds a kind of grant, such as [cameras and screens](#cameras-and-screens), needs no new version, because an older SFU refuses the grant.
