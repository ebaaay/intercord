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

The dedicated voice signaling endpoint is separate from `/v1/channels/{id}/live`. The existing channel socket remains content-free catalog invalidation and must not carry SDP, ICE, room controls or media secrets.

The signaling codec is versioned and exact. A session opens a room request, receives one admission result, then exchanges bounded SDP and ICE messages with the gateway. The gateway forwards only validated messages to the SFU. Unknown fields, duplicate logical fields, oversized descriptions, arbitrary URLs and client-provided authorization decisions fail closed.

The minimum control messages are `join`, `offer`, `answer`, `candidate`, `renew`, `leave`, `mute` and `error`. `mute` is a local sender-state hint and the SFU speaking indicator is derived from observed media activity. The protocol carries no message bodies or durable chat history.

The shared `@intercord/protocol/voice` package provides the first versioned decoder for these messages. `join` carries only a channel ID and requested `listen` or `publish` seat. SDP and ICE text have fixed bounds, candidate data cannot contain URLs, and the decoder rejects unknown fields, duplicate JSON object keys, malformed versions, and client-provided grant or authorization fields. The decoder validates wire shape only. It does not admit a member, issue a lease or select an SFU.

The private gateway has the same strict decoder boundary in `Intercord.Gateway.VoiceSignal`. It is ready for the dedicated signaling socket and keeps lease admission separate from wire parsing.

Voice channels are now accepted by the durable role aggregate and projected with separate `canConnect` and `canSpeak` capabilities. The client presents that admission state and keeps the room read-only until the authenticated gateway and SFU transport are available.

The gateway exposes a private admission lease boundary at `/v1/communities/{id}/voice/admit`, `/voice/renew` and `/voice/lease`. Both admission and renewal send the worker one `voice_admit` command. It checks the exact active membership generation, timeout, channel kind, visibility and permission bits in one transaction and answers with that generation. The gateway never combines two worker replies. Each lease is bound to the bearer session, community, member generation, channel and requested seat. It expires after one minute, or with the member session if that is sooner. A renewal that finds another member or generation ends the lease.

An authenticated lease can be exchanged at `/voice/grant` for a short-lived Ed25519-signed room grant addressed to `intercord-sfu`. The grant expires with its lease and contains no member bearer, session digest, lease token or host admission secret.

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
| Kick, timeout, role, channel, owner or other catalog change | Every seat in the community, reason `authority` |

Each event lists the ended seat IDs with their last expiry. No grant for a listed seat outlives that expiry, so the SFU refuses the ID until then even if the grant has not been presented yet. A community event also ends any seat the SFU holds that is not listed. The event is queued for the subscriber before the gateway answers the request that caused it.

The snapshot rule applies to every subscription, including the first: the SFU refuses any grant whose `issued_at` is at or before the snapshot's `at` and whose seat is not in the snapshot. The gateway reads `at` together with the seats, so a grant that was issued and cancelled before the subscription is always refused.

If the lease process restarts, every seat has ended. The subscriber sees the process stop, closes all seats and subscribes again. An SFU that loses its link to the gateway for any reason does the same, because it can no longer hear cancellations.

Any authenticated catalog invalidation revokes every voice lease in that community before the invalidation is published. The gateway does the same when the worker's answer to a kick, timeout, role, channel, ownership or leave request is lost, because the change may have been committed. A request that never reached the worker changes nothing and ends no seat. If the lease process does not confirm a revocation, the request that caused it fails with 503 instead of reporting success.

An admission reserves its place before the worker is asked. A revocation that happens before the lease is recorded removes the reservation, and the request fails with 409. The place is given back as soon as the worker refuses. One session can wait for four admissions and the gateway for 256. Any more get 429.

These parts are still open:

- No SFU exists, so nothing consumes the events yet. The gateway queues a cancellation but has no acknowledgement that the SFU closed the seat. The SFU connection must add that before a kick or timeout can report success under the rule above.
- A community event is broader than needed. Joins and forum posts also invalidate the catalog, so they end every voice seat. This must be narrowed to the affected members before real calls use it.
- A session can hold any number of leases, and a room any number of seats. A cap per session and per room is still needed (15A and 15E).
- A worker that commits a change after the gateway's five-second limit does so after the seats were ended. A seat admitted in between is noticed only at its next renewal.
- A change made without this gateway, such as by a second gateway or directly in the database, is noticed at the next renewal, within one minute.

## Failure and recovery

The client treats a denied admission, expired lease, revoked session, removed channel or lost SFU seat as a closed room. It stops local capture, closes the peer connection, discards the grant and requires fresh admission after reconnect. It never falls back to direct peer-to-peer media.

An SFU restart invalidates its in-memory seats. Clients reconnect through the gateway and obtain new grants. A gateway restart invalidates its in-memory signaling state and requires fresh admission. Durable membership and role state remain the authority.

## Acceptance boundary

Before calling the voice milestone implemented, the project must run a real media acceptance harness with two networks and forced relay. It must cover audio join, mute, deafen, push-to-talk, speaking indicators, reconnect, SFU restart, lease expiry, concurrent revocation and denial after role or channel permission removal. Unit tests and mocked WebSockets cannot establish this milestone.
