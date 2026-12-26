# Gateway to SFU protocol, version 1

`services/sfu` forwards voice audio between the members of a room. The private gateway tells it which seats exist. This document defines that connection and what the SFU guarantees. [Voice chat](voice-chat.md) defines the rest: admission, leases, the grant format and the signaling with clients. Slots, room sizes and the SDP limit come from that signaling. The SFU keeps its copy of those numbers in `services/sfu/src/contract.rs`.

Nothing in the gateway uses this protocol yet.

## Trust

- The SFU holds one Ed25519 **public** key for each community it serves. It has no signing key, member bearer, admission key or database access.
- It verifies every grant itself, even though the gateway forwards it. A gateway bug cannot open a seat without a signed grant.
- It accepts commands from one place, a Unix socket that only its own user can open. The gateway must run as that user.
- **The gateway and the SFU must run on the same host.** Grant times are compared with the system clock exactly, without any tolerance. On two hosts with different clocks, valid grants would be refused or live too long.
- It handles decrypted audio. This is transport encryption, not end-to-end encryption.

## Connection

The SFU listens on the configured path. The directory must have mode `0700` and belong to the SFU's user, and the socket gets mode `0600`. The SFU serves one connection at a time. Another one waits until the first closes.

Every message is one JSON object in UTF-8 behind a 4-byte big-endian length. In Erlang this is `packet: 4` on a `:local` socket. A body from the gateway has 1 to 76,800 bytes, twice the SDP limit and 16 KiB for the rest.

Every object has `"version": 1` and a `type`. A request also has an `id`, an integer from 0 to 2^53 - 1. Exactly one reply carries the same `id`, and replies keep the order of the requests. Messages without an `id` are events.

The SFU closes the connection on a wrong length, an unknown type or version, or a missing, unknown or duplicate field. It does the same when more than 1 MiB of output is waiting to be read. The gateway must check client text against the limits below before it forwards it, so that a client cannot cause this.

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
| `unknown` | The SFU does not have this seat or does not serve this community |

For example:

```json
{"version":1,"id":7,"type":"set","seat_id":"CQkJCQkJCQkJCQkJCQkJCQ","muted":true,"deafened":false}
{"version":1,"id":7,"type":"done"}
```

### Opening

`origin`, `community` and `channel_id` say which room the gateway wants. The SFU picks the public key for that community, checks the signature over the exact encoded bytes, and only then decodes the claims. All of these must hold:

- The prefix is `icvg2.`. The signature covers it and the encoded payload. Payload and signature are unpadded base64url in their only valid spelling.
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

`restart` answers a new offer for a live seat, for example after the client has changed networks. The offer must have the same sections. The seat, its grant, its slots and its flags stay as they are. It must reach the SFU before the old connection has been silent for 15 seconds, because the seat ends then.

`offer` as the refusal means that the SFU did not accept the offer. If str0m had already applied a part of it, `seat_closed` follows.

### Muting

`set` replaces both flags, which are kept apart. The gateway sends the current value of both each time.

- While a seat is `muted` or `deafened`, the SFU drops everything it sends. Undeafening a muted seat leaves it muted.
- While it is `deafened`, the SFU also sends it no audio.

Both apply to every packet that arrives after the reply. `open` sets them from the start, so a client can join muted.

### Closing

**`done` means that media has stopped in both directions.** Before it answers, the SFU has forgotten the transport. Nothing the client sends is forwarded and nothing is sent to it, not even a connectivity check. The last thing sent is a DTLS close and an RTCP BYE. Browsers may not react to either, so the gateway must tell the client itself. The gateway may report a kick, timeout or lost role as successful only after this reply.

- `close` ends one seat. It succeeds for an unknown `seat_id` too and then blocks it, so a close that overtakes its grant still wins.
- `close_community` ends every seat in the community that is not listed in `keep` and refuses every grant issued at or before `before`, in Unix milliseconds. `keep` is a list of seat IDs and is empty when an authority change ends all of them. Unknown IDs in it are ignored. Use the time at which the leases were revoked, or any later one. A time in the future counts as now.

These match the events of `Intercord.Gateway.VoiceLeases`: `:seats` needs a `close` for each seat, and `:community` needs one `close_community` with an empty `keep`.

If the connection breaks before the reply, the outcome is unknown. Before it reports success, the gateway must reconnect and close again, or stay disconnected for more than 10 seconds.

## Events

