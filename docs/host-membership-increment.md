# Individual membership on one host

**[Milestone 6](compatibility-roadmap.md#priority-order) proposal.** Two people should be able to join one community, post as distinct members and sign out independently.

## Current code

[Discovery](../apps/vencord/plugin/discover.ts) checks the community ID against operator metadata. A [pin](../apps/vencord/plugin/index.tsx) saves an address. The invite action copies that address without granting access. [Gateway routes](../services/elixir/gateway/lib/gateway/router.ex) serve public history and optional [Lab guest writes](../services/elixir/gateway/lib/gateway/lab_store.ex).

The gateway exposes no membership routes or capability. The following components run offline, without a consent screen, Discord OAuth or a connection between desktop and the host:

- [MembershipAdmission](../services/elixir/gateway/lib/gateway/membership_admission.ex) assumes a trusted caller has verified identity and eligibility for the exact operator and community. `recover` reads membership without joining. `admit` permits direct joins by policy or redeems a limited-use, expiring invite in the same operation that records membership. An invalid invite never falls back to direct admission. An exact retry returns the active result without spending another use. `leave` changes the revision so a delayed retry cannot rejoin the member. The same in-memory process owns memberships, invites and sessions. Restarting loses all three.
- [HostSessions](../services/elixir/gateway/lib/gateway/host_sessions.ex) asks that process to issue a session for a verified host-local member ID and the expected active revision. The owner checks the revision and stores the token digest in one operation. Every use checks scope, expiry and current membership. Revoking one device leaves the others signed in. Leaving by live session or verified identity ends the membership and all its sessions in that community.
- [IdentityResume](../services/elixir/gateway/lib/gateway/identity_resume.ex) can issue a new session only for an active member. It never joins or redeems an invite. Trusted callbacks must verify and consume a single-use proof for the approved operator and community, then map the issuer and subject to an eligible host member. A consumed proof stays spent if a later step fails. Issuance rechecks proof expiry and the membership revision.
- The [native consent guard](../apps/vencord/plugin/hostConsent.ts) binds one approval to the local account, domain, operator and community. The caller must report every change through `observe`, including logout. Only the current prompt can apply a matching result, once and synchronously. The [desktop session helper](../apps/vencord/plugin/hostSessions.ts) holds the credential in memory. Clearing it locally does not revoke it on the host.

The [lifecycle](../services/elixir/gateway/test/host_sessions_test.exs), [resume](../services/elixir/gateway/test/identity_resume_test.exs) and [consent](../apps/vencord/test/hostConsent.test.mjs) tests use synthetic inputs. They exercise local state changes, not live sign-in or message authorization.

## Proposed desktop join flow

1. **Check the destination.** Require a supported membership capability. For `games.example/retro`, use [anonymous discovery](server-design.md#joining-by-name) and check whether direct admission is open. An invite can instead name an unlisted community. Verify the operator and invited ID without listing the community publicly. Keep the expiring secret in the link fragment until redemption, out of pins, logs and referrers.
2. **Ask for consent.** Show the community name, canonical domain, exact HTTPS operator origin and immutable community ID. Explain what profile data the operator receives and that it can read ordinary messages. Canceling consumes no invite. A changed origin or ID requires new consent.
3. **Verify identity, then decide admission.** Only the [proposed login service](discord-backend.md#proposed-first-release) handles Discord OAuth credentials. The host verifies the issuer and expiry of a single-use assertion for this operator and community, then checks bans and join policy. Submit the invite in a request body after consent. Commit redemption and membership together. If confirmation is lost, use fresh proof to recover the same membership without spending another invite use.
4. **Issue a host session.** The offline grant reports `remaining_ms` separately from the credential. A desktop exchange must account for transit time when deriving `expiresAtMs`. The host enforces expiry. Keep credentials in the native process. On account switch, clear the old account's handles and discard late responses for that account.

For v1 and v10, the host derives authorship from the session and checks current membership and permissions on every action. Scope send retries by community, channel, author and nonce. Never retry as Lab guest. Keep the public live feed anonymous and [Vencord Web](../apps/vencord/README.md#desktop-and-web-access) read-only on its configured host.

## What ends access?

| Action | Result |
| --- | --- |
| Unpin | Remove the bookmark. Membership and sessions stay unchanged. |
| Sign out, revoke or expire one session | End only that session. Signing in again resumes the same membership if still active. |
| Leave | Confirm the community, end membership and revoke all that member's sessions there. Preserve past authorship. Rejoining requires fresh admission. |

Stop member-only updates and replay when access ends. If the host is offline, report a local disconnect without claiming revocation or departure.

## Open checks before advertising membership

Run the [sign-in and delivery checks](discord-backend.md#acceptance-tests-before-inviting-users) alongside these scenarios:

- Join Alice by domain and Bob by invite. Canceled joins and expired invites create no membership. When two people redeem the last use at once, admit exactly one.
- Delay a resume response. Cancel the prompt, replace it or switch accounts and back. The old response must never install a session. Deliver a valid response twice and install it only once.
- Have both post with the same nonce and retry. Expect two messages, one per author, in both APIs. Neither ordinary member can edit the other's post.
- Sign Alice in twice. Revoke one session and reconnect it. Only that session loses access. Sign Alice back in with the same member ID, then leave from her other device. Both of Alice's sessions end. Bob stays connected. A new sign-in must not rejoin Alice, even on an open host. Explicitly rejoining never revives old sessions.
- Switch operators while keeping the community ID. Require fresh consent and verify no session or cached member data follows. Recheck public browsing, web reads and the isolated guest lab.

## Milestone 7: recovery

Persist identities, memberships, invite use, permissions, messages and audit history. Restore a backup on a fresh host, invalidate old sessions and repeat the two-member checks. Verify a departed member stays out, a spent invite stays spent and message ownership survives.
