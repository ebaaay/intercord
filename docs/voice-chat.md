# Voice chat contract

This document defines the first voice slice for Intercord. It is a control plane and deployment contract. It does not claim that Intercord has shipped a voice client, SFU or TURN service.

## Privacy model

The first slice is audio-only, self-hosted and forwarded through an SFU using DTLS-SRTP. The SFU terminates the media security context and can process the audio. This is transport encryption, not end-to-end encryption. Hosts must describe this to members before joining.

Communities that require protection from the host need an MLS/DAVE-style end-to-end encryption design, including key membership, speaker authorization, moderation and recovery rules. The audio-only SFU slice must not advertise itself as E2EE.

## Scope

The first release supports one host, audio-only voice channels, an associated existing text channel and one isolated media service. It excludes camera, screen sharing, recording, stages, direct peer-to-peer media and arbitrary client-selected SFUs or TURN servers.

The gateway remains the control plane. Caddy carries HTTPS and WSS signaling. The SFU and TURN service use their own explicitly configured media addresses and firewall rules. UDP media never passes through the Caddy HTTP listener.

## Discovery

A member-capable community may advertise this exact optional capability.

```json
{
  "voiceChat": {
    "version": 1,
    "transport": "sfu",
    "encryption": "dtls-srtp",
    "audioOnly": true
  }
}
```

A client offers voice only when `voiceChat` has exactly this value. Any other value means that the community has no voice for this client. It does not affect the rest of the community or the member session.

`voiceChat` always describes version 1. A later version is advertised under its own key beside it, for example `voiceChatV2`, so a host can offer both and each client uses the newest key it knows. A host must not put another version under `voiceChat`, because clients released before this rule fail the whole community lookup when they see one.

A host must not expose voice routes solely because a public metadata document contains an identifier. Room and admission requests still require the member session.

## Authorization and leases

The gateway asks the private worker to admit a member to a voice channel. The worker evaluates the current membership generation, timeout, channel kind, channel visibility and permission mask in one transaction.

- Listening requires `VIEW_CHANNEL | CONNECT`.
- Publishing audio additionally requires `SPEAK`.
- The owner bypasses channel denies only through the existing role resolver.
- A member session digest, host-local ID or Discord-compatible public ID is never sufficient by itself.
- The gateway issues a short-lived room grant bound to the community, voice channel, member generation, session and requested seat.
- Listen and publish seats are separate. A mute control changes the local sender state and never grants `SPEAK`.
- The grant has a hard expiry and must be renewed through the gateway. Renewal performs the same authorization transaction as admission.
- Leave, timeout, role removal, channel removal and session revocation cancel the affected SFU seat before the gateway reports success. Lease expiry is the fail-closed backstop when a cancellation path or process crashes.
- Reconnect performs fresh admission. A stale grant cannot authorize a new transport.

The SFU receives only a short-lived audience-bound room grant. It never receives the member bearer, MongoDB URI, issuer key or host admission secret. It rejects a grant for another room, community, generation, seat or expiry.

## Signaling

The voice signaling endpoint is the WebSocket `/v1/communities/{id}/voice/live`. It is separate from `/v1/channels/{id}/live`. The existing channel socket remains content-free catalog invalidation and must not carry SDP, ICE, room controls or media secrets.

Each message is one JSON object in one WebSocket text frame. Two strict decoders check it: `packages/protocol/voice.ts` for the client and `Intercord.Gateway.VoiceSignal` for the gateway. `packages/protocol/voice-signal-vectors.json` holds the frames that both test suites run. The decoders check wire shape only. They do not admit a member, issue a lease or select an SFU, and no socket uses them yet.

This section covers the client and the gateway. The protocol between the gateway and the SFU is separate.

### The connection

A call uses only this socket. The client's main process opens it with the member bearer in the `Authorization` header, never in the URL and never in a message. The first message is `join`. One connection carries one seat, so a second `join` is refused. The gateway also refuses every other message before it has sent `ready`. The client keeps mute changes until then, and closes the socket to give up a pending `join`.

