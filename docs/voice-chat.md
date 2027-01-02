# Voice chat contract

This document defines voice calls in Intercord: what the host, the voice service and the app promise each other. A host has voice only if its operator has [set it up](voice-turn.md#switch-voice-on).

## What a call means for members

In plain words, for the page where you tell people about your community:

- **The host can hear the call.** The sound is encrypted on its way between you and the host, so your network and strangers cannot listen. The host itself decrypts it to pass it on to the others. Whoever runs the host could listen or record, and you would not notice. This is not end-to-end encryption. Discord and the people who make Intercord are not part of the call.
- **No sound is stored.** Intercord has no recording. The voice service passes the sound on and forgets it, and writes none of it to a disk or a log, also when it crashes. Anybody in the call can still record what they hear.
- **Who was in a call is not stored either.** The host keeps in memory who is in which voice channel, who is muted and who speaks, as long as the call runs. Everybody in the channel sees that. There is no history of calls and no entry in the database or the audit log.
- **The host sees your internet address.** Your app connects straight to the host's relay for the sound. The other people in the call do not see your address. The relay does not know your name or Discord account, but it runs on the same machine as the rest, so the operator can put the two together. Its log leaves your address out, with [a few exceptions](voice-turn.md#what-the-relay-can-see). A firewall or provider of the operator may keep addresses in logs of its own.
- **After a kick or ban** the member's sound stops at once, and a moderator can learn that the member was in some call within the last minute, but not in which channel.
- **Your microphone** opens when you click a voice channel to join it and closes when you leave. If you have muted or deafened yourself in Discord, or use push to talk there, you join muted. In Vesktop, Discord's own button can show a muted microphone until Discord has used it once. Look at the panel, which shows the state of this call. The panel above your account shows a running call the whole time.
- **The host can see what you share.** A camera or screen goes the same way as the sound, so whoever runs the host could watch or record it. The app says so beside the buttons, before you share anything. Nothing of it is stored.
- **On a stage** nobody hears you before you click to speak, and you can do that only if a moderator has invited you or you may decide who speaks. Everybody in the stage sees who has raised a hand. When you go back to the audience, your microphone closes.
- **Your camera and your screen** open only when you click their buttons, each on its own, and the others see who shows something. Nobody gets a picture before they click to watch it. Both close when you stop them, leave, lose the right or the call, sign out or close Discord. After a lost call they stay off until you click again. Sharing a screen shares no sound.

## Privacy model

The first slice is audio-only, self-hosted and forwarded through an SFU using DTLS-SRTP. The SFU terminates the media security context and can process the audio. This is transport encryption, not end-to-end encryption. Hosts must describe this to members before joining.

Communities that require protection from the host need an MLS/DAVE-style end-to-end encryption design, including key membership, speaker authorization, moderation and recovery rules. The audio-only SFU slice must not advertise itself as E2EE.

## Scope

The first release supports one host, audio-only voice channels, an associated existing text channel and one isolated media service. It excludes camera, screen sharing, recording, direct peer-to-peer media and arbitrary client-selected SFUs or TURN servers.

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

The gateway sends it when the operator has set up both the SFU and the relay, and then it also runs the calls. It does not depend on whether the SFU answers now, neither at the start nor later. A client ends its call for good when the capability is gone, so a short restart of the SFU would otherwise throw everybody out. While the SFU is away, a `join` is `closed` as `unavailable`, and the client tries again. Without all three settings, or with a wrong TURN setting, the key is missing and the voice socket answers 404. With an `INTERCORD_SFU_SOCKET` that cannot be a path, the gateway does not start.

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
- A new transport always needs a fresh admission. A stale grant cannot authorize one. Resuming a signaling socket opens no transport.

The SFU receives only a short-lived audience-bound room grant. It never receives the member bearer, MongoDB URI, issuer key or host admission secret. It rejects a grant for another room, community, generation, seat or expiry.

## Signaling

The voice signaling endpoint is the WebSocket `/v1/communities/{id}/voice/live`. It is separate from `/v1/channels/{id}/live`. The existing channel socket remains content-free catalog invalidation and must not carry SDP, ICE, room controls or media secrets.

Each message is one JSON object in one WebSocket text frame. Two strict decoders check it: `apps/vencord/plugin/voiceSignal.ts` for the client and `Intercord.Gateway.VoiceSignal` for the gateway. `packages/protocol/voice-signal-vectors.json` holds the frames that both test suites run. The decoders check wire shape only. They do not admit a member, issue a lease or select an SFU. `Intercord.Gateway.VoiceSocket` is the gateway's side of the connection.

This section covers the client and the gateway. The protocol between the gateway and the SFU is separate.

### The connection

A call uses only this endpoint. The client's main process opens the socket with the member bearer in the `Authorization` header, never in the URL and never in a message. The gateway asks the worker about the bearer before it opens the socket, so a refusal is an HTTP status: 401, 403, or 503 if the worker cannot be reached. A host without voice answers 404. The first message is `join`. One connection carries one seat, so a second `join` is refused. A seat can outlive its connection for a short time, as [Resuming](#resuming) describes. The gateway also refuses every other message before it has sent `ready`. The client keeps mute changes until then, and closes the socket to give up a pending `join`.

A member has at most one voice seat in a community, in one channel. `takeover` in `join` says what may happen to an earlier seat:

- `true` only when the member clicked to join. The new seat replaces any earlier one, from any device and for any channel.
- `false` for every automatic retry. The new seat may replace only a seat of the same member session. If another session holds the seat, the `join` is refused as `replaced`. So two devices cannot keep taking the seat from each other.

The gateway first admits the new seat, then closes the old one at the SFU and tells its client `replaced`, and only then sends `ready`. If admission fails, the old seat stays. The old seat does not count towards `full`. In the same room, the others get one `set` with the new state and no `left`. If the new seat never sends an offer, they get `left` when it ends.

A seat belongs to a sign-in, not to one bearer. [Renewing the member session](host-membership-increment.md#session-renewal) changes the bearer and ends no call. Below, "the same member session" always means the same sign-in, and the gateway decides that from the bearer. The seat ends when the sign-in ends.

### Resuming

The signaling socket can drop while the audio still flows, because they use different connections. That must not end the call.

**The gateway holds the seat for 10 seconds** after it notices the lost socket, but never past the lease. The SFU seat, the slots and the audio stay as they are, and the others in the room see no change. It holds only a seat whose first `answer` it has sent. It holds nothing after `leave`, `closed`, a refused message or a passed limit. A kick or any other revocation ends a held seat at once, like any seat.

**The client keeps its audio and opens a new socket** with the current bearer. Its `join` has the `resume_token` of its last `ready` in `resume`, `takeover: false`, the same `channel_id` and `seat`, and the current `muted` and `deafened`. A `join` cannot both resume and take over. A held seat can resume only for the same sign-in, member, membership generation, room and kind of seat, with a live lease. A renewed bearer from that sign-in is eligible. The replaced bearer is eligible only during the worker's 30-second overlap. An unverified bearer must go through worker authentication before it can resume. A gateway's longer record of bearer replacement identifies the sign-in but does not authorize the bearer.

This also works while the old socket still looks open to the gateway, because the client often notices a dead socket first. The gateway moves the seat to the new socket in one step: the seat is never free in between, nobody is admitted twice, and the SFU seat stays as it is. It closes the old socket as `replaced`. Whatever still arrives from there, including its loss, no longer concerns the seat. A client that gets `replaced` never resumes or joins again by itself, so two windows with the same sign-in cannot take the seat from each other in turns.

**The token names the call.** The gateway makes it at random for each new seat, sends it in every `ready` of that seat and forgets it when the seat ends. Two windows can have the same sign-in, and without the token one of them could take the held seat of the other. It stays the same after a resume, because the `ready` that brings a new one can get lost like any other message. It is not a credential: the gateway reads it only after it has authenticated the bearer, and whoever has the bearer can take the seat anyway with `takeover`.

A resume never takes a seat that runs for another sign-in, membership generation, room or kind of seat, or for another call of the same sign-in. The gateway closes the requester as `replaced`, and the seat goes on. A seat whose first `answer` has not been sent cannot be resumed either. Once the hold or lease has expired, or if the gateway knows no seat, a resume is a fresh join and must pass admission.

| Answer to a resume | Meaning | What the client does |
| --- | --- | --- |
| `ready` with `resumed: true` | The seat goes on | Sends no offer, except as described below |
| `ready` with `resumed: false` | The seat was over, and this is a fresh admission | Drops the old connection and all slots, then sends a first offer as after any `join` |
| `closed` | Another call of the member holds the seat now (`replaced`), or the seat was over and the fresh admission was refused | As for any `closed` |
| The socket closes without `closed` | The gateway refused this attempt, but the seat may still run | As for a lost socket: tries again until its 10 seconds are over |

A refused attempt never ends a seat that still runs. If the new socket's `join` is malformed or the budget for resumes is used up, the gateway closes only that socket, without a `closed` message. The seat is not touched, and a held one keeps the rest of its 10 seconds. If the seat is already over, there is nothing to protect, so the gateway sends `closed` with `unavailable` for a used up budget and `protocol` for a malformed `join`.

After `resumed: true`:

- The first `participants` is the whole room. It replaces everything the client knew, and the client silences every slot that it does not name. `speaking` follows, also when its list is empty.
- The gateway passes the flags of the `join` to the SFU, and tells the others only if one has changed.
- An offer without an answer is forgotten. If the client's last offer had no answer, it must send another one on the same peer connection. Otherwise a lost answer would leave the call without media.
- The first `offer` may follow at once, for example to restart ICE after a change of network. After that the usual gap applies.

When the 10 seconds are over, the others get `left`. Joining again later makes a new seat, perhaps in another slot. The SFU also ends a seat after about 15 seconds without a packet from the client. A client that had lost its whole network can therefore resume the socket and then get `closed` with `unavailable`.

**Pings.** Both sides send a WebSocket ping every 10 seconds and close the socket when no frame of any kind has arrived for 15 seconds. These are protocol frames, not messages. They have no `seq` and count towards no limit.

### Every message

| Field | Rule |
| --- | --- |
| `version` | `1`. Version 1 is audio only |
| `seq` | `1` for the first message from a sender on a connection, then exactly one more each time. The two directions count separately |
| `type` | One of the types below. Each belongs to one sender, except `candidate` |

A decoder takes the expected sender and `seq`. It refuses unknown, missing or duplicate fields at any depth, a message from the wrong side, another version, any other `seq`, invalid UTF-8, unpaired surrogates, and integers written as `1.0` or `1e0`. The receiver closes the connection after the first refused message.

Video needs a new version, which a host advertises under its own capability key. Later versions use the same endpoint, because each message carries its version. All messages on one connection have the version of its `join`. A version 1 decoder never has to skip a field it does not know.

### Version 2: camera and screen

A host with voice advertises it beside `voiceChat`, and version 1 stays as it is:

```json
{
  "voiceChatV2": {
    "version": 2,
    "transport": "sfu",
    "encryption": "dtls-srtp",
    "camera": true,
    "screen": true
  }
}
```

Clients take exactly this value. Any other one, or none, means sound only. The first message of a connection decides its version, and a later message of the other one ends it as `protocol`. Each client in a call gets the messages of its own version, so old and new ones can share a room.

A camera or a screen never shares the connection of the voice call. Each one that a member sends and each one that a member watches has its own signaling connection, seat, grant and peer connection. So nothing about a picture can change the sound, and stopping one is closing its seat.

Both decoders read version 2 with the same rules as version 1, apart from three messages. `packages/protocol/voice-signal-v2-vectors.json` holds the frames for them.

- **`join` for a picture** has exactly `channel_id`, `source`, `seat`, `takeover` and `resume`. `source` is `camera` or `screen`, and `seat` is `send` or `watch`. The `join` for voice keeps its fields, and it has no `source`.
- **`participants`** has two more fields for each member, `camera` and `screen`, both true or false. They say who shows one now. In one message at most one member has `camera` and at most one has `screen`.
- **`closed`** has one more reason, `lost`. Only a viewer gets it.

After the `join` of a picture only `offer`, `candidate`, `renew`, `leave`, `ready`, `answer` and `closed` have a meaning. The decoders cannot know which `join` came before, so the socket refuses the others as `protocol`. The picture has no `participants`: who shows one is said in the call.

The rules for the seats:

- **Rights.** Watching needs `VIEW_CHANNEL | CONNECT`. Sending needs `STREAM` as well, which Discord calls Video, but not `SPEAK`. A member who is timed out can do neither. The worker decides both with the same `voice_admit` and `voice_review` as for voice.
- **One camera and one screen in a room,** also of the same person. A second one is `full`.
- **One seat for each source and direction** for a member. Asking again replaces the earlier one.
- **A picture depends on the voice seat** of the same sign-in and membership in the same channel. Without one there is no seat. When it ends, for whatever reason, the member's pictures end in the same step and with the same reason. Replacing the voice seat ends them too.
- **Watching depends on the sender's seat.** When the picture ends, the seats of its viewers end as `leave` if it was stopped, and as `lost` if only its own connection was. Everything else is `leave` too, also the end of the sender's call, because their client then closes the camera for good. A `join` that comes too late for the call gets `leave`, and one that comes too late for the picture gets what its viewers got within the last 45 seconds, otherwise `leave`. Whoever shows a picture next is a new choice for them, so nobody gets a picture that they did not ask for.

### Stages

A stage is a channel of its own type in which only some people are heard. It uses the same sockets, seats, grants and voice service as a voice channel. A host that offers them has, beside `voiceChat`:

```json
{ "stageChannels": { "version": 1 } }
```

It is there only with voice on, and after the operator has run the worker's [upgrade step `stages`](../services/storage-mongo/README.md#upgrading-an-existing-community). Camera and screen do not exist in a stage.

**Everybody joins as `listen`,** also moderators, and so does every automatic return. In a stage the worker knows no `publish`. To be heard, a member needs a permission that the gateway keeps in its memory, and it has two sources:

- **An accepted invitation.** A moderator invites, and the member accepts. At that moment the worker checks both: whoever invited must still have the right, and the member must still be allowed to listen.
- **One's own right,** `MUTE_MEMBERS` in this channel.

| Step | Request | Needs, besides `VIEW_CHANNEL` and `CONNECT` |
| --- | --- | --- |
| Raise a hand | `@me`, `request_to_speak_timestamp` with a time | `REQUEST_TO_SPEAK` |
| Take it back | `@me`, `request_to_speak_timestamp: null` | nothing |
| Accept, or speak by right | `@me`, `suppress: false` | the invitation, or `MUTE_MEMBERS` |
| Decline, or go back to the audience | `@me`, `suppress: true` | nothing |
| Invite | `{user}`, `suppress: false` | `MUTE_MEMBERS` and a seat in the stage |
| Dismiss, withdraw, or send back to the audience | `{user}`, `suppress: true` | `MUTE_MEMBERS` |

These are Discord's own [voice state routes](https://docs.discord.com/developers/resources/voice), `PATCH /api/v10/guilds/{guild}/voice-states/@me` and `/{user}`, with Discord's numbers. Each body also has the `channel_id`. The member must be in this stage, with the same sign-in that asks. The answer is 204. It is 403 without the right or the invitation, 404 with code 10065 if somebody is not in this stage, 409 if sixteen people speak already, and 429 after twenty steps at once. The time of a hand says nothing: the order is that in which the host hears of them.

**A permission** counts for the sign-in that accepted, for 15 seconds, and for one seat: the member's next `join` with `publish` and `takeover: true`. It then lives as long as that seat, also over a resume, and no longer. Until that `join` it ends if the member leaves, joins otherwise, signs out or loses their place, but not if only the connection of the audience is lost, because the client closes it to change seats. An invitation lasts 60 seconds. It ends with the seat of the invited member, and when whoever invited has no seat in the stage any more. A change of rights while the worker answers makes that answer worthless.

**Sent back to the audience.** The gateway first forgets the permission, then ends the seat, and then waits for the voice service to confirm that its sound has stopped. Only then it answers 204, so no sound of the member leaves the host after that answer, whatever their app does. What the listeners' apps have received before fades within half a second. Without a confirmation within two seconds the answer is `{"voice": "closing"}`, and the last grant ends within a minute. The member's client gets `closed` with `authority`. It closes the microphone first and joins again as `listen` within half a second, without a click. In between it hears nothing.

**What else ends a seat that speaks.** Everything that ends a seat in a voice channel. A review asks for the right by which somebody speaks, so a moderator who loses `MUTE_MEMBERS` goes back to the audience, and those whom they invited before speak on. Discord does not document this case.

**The message `stage`** goes only to clients in a stage, so a client from before stages never gets it. `hands` are the members who want to speak, in their order, and `invited` those who have not answered yet. Each has at most 64 members, nobody is in both, and everybody in the stage may know them. The first one follows the first `participants` and each resume. Who speaks is in `participants`: a member with a `slot`.

After a restart of the gateway nobody has a hand, an invitation or a permission. Everybody comes back as audience with a closed microphone.

### From the client

| Type | Fields | Meaning |
| --- | --- | --- |
| `join` | `channel_id`, `seat` (`listen` or `publish`), `muted`, `deafened`, `takeover`, `resume` | Ask for one seat, or for the held one, and give its state. `resume` is `false` or a `resume_token` |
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
| `ready` | `expires_in_ms`, `resumed`, `resume_token`, `turn` | The seat is admitted or resumed, or its lease was renewed. It goes only to the connection that holds the seat |
| `answer` | `sdp` | The answer to the last offer |
| `candidate` | as above | One ICE candidate of the SFU. The answer already has the SFU's only address, so the gateway does not need to send this |
| `participants` | `set`, `left` | Who is in the room |
| `speaking` | `members` | Everyone speaking now, at most 16 member IDs. It replaces the previous list and comes from media the SFU observed |
| `stage` | `hands`, `invited` | Only in a [stage](#stages): who wants to speak, and who is invited |
| `closed` | `reason` | The seat has ended. The last message |

`expires_in_ms` is the time left on the lease, at most 60000. It is a duration so that a wrong client clock does not matter.

`resumed` is `false` when the seat is new and needs a first offer. It is `true` when the seat goes on, so also after every renewal.

`resume_token` is 32 random bytes as unpadded base64url. The client keeps the newest one in memory and sends it only to [resume](#resuming).

`turn` has `urls`, `username`, `credential` and its own `expires_in_ms`. The credentials last at most five minutes and never longer than the lease in the same message. With today's leases that is at most 60000. There are one to four different URLs in the exact form `turn:host:port?transport=udp`, `turn:host:port?transport=tcp` or `turns:host:port?transport=tcp`, where the host is a lowercase DNS name or an IPv4 address. The username is the ten-digit Unix expiry time, a colon and a random label. The label must not contain or be derived from the member, session, lease or seat ID. Each renewal and each resumed seat brings new credentials, which the client uses for its next ICE restart.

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
| `session` | The member signed out, the sign-in ended, or a lease renewal got 401 | Ask the member to sign in |
| `denied` | Admission or renewal found no permission | Wait for the member |
| `expired` | The lease ran out | Retry with a growing delay |
| `authority` | A kick, timeout, or change of roles, channels or owner, or someone leaving the community, also when it happens during a `join` (409) | Retry once |
| `full` | The room has no free place, or the SFU refused with `limit` | Wait for the member |
| `replaced` | The member joined again elsewhere, an automatic retry or a resume found another call of the member, or a newer socket resumed this seat | Wait for the member |
| `unavailable` | The worker could not be reached during a `join`, too many admissions were waiting (429), the member joined too often, the SFU refused for another reason, or the SFU, its connection to this client or the TURN service was lost | Retry with a growing delay |
| `protocol` | The gateway refused a message or a limit was passed, or the SFU refused with `offer` | Wait for the member. The same offer would fail again |

Every end stops capture and closes the peer connection before anything else. A lost socket is not an end as long as the seat can be resumed. "Wait for the member" means that only a new action by the member joins again.

The gateway uses the reason in this table, not the one in the lease event. A lease that ends together with its member session gives an `expired` event, and a renewal with 401 gives a `denied` event. The client gets `session` for both.

- **After `leave`:** the client retries nothing, whatever arrives afterwards and also if the socket just drops.
- **A gateway message the client refuses:** the client closes the socket and acts as for `protocol`.
- **No answer in time:** if `ready` takes longer than 10 seconds after `join`, or `answer` longer than 10 seconds after `offer`, the client closes the socket and acts as for a lost socket.
- **Lease countdown:** the client counts down `expires_in_ms` from the moment `ready` arrives. At zero it ends the call itself and acts as for `expired`. It does not wait for the gateway.
- **Lost capability:** if the community no longer advertises `voiceChat`, the client sends `leave` and ends the call.
- **Lost socket:** if it drops without `closed`, the client resumes the seat. It tries after a random time up to 0.5 seconds, then after about 0.3, 1.2 and 2.7 seconds, each time from half to one and a half times as long. If it has no `ready` 10 seconds after the loss, or never had an `answer`, it ends the call and acts as for `unavailable`. If the upgrade itself is refused, 401 counts as `session`, 403 as `denied`, 404 as a host that no longer has voice, and anything else as a lost socket.
- **Retry with a growing delay:** send a new `join` with `takeover: false` and `resume: false`. The microphone stays closed until the gateway has sent `ready`. Wait 2, 4, 8 and then 10 seconds, each time from half to one and a half times as long, so that a restart does not bring everybody back in the same second. Stop five minutes after the first loss and ask the member. Time in which the computer slept counts, also if it fell asleep in the call: a call whose last `ready` is more than five minutes old is over.
- **Retry once:** the same `join`, also with the microphone closed until `ready`. Wait a random time between 0.5 and 3 seconds, because every seat in the community may have ended at once. A second `authority` waits for the member.
- **Reset:** the five minutes and the one try start again when a seat has been ready for 60 seconds, or when the member joins by hand.

The desktop client has one call for each window. Its main process (`voiceBridge.ts`, `voiceTransport.ts`) opens the socket and decodes the messages in both directions. It sends on only what belongs to the room and seat that the member chose, and refuses every candidate that is not a relay's or that names the member's own address, also in an offer. It does not read the rest of a description, because Chromium puts no other address there when it gathers only relay candidates. It also looks up each TURN name of a `ready` before the page gets it, with the same rule as for its own connections: every address must be public. In `turn:` URLs the page gets the first address of each family instead of the name, and a `turns:` URL keeps the name for its certificate. A lookup may take three seconds. If nothing is left, that counts as a lost socket. During a call the last checked addresses stay in use if a later lookup fails. Leaving and `closed` never wait for a lookup. The page gets the signaling of its own call, because Chromium needs the descriptions and the TURN credentials, and never the bearer. The call belongs to the member's sign-in, as in Discord: it goes on while the member looks at another community or a Discord server. It ends when the member starts another call, signs out, leaves, removes the community, changes the Discord account, reloads or closes Discord.

**On screen.** A click on a voice channel joins it. A panel above Discord's account section shows the channel, the state, mute, deafen and disconnect, whatever server is open, and says that the host can hear the call. After a call it says why it ended, also that the member was kicked or banned. While a call that the member was in comes back by itself, it says "Reconnecting" during all tries, and that the microphone is closed until then. No call starts while the panel is not on screen, for example after a Discord update that moves its place, and a running one ends after two seconds without it. Joining a call in Discord ends this one, and a running call in Discord blocks joining. Muting or deafening in Discord mutes this call too, and whoever is muted there or uses push to talk joins muted. Only the panel and the channel's view unmute. The people stand below the channel of the member's own call only, because the host names nobody to a member who is not in the room.

**Cameras and screens.** In Vesktop the panel and the channel's view have two more buttons. A click on the first opens the camera that the member chose in Discord, and a click on the second opens Vesktop's own picker. Only then does the app ask the host for a seat, so cancelling the picker leaves nothing behind. Stopping ends the track at once, then says `leave`, and closes the connection half a second later, so that the viewers do not hear that it was lost. If the chosen camera is not there, or the app cannot tell which one was chosen, no camera opens, and the panel says so. Only a member who never chose one gets the default one. Every open track and every open question to the system or the picker is in one register, and whatever ends the picture, the call or the sign-in also ends a track that arrives later. Discord's desktop app offers no buttons, because it refuses the screen and its camera has not been checked. Members there can watch.

The list of people says who shows a camera or screen, and the channel's view has a tile for each with a button to watch it. If the host says that a picture was `lost`, a viewer gets it back by itself when the same member shows the same kind again within 45 seconds. After a picture that was stopped they click again, because the next one may show something else. A sender whose picture was lost tries for 30 seconds with the track that is still open. If the host closes it for any other reason, the track ends at once.

A camera has at most 640 × 360 and 400 kbit/s, and a screen 1280 × 720, 1 Mbit/s and 15 frames a second. A screen keeps its size and gives up frames when the line is slow, because text must stay readable. In the channel's view the member can choose the lower quality for each, before or during a share: 320 × 180 and 150 kbit/s for a camera, 854 × 480 and 400 kbit/s for a screen. The picture goes on, and nobody is asked again. The choice stays until Discord is reloaded. The app sets this after Vesktop's picker, whose default is the opposite. A window that stands still reaches a late viewer at once, which is measured on Linux only. To save relays, a picture uses only the TURN address that carries the sound of the call.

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

When the host offers both UDP and TCP or TLS TURN, the client gathers before sending the offer. It sends as soon as a UDP relay candidate is available or gathering finishes, with a two-second cap for TCP fallback. This gives UDP allocation time to retry before Chromium can select TCP and stop gathering.

The client sets `iceTransportPolicy` to `relay`, so it offers only relay candidates. A modified client can change that, so nothing depends on it. The SFU uses only the private address of the relay as a remote address. It ignores every candidate inside the SDP, gets none from `candidate` messages, and never sends to another address. Network isolation is what enforces the rule: the SFU has a private address that only the relay can reach.

### Rate limits

The voice socket must enforce these. The decoders cannot, because they see one message at a time.

| Limit | Gateway | Client |
| --- | --- | --- |
| First `join` | Within 5 seconds of the upgrade | Sends it at once |
| All `join` messages of one member in one community | A budget of 10, refilled by one every 6 seconds. Refused ones count too | |
| All `join` messages of one member in one community that resume | A separate budget of 10, refilled by one every 6 seconds | |
| Both kinds of `join` for cameras and screens | Two more budgets like these, so that pictures cannot keep a member from a call | |
| First `offer` | Within 10 seconds of the first `ready`, unless it says `resumed: true` | After a click, opens the microphone before `join`. For an automatic retry, only after `ready` |
| All messages | A budget of 100, refilled by 10 each second | Stays well below it |
| `renew` | At least 10 seconds apart | Renews when half the lease is left, but never within 15 seconds of its last `renew`, answered or not |
| `offer` | At least 5 seconds apart, and not before the last answer. The first one after a resume is free | Waits 6 seconds |
| `candidate` | At most 32 after each offer | Stops at 32 |
| `participants` and `speaking` | At most one of each every 250 ms for each connection | |

Passing a limit closes the seat as `protocol`, except for the budgets of `join` messages. Too many fresh joins give `unavailable`. Too many resumes close only the new socket while the seat still runs, as [Resuming](#resuming) describes. The client waits longer than the gateway requires, so that network delay does not cause this.

The gateway merges updates that come faster. A merged `participants` has only the last state of each member, in `set` or in `left`. `speaking` has only the newest list. For a slow connection the gateway holds at most one waiting update of each kind. It closes the connection when an update has waited for 2 seconds. That is a lost socket, so the client can resume.

The SFU takes the offers of all members over one connection. At most 8 are there at a time, and the others wait in the gateway in their order.

Pings and pongs have a budget of their own, with the same numbers as the messages. A member who opens sockets too often, counted together with the channel sockets, gets the close code 4008.

### Size limits

| Limit | Bytes | Reason |
| --- | --- | --- |
| Description | 30208 | 4096 for the session part and 1536 for each of the 17 sections |
| Candidate | 4096 | Must not contain `://` |
| `sdp_mid` | 256 | |
| Whole message | 61440 | Twice the description limit, because JSON escaping at most doubles it, and 1024 for the other fields |

The voice socket must refuse larger input before it reaches the decoder. In Bandit this takes three upgrade options: `max_frame_size: 61_448`, `max_fragmented_message_size: 61_440` and `compress: false`. The first one counts the 8-byte frame header, so 61440 there would refuse a valid message. It checks single frames only. Without the second one, a message split into fragments could reach 8 MB. Larger input closes the socket with code 1009 and without a `closed` message, and ends the seat.

Desktop Chrome 159 made offers of 16.5 KB with one bundled transport and 18.6 KB without. Each receive slot took about 940 bytes. These offers had one local candidate for each transport. Relay candidates and later header extensions use the remaining room. The old limit of 16384 bytes was too small for 16 slots.

The decoders do not read the SDP. The SFU must still check that it has only these audio sections.

Voice channels are now accepted by the durable role aggregate and projected with separate `canConnect` and `canSpeak` capabilities. The client offers to join only where both the host's capability and `canConnect` allow it.

Both admission and renewal send the worker one `voice_admit` command. It checks the exact active membership generation, timeout, channel kind, visibility and permission bits in one transaction and answers with that generation. The gateway never combines two worker replies. Each lease is bound to the sign-in, through all its bearers, and to the community, member generation, channel and requested seat. It expires after one minute, or with the member session if that is sooner. A renewal that finds another member or generation ends the lease.

The gateway uses a lease to sign a short-lived Ed25519 room grant addressed to `intercord-sfu`. The grant expires with its lease and contains no member bearer, session digest, lease token or host admission secret.

### Room grant

A grant is `icvg2.<payload>.<signature>`. The payload is unpadded base64url of one JSON object with sorted keys and no whitespace. The Ed25519 signature, also unpadded base64url, covers the ASCII bytes `icvg2.<payload>`, not the decoded JSON. The payload has exactly these claims, and the verifier rejects any other set, an empty origin or community, and any payload that does not encode back to the same bytes, such as one with a duplicate key. The earlier `icvg1` format had no generation, session or seat ID and is no longer accepted.

| Claim | Meaning |
| --- | --- |
| `version`, `audience` | `2` and `intercord-sfu` |
| `origin`, `community`, `channel_id`, `seat` | The one room and the `listen` or `publish` seat |
| `member`, `generation` | The host-local member ID and the exact membership generation the worker authorized |
| `session` | A keyed digest that is the same for every seat of one sign-in, also after its bearer was replaced. It is derived from the host admission key, so it reveals neither the bearer nor its digest, and the gateway accepts it nowhere |
| `seat_id` | A random 128-bit ID for the lease. It stays the same when the lease is renewed |
| `issued_at`, `expires_at` | Unix milliseconds, at most one minute apart |

**A camera or screen** has a grant `icvg3.<payload>.<signature>`. Its rules are the same, with three differences: `version` is `3`, there is a thirteenth claim `source` with `camera` or `screen`, and `seat` is `send` or `watch`. The signature covers the prefix, so a grant of one kind is never valid as the other.

The SFU must check more than the signature.

- `origin`, `community` and `channel_id` must match the room the client is joining, and `seat` must cover what it wants to do.
- `issued_at` must not be in the future and `expires_at` must not have passed. There is no allowance for clock differences: the first release runs the SFU on the same host as the gateway, so both read the same clock.
- The SFU closes the transport at `expires_at` unless a later grant for the same seat has extended it.
- It accepts no grant until it holds a live cancellation subscription, described below.

An SFU opens at most one transport per `seat_id`. A later grant with the same ID can only extend that transport. A reconnect needs a fresh admission, which has a new ID. A seat can last much longer than one member session, as long as its lease is renewed. The SFU remembers an ID for 15 minutes after its seat has ended. No grant lasts longer than one minute and the gateway signs none for an ended seat, so an ID cannot be opened twice.

The gateway derives the signing seed from the host admission key with a separate HMAC domain for each origin and community, so the admission key itself never signs a grant. An SFU pins the matching `Intercord.Gateway.VoiceGrant.public_key/1` value. Replacing the admission key also replaces this key.

### Cancellation

A signed grant cannot be recalled, so the SFU must be told which seats have ended. `Intercord.Gateway.VoiceLeases.subscribe/1` is the interface for that connection. It returns the seat IDs that are live now and then sends one event for each cancellation.

| Cause | Event |
| --- | --- |
| Leaving the voice channel | That seat, reason `leave` |
| A new seat of the same member | The earlier seat, reason `replaced` |
| Logout | Every seat of the session, reason `session` |
| Denied renewal, a refused message, a passed limit, or a client that did not come back | That seat, reason `leave` |
| Lease or session expiry | That seat, reason `expired`, sent when it expires |
| Kick, ban or timeout | That member's seat at once, reason `authority` |
| The same, a change of roles, channels or owner, or a member leaving the community | Seats that fail the authority review, reason `authority` |

Each event lists the ended seat IDs with their last expiry. No grant for a listed seat outlives that expiry, so the SFU refuses the ID until then even if the grant has not been presented yet. A community event also ends any seat the SFU holds that is not listed. The event is queued for the subscriber before the gateway answers the request that caused it.

The snapshot rule applies to every subscription, including the first: the SFU refuses any grant whose `issued_at` is at or before the snapshot's `at` and whose seat is not in the snapshot. The gateway reads `at` together with the seats, so a grant that was issued and cancelled before the subscription is always refused.

If the lease process restarts, every seat has ended. The subscriber sees the process stop, closes all seats and subscribes again. An SFU that loses its link to the gateway cannot hear cancellations. It opens no new seat, and after 10 seconds it closes every seat that the gateway has not named in the `keep` list of a new connection. See the [SFU protocol](sfu-protocol.md#starting-a-connection).

A committed kick, ban, departure, timeout or permission change triggers a worker review when voice is enabled. A review rechecks the seats in MongoDB, ends those refused, and at its deadline those still unchecked, and keeps confirmed seats. A text-only channel change skips the review. An unclear commit ends the community's leases.

**A saved change is a success.** Whoever made it does not wait for the review, and a slow worker does not turn it into a 503. Before the answer, the lease process has dropped every admission under way and marked each seat that the change concerns. It ends a marked seat itself when its five seconds are over, so nothing else has to survive for that: neither the request, nor the process that asks the worker. An answer does not count for a change that was saved after the question.

**A kick, ban or timeout ends the member's seat before the review,** because it takes every right. A seat of a later membership stays. A repeated request can be older than the member's return, so it ends no seat by itself and leaves that to the review.

Then the answer waits up to two seconds until the SFU has confirmed the end of the audio. Without that confirmation it is a success too, and the gateway goes on closing the seat. A client that sends the header `intercord-voice: 1` with the request then finds `"voice": "closing"` in the answer. Without the header there is no such field, because earlier clients refuse an answer with a field that they do not know. Nothing waits if the member had no seat within the last minute, if voice is off, or for any other change. So the field, and a slow answer, tell a moderator that the member was in some call within the last minute, perhaps in a channel that the moderator cannot see. They name no channel.

The field is missing in two cases although the SFU has confirmed nothing. The gateway has had no connection to the SFU for more than 10 seconds, after which a working SFU has ended the seats itself. Or the gateway has just restarted and does not know who had a seat. If the SFU process hangs meanwhile, it can still have the seat until the next connect or the end of the grant.

The gateway tracks a change only when it sends a validated worker request. Reviews fence older admission and renewal answers while other requests proceed. Each community allows one voice seat per member and at most 256 live voice seats, a room 64 with at most 16 publishers. Camera and screen have another 256, so they take no place from voice. A new seat replaces the member's earlier one in the step that records its lease, so a refused admission ends nothing. Reviews check up to 64 seats per batch. A batch without an answer is asked about again, after the others, until five seconds are over, and only then do its seats end.

Run a single authority gateway per community. With two gateways, the other gateway learns a right was lost at the seat's next renewal. A grant expires within 60 seconds of the start of its authorization, including when a worker answer is delayed. After a worker disconnect, the gateway ends its leases and waits 95 seconds before taking new voice decisions. The same wait applies at startup and covers the worker budget, MongoDB's default transaction lifetime and its cleanup interval.

This is why a slow or dead lease process cannot keep a seat open after rights were taken away:

- **Slow:** after a committed change the cancellation stays queued, and the answer waits at most two seconds for it. A kick then says that the call is still being closed. Other requests fail with 503. A seat can stay open until its last grant expires.
- **Dead:** leases and pending admissions exist only in the memory of that process. It starts again without any. The gateway then refuses every older lease, and an admission that was still waiting for the worker gets 409. The SFU must close every seat when it sees the process stop, as described above. An SFU that misses this still closes each seat when its last grant expires, within 60 seconds.

An admission reserves its place before the worker is asked. A revocation that happens before the lease is recorded removes the reservation, and the request fails with 409. The place is given back as soon as the worker refuses. One session can wait for four admissions and the gateway for 256. Any more get 429.

These parts are still open:

- Voice is off unless the operator has set `INTERCORD_SFU_SOCKET` and both [TURN settings](voice-turn.md#gateway-settings). Only then does the host advertise `voiceChat`.
- A worker can commit a change after the gateway's five-second limit, when the seats were already ended. While such a change is open, a worker that knows deadlines gives and renews no seat, or for 90 seconds if it never learns the result. A seat can still slip in through a second worker, after a worker restart, or if MongoDB is stuck for longer than that. It is then noticed only at its next renewal, within one minute.
- A change made without this gateway, such as by a second gateway or directly in the database, is noticed at the next renewal, within one minute.

## Failure and recovery

The client treats a denied admission, expired lease, revoked session, removed channel or lost SFU seat as a closed room. It stops local capture, closes the peer connection and requires fresh admission after reconnect. It never falls back to direct peer-to-peer media. A lost signaling socket alone does not close the room while the gateway holds the seat.

An SFU restart invalidates its in-memory seats. Clients reconnect through the gateway, which admits them again and signs new grants. Durable membership and role state remain the authority.

**A restart of the gateway or its worker ends every seat, and the calls come back by themselves.** The member stays signed in, because the host stores sign-ins. The SFU closes the old seats as soon as the gateway is back, or 10 seconds after it lost it. The client closes its microphone, tries again as for `unavailable`, and is back in the same room with a new seat and a new grant within about 20 seconds after the host gives seats again. Mute and deafen stay as they were. The member's click counts for this one call only: after leaving, signing out, a call in Discord, another room, a reload of the app or five minutes, nothing comes back without a new click. A try never takes the seat of another device. Who was kicked, banned or timed out meanwhile, or lost the right to the channel, gets that answer on the next try.

**Why the host gives no seat for 95 seconds after a start.** The gateway ends a seat when a right is lost, and it knows that only from its own requests. If the worker died while it saved a kick, nobody knows whether MongoDB still has that change open. A seat given before the change lands would go on beside it until its next renewal. An unfinished transaction lives for up to 60 seconds and MongoDB looks for old ones every 30, and the worker may have worked on it for 5. So after 95 seconds it is saved or gone. Old seats are no reason to wait, because the SFU ends them before it takes a new one. A shorter wait needs a worker that can prove at its start that no earlier change is open.

## Acceptance boundary

Before calling the voice milestone implemented, the project must run a real media acceptance harness with two networks and forced relay. It must cover audio join, mute, deafen, speaking indicators, reconnect, SFU restart, lease expiry, concurrent revocation and denial after role or channel permission removal. Unit tests and mocked WebSockets cannot establish this milestone. Push-to-talk is not part of it: the app has no such control yet, and whoever uses push to talk in Discord joins muted.
