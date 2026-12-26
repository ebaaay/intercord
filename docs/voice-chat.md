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

The gateway now exposes a private admission lease boundary at `/v1/communities/{id}/voice/admit`, `/voice/renew` and `/voice/lease`. Each lease is bound to the bearer session, community, channel and requested seat, expires after one minute, and is rechecked against current channel capabilities on renewal. An authenticated lease can be exchanged at `/voice/grant` for a short-lived Ed25519-signed room grant addressed to `intercord-sfu`. The grant expires with its lease and contains no member bearer, lease token or host admission secret.

The gateway derives the signing seed from the host admission key with a separate HMAC domain for each origin and community, so the admission key itself never signs a grant. An SFU pins the matching `Intercord.Gateway.VoiceGrant.public_key/1` value. Replacing the admission key also replaces this key.

The grant does not yet carry the member generation or a session binding, which the contract above requires. Revoking a lease stops new grants but cannot recall one already issued, so it stays valid for up to one minute. Both must be closed with the SFU seat registry before any media service accepts these grants.

Any authenticated catalog invalidation synchronously revokes every voice lease in that community before the invalidation is published. This fail-closed boundary covers role, timeout, channel and membership changes until a dedicated SFU seat registry is connected.

## Failure and recovery

The client treats a denied admission, expired lease, revoked session, removed channel or lost SFU seat as a closed room. It stops local capture, closes the peer connection, discards the grant and requires fresh admission after reconnect. It never falls back to direct peer-to-peer media.

An SFU restart invalidates its in-memory seats. Clients reconnect through the gateway and obtain new grants. A gateway restart invalidates its in-memory signaling state and requires fresh admission. Durable membership and role state remain the authority.

## Acceptance boundary

Before calling the voice milestone implemented, the project must run a real media acceptance harness with two networks and forced relay. It must cover audio join, mute, deafen, push-to-talk, speaking indicators, reconnect, SFU restart, lease expiry, concurrent revocation and denial after role or channel permission removal. Unit tests and mocked WebSockets cannot establish this milestone.