A member has at most one voice seat in a community, in one channel. `takeover` in `join` says what may happen to an earlier seat:

- `true` only when the member clicked to join. The new seat replaces any earlier one, from any device and for any channel.
- `false` for every automatic retry. The new seat may replace only a seat of the same member session. If another session holds the seat, the `join` is refused as `replaced`. So two devices cannot keep taking the seat from each other.

The gateway first admits the new seat, then closes the old one at the SFU and tells its client `replaced`, and only then sends `ready`. If admission fails, the old seat stays. The old seat does not count towards `full`. In the same room, the others get one `set` with the new state and no `left`. If the new seat never sends an offer, they get `left` when it ends.

For now a seat cannot outlive the member session that opened it. When the member session is renewed, the call ends as `session` and the client joins again with the new bearer. Slice 6.7 will bind leases to a stable sign-in ID so that a call survives renewal.

### Every message

| Field | Rule |
| --- | --- |
| `version` | `1`. Version 1 is audio only |
| `seq` | `1` for the first message from a sender on a connection, then exactly one more each time. The two directions count separately |
| `type` | One of the types below. Each belongs to one sender, except `candidate` |

A decoder takes the expected sender and `seq`. It refuses unknown, missing or duplicate fields at any depth, a message from the wrong side, another version, any other `seq`, invalid UTF-8, unpaired surrogates, and integers written as `1.0` or `1e0`. The receiver closes the connection after the first refused message.

Video needs a new version, which a host advertises under its own capability key. Later versions use the same endpoint, because each message carries its version. All messages on one connection have the version of its `join`. A version 1 decoder never has to skip a field it does not know.

### From the client

| Type | Fields | Meaning |
| --- | --- | --- |
| `join` | `channel_id`, `seat` (`listen` or `publish`), `muted`, `deafened`, `takeover` | Ask for one seat and give its first state |
| `offer` | `sdp` | The media offer, or a new one for an ICE restart. Wait for the answer before sending another |
| `candidate` | `candidate`, and `sdp_mid`, `sdp_mline_index` or both | One ICE candidate |
| `mute` | `muted` | Stop or resume sending |
| `deafen` | `deafened` | Stop or resume receiving |
| `renew` | none | Extend the lease. The gateway authorizes the seat again |
| `leave` | none | End the seat |

`muted` and `deafened` are separate flags. A seat is silent when either one is true. Clearing `deafened` never clears `muted`, so a member who was muted before deafening stays muted afterwards. Because `join` has both flags, a member who joins muted is never shown as unmuted. Unmuting never grants `SPEAK`.

A browser reports the end of its candidates with an empty string or `null`. The client does not send it, and both decoders refuse an empty candidate. Neither side waits for an end marker.

The gateway checks each client candidate and then drops it. The SFU does not need them, because it only answers what comes from the relay. A client holds a candidate that arrives before the answer and adds it after the answer.

### From the gateway

| Type | Fields | Meaning |
| --- | --- | --- |
| `ready` | `expires_in_ms`, `turn` | The seat is admitted, or its lease was renewed. It goes only to the connection that holds the seat |
| `answer` | `sdp` | The answer to the last offer |
| `candidate` | as above | One ICE candidate of the SFU. The answer already has the SFU's only address, so the gateway does not need to send this |
| `participants` | `set`, `left` | Who is in the room |
| `speaking` | `members` | Everyone speaking now, at most 16 member IDs. It replaces the previous list and comes from media the SFU observed |
| `closed` | `reason` | The seat has ended. The last message |

`expires_in_ms` is the time left on the lease, at most 60000. It is a duration so that a wrong client clock does not matter.

`turn` has `urls`, `username`, `credential` and its own `expires_in_ms`. The credentials last at most five minutes and never longer than the lease in the same message. With today's leases that is at most 60000. There are one to four different URLs in the exact form `turn:host:port?transport=udp`, `turn:host:port?transport=tcp` or `turns:host:port?transport=tcp`, where the host is a lowercase DNS name or an IPv4 address. The username is the ten-digit Unix expiry time, a colon and a random label. The label must not contain or be derived from the member, session, lease or seat ID. Each renewal brings new credentials, which the client uses for its next ICE restart.

