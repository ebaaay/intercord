# Individual membership on one host

**[Milestone 6](compatibility-roadmap.md#priority-order) proposal.** Two people should be able to join one community, post as distinct members and sign out independently.

## Current code

[Discovery](../apps/vencord/plugin/discover.ts) checks the community ID against operator metadata. A [pin](../apps/vencord/plugin/index.tsx) saves an address. The invite action copies that address without granting access. [Gateway routes](../services/elixir/gateway/lib/gateway/router.ex) serve public history and optional [Lab guest writes](../services/elixir/gateway/lib/gateway/lab_store.ex).

The default demo gateway does not advertise membership or expose membership routes. An [opt-in Phoenix profile](../services/elixir/gateway/lib/gateway/member_config.ex) exposes [membership v1 and its routes](../services/elixir/gateway/lib/gateway/member_gateway.ex) for one community through a [private MongoDB worker](../services/storage-mongo/README.md). It names the issuer it trusts in the `signIn` metadata. Ordinary desktop builds [sign in through one pinned service](../apps/vencord/README.md#member-sign-in) and have none until its address is chosen. They never configure the [test issuer](../apps/vencord/plugin/identityLab.ts). A separately configured desktop test build provides [test consent, explicit direct Join and device sign-out](../apps/vencord/plugin/Membership.tsx).

The [optional Linux desktop restart test](../services/storage-mongo/README.md#optional-linux-desktop-restart-test) uses synthetic identities and Node desktop adapters over loopback HTTPS to exercise Phoenix and its MongoDB worker. It does not exercise a packaged desktop client or live Discord OAuth. The following components and tests model admission and session behavior separately:

- [MembershipAdmission](../services/elixir/gateway/lib/gateway/membership_admission.ex) assumes a trusted caller has verified identity and eligibility for the exact operator and community. `recover` reads membership without joining. `admit` permits direct joins by policy or redeems a limited-use, expiring invite in the same operation that records membership. An invalid invite never falls back to direct admission. An exact retry returns the active result without spending another use. `leave` changes the revision so a delayed retry cannot rejoin the member. The same in-memory process owns memberships, invites and sessions. Restarting loses all three.
- [HostSessions](../services/elixir/gateway/lib/gateway/host_sessions.ex) asks that process to issue a session for a verified host-local member ID and the expected active revision. The owner checks the revision and stores the token digest in one operation. Every use checks scope, expiry and current membership. Revoking one device leaves the others signed in. Leaving by live session or verified identity ends the membership and all its sessions in that community.
- [IdentityResume](../services/elixir/gateway/lib/gateway/identity_resume.ex) can issue a new session only for an active member. It never joins or redeems an invite. Trusted callbacks must verify and consume a single-use proof for the approved operator and community, then map the issuer and subject to an eligible host member. A consumed proof stays spent if a later step fails. Issuance rechecks proof expiry and the membership revision.
- The [desktop coordinator](../apps/vencord/plugin/hostSessionCoordinator.ts) requires an independently verified host member ID. The local Discord account cannot establish it. Each [approval](../apps/vencord/plugin/hostConsent.ts) permits one local exchange, which receives only the operator origin and community ID. The result must match that destination and member.

Starting another attempt clears the previous [local session](../apps/vencord/plugin/hostSessions.ts), even for the same member. Cancellation or failure cannot restore it. Canceling a prompt after success leaves the new session intact. Report every change of account, domain, operator, community or member through `observe`, including logout. Switching away and back invalidates pending approvals and installed sessions. Local `logout()` does not contact the host.

The [gateway handoff](../services/elixir/gateway/test/identity_handoff_test.exs) and [desktop coordinator](../apps/vencord/test/hostSessionCoordinator.test.mjs) tests model the same exchange separately. The host reports 899,959 ms remaining. Desktop subtracts the full 120 ms round trip, leaving at most 899,839 ms. It rounds elapsed time up and stops accepting the session at the earlier of its wall-clock and monotonic deadlines.

The [lifecycle](../services/elixir/gateway/test/host_sessions_test.exs), [resume](../services/elixir/gateway/test/identity_resume_test.exs), [consent](../apps/vencord/test/hostConsent.test.mjs) and [session](../apps/vencord/test/hostSessions.test.mjs) tests do not exercise live sign-in or message authorization.

## Proposed desktop join flow

1. **Check the destination.** Require a supported membership capability. For `games.example/retro`, use [anonymous discovery](server-design.md#joining-by-name) and check whether direct admission is open. An invite can instead name an unlisted community. Verify the operator and invited ID without listing the community publicly. Keep the expiring secret in the link fragment until redemption, out of pins, logs and referrers.
2. **Ask for consent.** Show the community name, canonical domain, exact HTTPS operator origin and immutable community ID. Explain what profile data the operator receives and that it can read ordinary messages. Canceling consumes no invite. A changed origin or ID requires new consent.
3. **Verify identity, then decide admission.** Only the [proposed login service](discord-backend.md#proposed-first-release) handles Discord OAuth credentials. The host verifies the issuer and expiry of a single-use assertion for this operator and community, then checks bans and join policy. Submit the invite in a request body after consent. Commit redemption and membership together. If confirmation is lost, use fresh proof to recover the same membership without spending another invite use.
4. **Issue a host session.** Establish the expected host member before resuming. Keep credentials in the native process. The host enforces expiry independently of the client's local deadline.

For v1 and v10, the host derives authorship from the session and checks current membership and permissions on every action. Scope send retries by community, channel, author and nonce. Never retry as Lab guest. Keep the public live feed anonymous and [Vencord Web](../apps/vencord/README.md#desktop-and-web-access) read-only on its configured host.

## Proposed desktop states

These are UI requirements, not a guarantee of what the current test build displays. An unsuccessful local check alone cannot tell the client whether the host revoked a session.

| Event | Display and behavior |
| --- | --- |
| Resume requested | **Sign in to {community}?** Show the member and destination. Offer **Continue** and **Cancel**. Before starting a replacement, warn **Starting over disconnects this device.** |
| Approved | **Signing in...** Show **Signed in as {member}** only after installing the matching result. |
| Canceled or replaced | Dismiss the old prompt. Ignore late replies, including errors. Never restore the old session. |
| Failed exchange | **Couldn't sign in. Try again.** Do not automatically join or retry. |
| Known local expiry | **Session expired. Sign in again.** Membership can still be active. |
| Local logout or uncertain host outcome | **Disconnected on this device.** If departure was requested, add **Couldn't confirm you left {community}.** |
| Host confirms revocation | **Signed out on this device.** Membership and other devices are unaffected. |
| Host confirms departure | **You left {community}.** End membership and all sessions there. Preserve past authorship. Rejoining requires fresh admission. |

Stop member-only updates and replay on loss of access. Ask **Leave {community}?** before requesting departure. **Unpin** removes the bookmark without leaving.

## Session renewal

A session lasts 15 minutes. Without renewal the person would have to sign in through the browser again each time. This section is the contract between client, gateway and worker.

**Words.** The *bearer* is 32 random bytes as 43 characters of unpadded base64url. Its *digest* is the lowercase hex SHA-256 of those 43 characters. A *sign-in* starts with one accepted identity proof and may use several bearers, one after the other. Gateway and worker know digests only, never a bearer. The worker [stores them](#what-the-host-stores), so a sign-in outlives a restart of the host.

### Request

```http
POST /v1/communities/{id}/membership/session/renew
Authorization: Bearer {current bearer}
Content-Type: application/json

{"next":"{digest of the next bearer}"}
```

The client creates the next bearer itself and sends only its digest. The answer is the session's metadata, as after signing in, without a credential:

```json
{"metadata":{"origin":"https://host.example","community_id":"...","member_id":"m_...","remaining_ms":900000}}
```

The host never sends a renewed bearer, so a lost answer loses nothing: the client already has it and repeats the request with the same `next`.

### Rules

1. **Who.** The bearer must belong to a live sign-in. The worker checks in one transaction, as for every command, that the member is still active in the same generation with the same Discord account. A timeout does not matter. Renewal needs no permission. Whatever ends the generation, such as a kick, is refused by the same check, and bans must work that way too.
2. **How long.** Each renewal gives 15 minutes from now, but the sign-in ends 7 days after its identity proof was accepted. Then a new proof is needed. The host measures every deadline with both a wall clock and a monotonic clock, and the earlier one counts. Only the wall clock goes on [while the host is off](#what-the-host-stores).
3. **Overlap.** The replaced bearer still works for 30 seconds, for requests already on their way. A retry never extends that.
4. **Exact retry.** A replaced bearer that repeats the same `next` gets the same answer and changes nothing, even after the overlap, for as long as `next` is still the current bearer.
5. **Reuse ends the sign-in.** Two uses of a replaced bearer mean that two parties hold it: asking for a *different* `next` at any time, and any other request after the overlap. Either one ends the whole sign-in with 401, whoever holds the newer bearer. The host remembers a replaced bearer for 15 minutes, which is as long as an honest client can still believe in it.
6. **Pace.** A sign-in renews at most once a minute. An earlier request gets 429 with `retryAfterMs` and changes nothing. Exact retries don't count.
7. **`next`** must be new: not the bearer itself and not one that any sign-in uses or used in the last 15 minutes. Otherwise 422.
8. **Signing out** with the current or a remembered bearer ends the sign-in. A forgotten one ends nothing, neither the sign-in nor its voice seat.
9. **How many.** A member has at most ten sign-ins, enough for several devices. One more ends the oldest, by the time of its proof. So nobody can take the places of other members, and devices that got lost lock nobody out.

| Case | Answer | The old session |
| --- | --- | --- |
| Renewed, or an exact retry | 200 | Works for the rest of its 30 seconds |
| Signed out, left, kicked, banned, Discord account changed, 7 days over, unknown bearer | 401. For a member who was kicked or banned, the body has `"code": "kicked"` or `"banned"` | Over |
| Reuse (rule 5) | 401 | Over, with every newer bearer of the sign-in |
| Wrong form, or `next` in use | 422 | Unchanged |
| Too early | 429 | Unchanged |
| Database or worker unavailable | 503 | Unchanged or renewed. Repeat with the same `next` |
| The host could not store an end that it was asked for | 503 | Refused from now on, and 401 once the end is stored |

### Client

- It renews when five to six minutes are left, one renewal at a time, in the native process. Neither bearer reaches Discord's page, a log or a disk.
- It keeps the current bearer until the answer to a renewal has arrived and been checked, then uses only the next one. It repeats an unanswered renewal with the same `next` until the current session's own end.
- Unanswered means: no answer, or one that does not say what became of the renewal, such as a 5xx, a 408 or a 200 that cannot be read. After that every other answer except 401 and 403 leaves the first request open, also 404, 422 and 429, so the client goes on asking for the same `next`.
- **While a renewal is unanswered, it sends nothing else with the old bearer once 20 seconds have passed since the first try.** Otherwise rule 5 would end an honest sign-in after a lost answer. Such a request fails locally, and the renewal is repeated at once.
- **While an upload runs, it does not renew.** An upload can take five minutes, and a web server that collects the file first shows its bearer to the gateway only at the end. If less than seven minutes are left, the client renews first and uploads then. If no renewal is possible any more, the upload simply shares the session's end.
- It keeps a working session when the person leaves the community's view, for one window and one Discord account, for at most 16 communities. One more ends the one it has not shown for the longest time. When the session is really over, it sends the existing sign-out request once.
- 401 ends the session. 404 as the first answer means that the host does not know renewal: the session ends after its 15 minutes, as before.

### Sign-in ID

Live sockets and voice leases must outlive a renewal. The worker gives each sign-in a random-looking ID and accepts it from the gateway in place of a digest, for every command except renewal and starting a session. A live socket keeps this ID instead of a digest. So does an upload: the gateway checks its bearer when the request arrives and stores the file for the sign-in, which must still exist then, with the member and the rights. The gateway's voice leases follow a renewal, so a call goes on. If a renewal finds reuse, voice seats end at once. If the worker does not know a bearer at all, seats end only when it is the newest one that the gateway has seen. If another request finds it, they end within a minute, when their lease is not renewed. The ID is not a credential: a client sends bearers, which the gateway always hashes first, and the ID never leaves the gateway.

### What the host stores

The collection `sign_ins` has one row for each signed-in member, with all of their sign-ins. The [worker's page](../services/storage-mongo/README.md#running-the-private-port) lists the fields. A row names the origin, the community, the member, the generation of the membership and the Discord account, and has for each sign-in its ID, its two deadlines and the digests of its current and replaced bearers. It never holds a bearer, an identity proof, an address or the name of a device.

- **When it is written.** When somebody signs in, renews or signs out, and when a replaced bearer is used again. Each is one transaction that waits for the disk. Other requests only read.
- **No answer comes before its change is stored.** A renewal succeeds only once the new digest is stored. 401 for a sign-in that somebody ended comes only once that end is stored. If the worker cannot know whether it is, it answers 503, refuses this sign-in, and goes on storing the end once a second. If it crashes before that, the sign-in can work again until its 15 minutes are over, and longer if somebody else has its bearer and renews it. The same is so for a sign-out while 4,096 others already wait for a database that does not answer. Nobody was told that it had ended.
- **A kick, a ban or leaving** is stored with the membership itself: every request compares the generation, which never comes back. So these hold whenever anything crashes.
- **For how long.** Signing out removes a sign-in at once. Every other one is removed 15 minutes after its last renewal, by MongoDB itself, which looks once a minute. After leaving, a kick or a ban its row also stays that long, and lets nobody in. MongoDB also writes every change into its own log, which it needs to recover. Old rows stay in there until the log is full and drops its oldest entries. On a quiet host that can take weeks.
- **A clock that was set back** lengthens nothing. While it runs, the worker also counts the time that has really passed. When it starts, it compares the clock with the time of the last entry in MongoDB's own log, which never goes back. If the clock is more than 6 seconds behind that, all sign-ins end. MongoDB makes an entry at the latest 20 seconds after the one before, so a clock that is set back while everything is off can give at most about 26 seconds. A sign-in with a deadline that is further ahead than it can be is removed.
- **Not in a backup.** After a restore, also on another machine, everybody signs in again. Whoever copies the files of a database to another machine by hand copies the sign-ins too. They work there only within their 15 minutes.

### What this protects, and what not

- **A stolen bearer** is noticed when both parties go on using the *same* sign-in: whoever comes second with a replaced bearer ends it for both. Signing in again does **not** end a stolen sign-in, because it starts another one, and neither does signing out of the new one. If the person's app does not use the old sign-in any more, a thief can renew until the 7 days are over. Until then only leaving the community, a kick, a ban or ten newer sign-ins end it. A host restart did too before sign-ins were stored. Now an operator who wants to sign everybody out [deletes the rows](../services/storage-mongo/README.md#sign-everybody-out). A command to sign out everywhere and a list of a member's sign-ins are planned as slices of their own. Binding each request to a key in the client ([RFC 9449](https://www.rfc-editor.org/rfc/rfc9449)) would close the gap, and is not planned.
- **A copied database, disk or worker reply** lets nobody in. It has SHA-256 digests of 32 random bytes, which nobody can turn back or guess, and the gateway takes nothing but the bearer. The rows do show who was signed in within the last 15 minutes, on how many devices and when they last renewed. Whoever has the files of the database, or may read its log, sees the same for as far back as that log goes. A backup has neither.
- **Whoever can write to the database** can let themselves in, by adding the digest of a bearer of their own to a row of any member. They could do all of that before: the same access changes messages, roles, the owner and which Discord account a member has. So the database must stay open to the worker alone.
- **Two workers for one community,** as during an update, share the sign-ins. What one ends is over for the next request to the other one, and the limit of ten counts for both together. A worker of a version from before keeps its own in memory and does not know these. Signing out through it is confirmed and does not end a stored sign-in. That ends after its 15 minutes, because the old worker cannot renew it, but whoever has its bearer can go on renewing it through the new one. So let an older worker run beside a new one only for as long as an update takes.
- **Known limit:** if the computer sleeps with a request half sent, that request can arrive after the overlap and end the sign-in. The person then signs in again.

[RFC 9700, 4.14.2](https://www.rfc-editor.org/rfc/rfc9700#section-4.14.2) asks for rotation with reuse detection for clients like this one. The overlap follows the [OWASP session guide](https://cheatsheetseries.owasp.org/cheatsheets/Session_Management_Cheat_Sheet.html). That the client makes the next bearer is our own variant, so that a lost answer needs no second new token.

## Open checks before advertising membership

Run the [sign-in and delivery checks](discord-backend.md#acceptance-tests-before-inviting-users) alongside these scenarios:

- Join Alice by domain and Bob by invite. Canceled joins and expired invites create no membership. When two people redeem the last use at once, admit exactly one.
- Delay a resume response. Cancel the prompt, replace it or switch accounts and back. The old response must never install a session. Deliver a valid response twice and install it only once.
- Have both post with the same nonce and retry. Expect two messages, one per author, in both APIs. Neither ordinary member can edit the other's post.
- Sign Alice in twice. Revoke one session and reconnect it. Only that session loses access. Sign Alice back in with the same member ID, then leave from her other device. Both of Alice's sessions end. Bob stays connected. A new sign-in must not rejoin Alice, even on an open host. Explicitly rejoining never revives old sessions.
- Switch operators while keeping the community ID. Require fresh consent and verify no session or cached member data follows. Recheck public browsing, web reads and the isolated guest lab.

## Milestone 7: recovery

Persist identities, memberships, invite use, permissions, messages and audit history. Restore a backup on a fresh host, invalidate old sessions and repeat the two-member checks. Verify a departed member stays out, a spent invite stays spent and message ownership survives.