| `type` | Fields | Meaning |
| --- | --- | --- |
| `hello` | `seats` | Always the first message. The seat IDs that are live now |
| `connected` | `seat_id` | The client's transport is up. Sent once, before any `speaking` |
| `speaking` | `seat_id`, `speaking` | The seat started or stopped speaking |
| `slot` | `seat_id`, `speaker_id`, `slot` | The listener `seat_id` now hears `speaker_id` in this slot. Sent only after an `open` that answered `null` for that listener |
| `seat_closed` | `seat_id`, `reason` | The SFU ended the seat itself. `expired`: its grant ran out. `media`: it did not connect within 20 seconds, failed, or went silent for about 15 seconds. `unconfirmed`: a new connection did not confirm it in time, as described below. Its slots are free |

A seat that the gateway closes has no `seat_closed` event, because the reply already says so.

`speaking` follows the audio level that the client's packets carry, so a modified client can hide its own indicator. A muted or deafened seat is never speaking.

Events are not repeated on a later connection.

### Starting a connection

After `hello`, and before the first `open`, the gateway must send `close_community` for each of its communities with the current time as `before` and the seats it still wants in `keep`. It may keep a seat only if `hello` listed it, its lease is live and the gateway knows its slots. The gateway must already receive lease cancellations when it reads those leases.

What happens to the seats from the earlier connection:

| The gateway | The seat |
| --- | --- |
| names it in `keep` | Goes on without a break |
| sends `close_community` for its community without naming it | Ends before the reply |
| sends nothing about its community | Ends 10 seconds after the earlier connection was lost, with `seat_closed` and `unconfirmed` |

Only `keep` confirms a seat. Renewing it or changing its flags does not. A grant from before the connection opens nothing, so a client whose `open` was cut off needs a fresh admission.

## When the connection is lost

No seat opens without it. Live seats keep their audio for up to 10 seconds, so a short interruption drops nobody. Then the SFU closes every seat that a new connection has not confirmed. A seat whose grant expires earlier ends at that time. Losing the connection again does not extend the 10 seconds of a seat that is still unconfirmed.

The SFU notices when the connection closes, not when the gateway hangs with the connection open. In that case the seats end when their grants expire, within a minute.

If the SFU stops, all seats have ended. It keeps nothing on disk and does not remember ended seats.

## Offers

Every offer has the same [17 audio sections](voice-chat.md): first the one that sends, then the 16 receive slots in order. Slot `n`, from 0, is section `n + 1`. The SFU accepts an offer only if:

- it has at most 30,208 bytes of printable ASCII and line breaks,
- it has exactly these 17 sections, all audio, each with its own `mid` of 1 to 16 letters or digits,
- the first section is `sendonly` for a publish seat and `inactive` for a listen seat,
- the other sections are `recvonly`, and
- it offers Opus, with one payload type for all sections.

**The SFU ignores every candidate in an offer**, so a client cannot make it contact an address. It is an ICE-lite agent. It never starts a connectivity check, only answers those that carry the seat's credentials, and it hears only the configured relay. The gateway does not need to forward `candidate` messages, and this protocol has none. The answer contains the SFU's only address. A client behind TURN needs it to ask the relay for that peer.

**Slots.** A publisher holds one slot at every other seat from `open` until the seat ends, whether they speak or not. A freed slot is silent at once and then stays empty for two seconds, so that late audio of the one who left is not heard under the next name. The slot that has been empty the longest is used first. A room has at most 16 publishers, so every listener has a slot for all of them. The wait never refuses a seat.

## Network

Media uses one configured UDP address, which must be private or loopback. The SFU ignores datagrams from any address but the configured relay, and sends to no other. The host's network must still make sure that only the TURN server can reach the media address. The SFU cannot see who is behind the relay.

## Limits

| What | Limit |
| --- | --- |
| Seats | 128, configurable up to 1,024 |
| Rooms with a seat | 32, configurable up to 1,024 |
| Seats in one room | 64, and at most 16 of them publish. The 64 can be lowered |
| Seats of one member in one community | 3, configurable up to 8. A reconnect may overlap the seat it replaces |
| Audio from one seat | 200 packets and 64,000 bytes per second, with a quarter of a second in a burst. The rest is dropped |
| Remote addresses of one seat | 8 for each ICE restart |
| Audio streams of one seat | 16 over its whole life |
| Remembered seat IDs | 65,536. When full, the SFU opens no seats, and closing an unknown ID refuses every grant issued so far |

Media is never queued. If the network cannot take a packet, it is lost.

## Logs

The SFU logs when it starts, when the gateway connects or leaves and how many seats are live. It never logs a grant, SDP, address, key, message, or the ID of a seat, member or community.

## Later versions

Video needs a new grant version with a source for each seat, new offer rules and events for quality. Those will be version 2 of this protocol. A version 1 SFU refuses them.