TURN credentials are not what ends a call. They still open a relay after a kick until they expire, and the TURN server does not close a relay that is already open. Closing the seat at the SFU is what stops media.

`participants` lists changes. The gateway sends the first one after the SFU has opened the seat, directly after the first `answer`, because only then are the slots known. It has everyone in the room, including the receiver. The others learn of the new seat at the same time. `set` adds a participant or replaces its state, and `left` removes member IDs. Each list has at most 64 entries, a member appears once, and at least one list is not empty. `left` applies before `set`, so a slot that one member leaves can go to another in the same message. The gateway puts a member in `left` only if it has sent that member to this client before, so 64 entries are always enough. An entry has exactly these fields:

| Field | Meaning |
| --- | --- |
| `member` | The host-local member ID. The member directory has the name |
| `muted`, `deafened` | The two flags as they are. Show the participant as muted when either is true |
| `slot` | The receive slot that carries this participant, `0` to `15`. `null` for the receiver and for listeners |

A `left` for a member the client does not know changes nothing. `speaking` leaves out anyone the gateway is still holding back from this receiver's `participants`.

### How a seat ends

| `closed` reason | Cause | What the client does |
| --- | --- | --- |
| `leave` | The client left | Nothing |
| `session` | The member session ended or was renewed, or a renewal got 401 | Join again if it already has a new session. Otherwise ask the member to sign in |
| `denied` | Admission or renewal found no permission | Wait for the member |
| `expired` | The lease ran out | Retry with a growing delay |
| `authority` | A kick, timeout, or change of roles, channels or owner, or someone leaving the community, also when it happens during a `join` (409) | Retry once |
| `full` | The room has no free place, or the SFU refused with `limit` | Wait for the member |
| `replaced` | The member joined again elsewhere, or an automatic retry found a seat of another session | Wait for the member |
| `unavailable` | The worker could not be reached during a `join`, too many admissions were waiting (429), the member joined too often, the SFU refused for another reason, or the SFU, its connection to this client or the TURN service was lost | Retry with a growing delay |
| `protocol` | The gateway refused a message or a limit was passed, or the SFU refused with `offer` | Wait for the member. The same offer would fail again |

Every end stops capture and closes the peer connection before anything else. "Wait for the member" means that only a new action by the member joins again.

The gateway uses the reason in this table, not the one in the lease event. A lease that ends together with its member session gives an `expired` event, and a renewal with 401 gives a `denied` event. The client gets `session` for both.

- **After `leave`:** the client retries nothing, whatever arrives afterwards and also if the socket just drops.
- **A gateway message the client refuses:** the client closes the socket and acts as for `protocol`.
- **No answer in time:** the client closes the socket and acts as for `unavailable` if `ready` takes longer than 10 seconds after `join`, or `answer` longer than 10 seconds after `offer`.
- **Lease countdown:** the client counts down `expires_in_ms` from the moment `ready` arrives. At zero it ends the call itself and acts as for `expired`. It does not wait for the gateway.
- **Lost capability:** if the community no longer advertises `voiceChat`, the client sends `leave` and ends the call.
- **No `closed` message:** a socket that drops without one counts as `unavailable`. If the upgrade itself is refused, 401 counts as `session`, 403 as `denied` and anything else as `unavailable`.
- **Retry with a growing delay:** wait 1 second, then double it up to 30 seconds. Add a random part of up to half the delay each time. Stop after 10 attempts and ask the member.
- **Retry once:** wait a random time between 0.5 and 3 seconds, because every seat in the community may have ended at once. A second `authority` waits for the member.
- **Reset:** both counts start again when a seat has been ready for 60 seconds, or when the member joins by hand.

There is no separate `error` message. If the gateway cannot decide a renewal because the worker is unreachable, it sends nothing. The client may ask again until the lease expires.

No message has a field for the bearer, the lease token, the room grant, the session binding or the seat ID. The client never receives a lease or a grant. The gateway keeps the lease and passes the grant to the SFU itself.

