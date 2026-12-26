# Individual membership on one host

**[Milestone 6](compatibility-roadmap.md#priority-order) proposal.** Two people should be able to join one community, post as distinct members and sign out independently.

## Current code

[Discovery](../apps/vencord/plugin/discover.ts) checks the community ID against operator metadata. A [pin](../apps/vencord/plugin/index.tsx) saves an address. The invite action copies that address without granting access. [Gateway routes](../services/elixir/gateway/lib/gateway/router.ex) serve public history and optional [Lab guest writes](../services/elixir/gateway/lib/gateway/lab_store.ex).

The default demo gateway does not advertise membership or expose membership routes. An [opt-in Phoenix profile](../services/elixir/gateway/lib/gateway/member_config.ex) exposes [membership v1 and its routes](../services/elixir/gateway/lib/gateway/member_gateway.ex) for one community through a [private MongoDB worker](../services/storage-mongo/README.md). It names the issuer it trusts in the `membership` metadata. Ordinary desktop builds [sign in through one pinned service](../apps/vencord/README.md#member-sign-in) and have none until its address is chosen. They never configure the [test issuer](../apps/vencord/plugin/identityLab.ts). A separately configured desktop test build provides [test consent, explicit direct Join and device sign-out](../apps/vencord/plugin/Membership.tsx).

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

## Open checks before advertising membership

Run the [sign-in and delivery checks](discord-backend.md#acceptance-tests-before-inviting-users) alongside these scenarios:

- Join Alice by domain and Bob by invite. Canceled joins and expired invites create no membership. When two people redeem the last use at once, admit exactly one.
- Delay a resume response. Cancel the prompt, replace it or switch accounts and back. The old response must never install a session. Deliver a valid response twice and install it only once.
- Have both post with the same nonce and retry. Expect two messages, one per author, in both APIs. Neither ordinary member can edit the other's post.
- Sign Alice in twice. Revoke one session and reconnect it. Only that session loses access. Sign Alice back in with the same member ID, then leave from her other device. Both of Alice's sessions end. Bob stays connected. A new sign-in must not rejoin Alice, even on an open host. Explicitly rejoining never revives old sessions.
- Switch operators while keeping the community ID. Require fresh consent and verify no session or cached member data follows. Recheck public browsing, web reads and the isolated guest lab.

## Milestone 7: recovery

Persist identities, memberships, invite use, permissions, messages and audit history. Restore a backup on a fresh host, invalidate old sessions and repeat the two-member checks. Verify a departed member stays out, a spent invite stays spent and message ownership survives.