### Fixed receive slots

Every offer has 17 audio sections: first the one that sends, inactive for a `listen` seat, then 16 receive slots in order. Slot `n` is section `n + 1`. The client sets `bundlePolicy` to `max-bundle`, so there is one transport. An ICE restart keeps the same sections.

People join and leave without a new offer. The gateway names the slot in `participants` and the SFU sends that person's audio there. A participant keeps the slot until their seat ends.

A room has at most 16 publishers, so a listener has a slot for each of them. The next publisher is closed as `full` and is never admitted unheard. With listeners a room has at most 64 people.

A slot must never play one person under another's name:

- The client plays a slot only while a participant holds it. It silences the slot on `left`, or on a `set` that moves its holder, until a later `set` names the slot.
- The SFU stops the old audio at once and waits 2 seconds before it sends another person to the same receiver in that slot. The wait never refuses a `join`. If a receiver has no other free slot, the gateway leaves the new publisher out of that receiver's `participants` until the slot is free, so a speaker never looks like a listener. A receiver that has just joined has no used slots and no wait.

### Restarting ICE

The client restarts ICE at once when the connection state is `failed` or the network changes, and when `disconnected` has lasted 2 seconds. It first applies the credentials of the newest `ready`, then sends a new `offer`. The SFU ends a seat after about 15 seconds of silence, and a browser may take several seconds to report `disconnected`, so waiting longer loses the seat. If the restart fails, the seat ends as `unavailable`.

### Relay only

The client sets `iceTransportPolicy` to `relay`, so it offers only relay candidates. A modified client can change that, so nothing depends on it. The SFU uses only the private address of the relay as a remote address. It ignores every candidate inside the SDP, gets none from `candidate` messages, and never sends to another address. Network isolation is what enforces the rule: the SFU has a private address that only the relay can reach.

### Rate limits

The voice socket in slice 15E must enforce these. The decoders cannot, because they see one message at a time.

| Limit | Gateway | Client |
| --- | --- | --- |
| First `join` | Within 5 seconds of the upgrade | Sends it at once |
| All `join` messages of one member in one community | A budget of 10, refilled by one every 6 seconds. Refused ones count too | |
| First `offer` | Within 10 seconds of the first `ready` | Has the microphone open before `join` |
| All messages | A budget of 100, refilled by 10 each second | Stays well below it |
| `renew` | At least 10 seconds apart | Renews when half the lease is left, but never within 15 seconds of its last `renew`, answered or not |
| `offer` | At least 5 seconds apart, and not before the last answer | Waits 6 seconds |
| `candidate` | At most 32 after each offer | Stops at 32 |
| `participants` and `speaking` | At most one of each every 250 ms for each connection | |

Passing a limit closes the seat as `protocol`, except for the budget of `join` messages, which gives `unavailable`. The client waits longer than the gateway requires, so that network delay does not cause this.

The gateway merges updates that come faster. A merged `participants` has only the last state of each member, in `set` or in `left`. `speaking` has only the newest list. For a slow connection the gateway holds at most one waiting update of each kind. It closes the connection when an update has waited for 2 seconds.

### Size limits

| Limit | Bytes | Reason |
| --- | --- | --- |
| Description | 30208 | 4096 for the session part and 1536 for each of the 17 sections |
| Candidate | 4096 | Must not contain `://` |
| `sdp_mid` | 256 | |
| Whole message | 61440 | Twice the description limit, because JSON escaping at most doubles it, and 1024 for the other fields |

The voice socket must refuse larger input before it reaches the decoder. In Bandit this takes three upgrade options: `max_frame_size: 61_448`, `max_fragmented_message_size: 61_440` and `compress: false`. The first one counts the 8-byte frame header, so 61440 there would refuse a valid message. It checks single frames only. Without the second one, a message split into fragments could reach 8 MB.

Desktop Chrome 159 made offers of 16.5 KB with one bundled transport and 18.6 KB without. Each receive slot took about 940 bytes. These offers had one local candidate for each transport. Relay candidates and later header extensions use the remaining room. The old limit of 16384 bytes was too small for 16 slots.

The decoders do not read the SDP. The SFU must still check that it has only these audio sections.

Voice channels are now accepted by the durable role aggregate and projected with separate `canConnect` and `canSpeak` capabilities. The client presents that admission state and keeps the room read-only until the authenticated gateway and SFU transport are available.

Both admission and renewal send the worker one `voice_admit` command. It checks the exact active membership generation, timeout, channel kind, visibility and permission bits in one transaction and answers with that generation. The gateway never combines two worker replies. Each lease is bound to the bearer session, community, member generation, channel and requested seat. It expires after one minute, or with the member session if that is sooner. A renewal that finds another member or generation ends the lease.

The gateway uses a lease to sign a short-lived Ed25519 room grant addressed to `intercord-sfu`. The grant expires with its lease and contains no member bearer, session digest, lease token or host admission secret.

The HTTP routes `/v1/communities/{id}/voice/admit`, `/voice/renew`, `/voice/grant` and `/voice/lease` came before the socket. They are not part of a call, and slice 15E removes them. New code must not use them.

### Room grant

A grant is `icvg2.<payload>.<signature>`. The payload is unpadded base64url of one JSON object with sorted keys and no whitespace. The Ed25519 signature, also unpadded base64url, covers the ASCII bytes `icvg2.<payload>`, not the decoded JSON. The payload has exactly these claims, and the verifier rejects any other set, an empty origin or community, and any payload that does not encode back to the same bytes, such as one with a duplicate key. The earlier `icvg1` format had no generation, session or seat ID and is no longer accepted.

| Claim | Meaning |
| --- | --- |
| `version`, `audience` | `2` and `intercord-sfu` |
| `origin`, `community`, `channel_id`, `seat` | The one room and the `listen` or `publish` seat |
| `member`, `generation` | The host-local member ID and the exact membership generation the worker authorized |
| `session` | A keyed digest that is the same for every seat of one member session. It is derived from the host admission key, so it reveals neither the bearer nor its digest, and the gateway accepts it nowhere |
| `seat_id` | A random 128-bit ID for the lease. It stays the same when the lease is renewed |
| `issued_at`, `expires_at` | Unix milliseconds, at most one minute apart |

The SFU must check more than the signature.

- `origin`, `community` and `channel_id` must match the room the client is joining, and `seat` must cover what it wants to do.
- `issued_at` must not be in the future and `expires_at` must not have passed. There is no allowance for clock differences: the first release runs the SFU on the same host as the gateway, so both read the same clock.
- The SFU closes the transport at `expires_at` unless a later grant for the same seat has extended it.
- It accepts no grant until it holds a live cancellation subscription, described below.

An SFU opens at most one transport per `seat_id`. A later grant with the same ID can only extend that transport. A reconnect needs a fresh admission, which has a new ID. A seat never outlives the 15-minute member session that admitted it, so an SFU that remembers used IDs for 15 minutes cannot be made to open one twice.

The gateway derives the signing seed from the host admission key with a separate HMAC domain for each origin and community, so the admission key itself never signs a grant. An SFU pins the matching `Intercord.Gateway.VoiceGrant.public_key/1` value. Replacing the admission key also replaces this key.

### Cancellation

A signed grant cannot be recalled, so the SFU must be told which seats have ended. `Intercord.Gateway.VoiceLeases.subscribe/1` is the interface for that connection. It returns the seat IDs that are live now and then sends one event for each cancellation.

| Cause | Event |
| --- | --- |
| Leaving the voice channel | That seat, reason `leave` |
| Logout or leaving the community | Every seat of the session, reason `session` |
| Denied renewal | That seat, reason `denied` |
| Lease or session expiry | That seat, reason `expired`, sent when it expires |
| Kick, timeout, change of roles, channels or owner, or a member leaving the community | The seats that the worker no longer allows, reason `authority` |
| Such a request without a clear answer from the worker | Every seat in the community, reason `authority` |

Each event lists the ended seat IDs with their last expiry. No grant for a listed seat outlives that expiry, so the SFU refuses the ID until then even if the grant has not been presented yet. A community event also ends any seat the SFU holds that is not listed. The event is queued for the subscriber before the gateway answers the request that caused it.

The snapshot rule applies to every subscription, including the first: the SFU refuses any grant whose `issued_at` is at or before the snapshot's `at` and whose seat is not in the snapshot. The gateway reads `at` together with the seats, so a grant that was issued and cancelled before the subscription is always refused.

If the lease process restarts, every seat has ended. The subscriber sees the process stop, closes all seats and subscribes again. An SFU that loses its link to the gateway cannot hear cancellations. It opens no new seat, and after 10 seconds it closes every seat that the gateway has not named in the `keep` list of a new connection. See the [SFU protocol](sfu-protocol.md#starting-a-connection).

A kick, timeout, role, channel, ownership or leave request ends exactly the seats that lost their right, before clients are told to reload. Once the change is committed, the gateway sends the worker its live seats in a `voice_review` command. The worker checks each member, generation, channel and seat by the same rules as an admission, for up to 64 seats in one snapshot. Everyone else's call goes on.

- **A seat on its way:** the worker may have allowed an admission before the change. The gateway marks every waiting admission before it lists the live seats, and a marked one asks the worker again. After three such tries it fails with 409.
- **No clear answer:** if the answer to the change or to the review is lost or makes no sense, every seat in the community ends. The change may have been committed, and nobody can say whom it concerns. So a failure can end too many seats but never leaves one that lost its right.

Other requests that tell clients to reload, such as a join, a forum post, a reply or a thread edit, take no rights away and end no seat. A request that never reached the worker changes nothing and ends no seat. If the lease process does not confirm a revocation, the request that caused it fails with 503 instead of reporting success.

This is why a slow or dead lease process cannot keep a seat open after rights were taken away:

- **Slow:** the request waits up to five seconds, then fails with 503. The revocation stays queued, and the process handles it before any later admission, grant or renewal. Until then a seat can stay open, but nothing can extend it, so it ends with its last grant within 60 seconds.
- **Dead:** leases and pending admissions exist only in the memory of that process. It starts again without any. The gateway then refuses every older lease, and an admission that was still waiting for the worker gets 409. The SFU must close every seat when it sees the process stop, as described above. An SFU that misses this still closes each seat when its last grant expires, within 60 seconds.

An admission reserves its place before the worker is asked. If the session ends or every seat in the community ends before the lease is recorded, the reservation is gone and the request fails with 409. The place is given back as soon as the worker refuses. One session can wait for four admissions and the gateway for 256. Any more get 429.

These parts are still open:

- No SFU exists, so nothing consumes the events yet. The gateway queues a cancellation but has no acknowledgement that the SFU closed the seat. The SFU connection must add that before a kick or timeout can report success under the rule above.
- A session can hold any number of leases, and a room any number of seats. A cap per session and per room is still needed.
- A change whose answer was lost may still be committed after the seats were ended. The worker admits nobody until that commit is decided, but a worker that is restarted in that moment no longer knows about it. A seat admitted then is noticed only at its next renewal, within one minute.
- A change made without this gateway, such as by a second gateway or directly in the database, is noticed at the next renewal, within one minute.

## Failure and recovery

The client treats a denied admission, expired lease, revoked session, removed channel or lost SFU seat as a closed room. It stops local capture, closes the peer connection and requires fresh admission after reconnect. It never falls back to direct peer-to-peer media.

An SFU restart invalidates its in-memory seats. Clients reconnect through the gateway, which admits them again and signs new grants. A gateway restart invalidates its in-memory signaling state and requires fresh admission. Durable membership and role state remain the authority.

## Acceptance boundary

Before calling the voice milestone implemented, the project must run a real media acceptance harness with two networks and forced relay. It must cover audio join, mute, deafen, push-to-talk, speaking indicators, reconnect, SFU restart, lease expiry, concurrent revocation and denial after role or channel permission removal. Unit tests and mocked WebSockets cannot establish this milestone.
