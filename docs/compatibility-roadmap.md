# Discord compatibility roadmap

External storage, clone-schema and Rust-client research is consolidated in
[external-backend-research.md](external-backend-research.md), with the future
ScyllaDB contract in [scylla-contract.md](scylla-contract.md).
The selected MongoDB-now and ScyllaDB-later strategy is in
[storage-decisions.md](storage-decisions.md).

Intercord hosts the community. The first [client integration](client-integrations.md), a Vencord adapter, translates the operator's data into records that Discord's local components can display. Discord account credentials, membership, network connections and shared stores stay separate. Intercord discovery and host authorization remain the entry point on every client.

## Current status

Implemented and tested work is listed below; the priority table defines what each milestone still needs.

- **1.** The Retro Games lab serves Discord-shaped history. [The v10 parser (#27)](https://github.com/ebaaay/intercord/pull/27) rejects pages that both list a reply's parent and mark it deleted. Serein `d1ab639` decoded a valid three-message page with two replies to a deleted parent.
- **2.** The lab serves guild snapshots. Discovery still uses v1. [Two synthetic hosts (#24)](https://github.com/ebaaay/intercord/pull/24) reuse the same IDs to check that author rosters, role colors and channel visibility stay separate.
- **3.** Message actions still use a shared guest. [A native transport test (#25)](https://github.com/ebaaay/intercord/pull/25) simulates a lost reply response, parent deletion and a denied retry. The reply keeps its nonce and target. The next post gets a fresh nonce and no reply target. Once a conversation closes or reports revoked access, [the client (#62)](https://github.com/ebaaay/intercord/pull/62) blocks new sends, edits and deletions from that view. It does not cancel writes already in progress.
- **4.** Desktop clients receive live message changes in the open channel. In [a client test (#28)](https://github.com/ebaaay/intercord/pull/28), a reconnect during a directory poll queues one follow-up read. In [desktop and web transport tests (#57)](https://github.com/ebaaay/intercord/pull/57), only HTTP 403 on a history read signals revocation. The client clears that channel and stops polling it. Network errors remain retryable. In [offline draft tests (#59)](https://github.com/ebaaay/intercord/pull/59), a renamed channel keeps its draft. A remapped channel or one that returns after removal starts with an empty draft. Live role and channel events remain open.
- **5.** Vesktop checks covered native message controls. [Reliability tests](https://github.com/ebaaay/intercord/pull/3) cover delayed updates, drafts and retries. [Keyboard tests (#22)](https://github.com/ebaaay/intercord/pull/22) cover held Escape and native delete confirmations with synthetic events. [Header tests (#30)](https://github.com/ebaaay/intercord/pull/30) check that holding Enter or Space requests the invite dialog only once per press. The fallback composer and inline editor share [a submit handler (#56)](https://github.com/ebaaay/intercord/pull/56). In a synthetic test, holding Enter did not retry a failed send. In [mocked row tests (#64)](https://github.com/ebaaay/intercord/pull/64), losing write access restored copy controls. A late save left the new editor open without calling `focus()`. Full keyboard, menu and accessibility coverage across desktop and web remains open.
- **6.** In progress. [Host membership](https://github.com/ebaaay/intercord/pull/4), [desktop consent and sessions](https://github.com/ebaaay/intercord/pull/5), [issuer pinning](https://github.com/ebaaay/intercord/pull/6) and the [mock Discord OAuth broker](https://github.com/ebaaay/intercord/pull/7) run offline. [PR #10](https://github.com/ebaaay/intercord/pull/10) tests [HTTP consent](https://github.com/ebaaay/intercord/pull/8) and the [private handoff](https://github.com/ebaaay/intercord/pull/9) together on loopback, with one handler per attempt and simulated Discord replies. In [a loopback HTTP test (#26)](https://github.com/ebaaay/intercord/pull/26), disconnecting during a mocked token or profile request cancels the callback. A fresh attempt can still complete with simulated replies. [Concurrent handoff tests (#29)](https://github.com/ebaaay/intercord/pull/29) verify that replacing one request does not discard another owner's private result for the same community.
  - **Merged for testing (PRs 39–50).** Tests exercise [Discord OAuth with PKCE](../services/identity/discord-staging.md) and [pairing across processes](../services/identity/fixtures/native-ipc/README.md) with simulated Discord replies. The [Linux console](../services/identity/private-stage-console.md) can supervise one private HTTPS check. A pass does not create a host session.
  - **Offline checks.** [A loopback TLS test (#53)](https://github.com/ebaaay/intercord/pull/53) checks the current Access assertion after session resumption and rejects one for another application. In the [in-memory gateway test (#58)](https://github.com/ebaaay/intercord/pull/58), concurrent retries of one join return the same membership revision and spend one invite use. In [a simulated delivery failure (#61)](https://github.com/ebaaay/intercord/pull/61), the gateway revoked only the undelivered session. Both existing sessions still worked, and the resume proof could not be reused. In [a simulated sign-in (#66)](https://github.com/ebaaay/intercord/pull/66), an admitted visitor without the pairing cookie saw only instructions before pairing, after the callback and after private redemption.
  - **Private rehearsal (#50).** A fresh local TLS handshake passed. The [readiness check](../services/identity/private-staging-launcher.md#readiness-does-not-open-the-hostname) fetched Cloudflare Access public signing keys without opening a listener. The sign-in hostname was parked at that point.
  - **Live Access-only check (2026-12-13).** A signed-out browser reached the Cloudflare Access sign-in page. The owner signed in, saw the check page and refreshed it successfully. The origin verified signed Access assertions on six `GET /` requests using the [verifier rules later merged in #52](https://github.com/ebaaay/intercord/pull/52). The temporary listener and connector stopped after the check. The dedicated DNS record remains in place.
  - **Access-only repeat (2026-12-14 UTC).** The owner reached the protected page again. A signed-out browser saw only the Access prompt. The origin accepted two signed requests and rejected unsigned checks. The listener and connector stopped automatically within the approved hour. Reruns require private setup, fresh approval and a new preflight.
  - **Still open.** Neither Access check exercised the full app or created a host session. Verify the [operator's isolated terminal (PTY)](../services/identity/private-stage-console.md#exactly-two-launches) and [connector TLS and Access on every route](../services/identity/private-staging.md#compatibility-gate). Then [test browser consent and live Discord OAuth with the exact registered HTTPS callback](../services/identity/README.md#gates-before-public-sign-in). Desktop sign-in and host membership are not connected yet. Members cannot post as themselves.
  - **Account continuity design.** The repository defines a strict, account-scoped joined-community bookmark contract with immutable origin and community identity keys, leave tombstones and offline records. The Vencord implementation and injected transport are published as a separate child change. A deployed directory service and identity-provider integration remain separate deployment work. Hosts continue to authorize membership independently.
- **7.** In progress. The [recovery tests (#11)](https://github.com/ebaaay/intercord/pull/11) rebuild indexes in memory from a [synthetic snapshot](../services/storage/fixtures/recovery-v1.json). [Each invite redemption (#54)](https://github.com/ebaaay/intercord/pull/54) in that snapshot must have exactly one matching audit event. The [Rust admission planner (#13)](https://github.com/ebaaay/intercord/pull/13) proposes a conditional write without recording a join or spending an invite use. The [opt-in MongoDB test](../services/storage/README.md#opt-in-mongodb-transaction-test) exercises admission transactions on a disposable replica set. The current logical restore drill covers the implemented checkpoint. Fresh-host operator restore and checkpoint extensions for later collections remain acceptance work. The [private MongoDB membership adapter](../services/storage-mongo/README.md) reads durable membership and commits joins atomically; exact retries do not write again. The default demo gateway does not start the adapter. The [opt-in Phoenix member profile](../services/elixir/gateway/lib/gateway/application.ex) runs it as a private MongoDB worker for one community.
- **8.** In progress. The [Rust ownership planner (#32)](https://github.com/ebaaay/intercord/pull/32) and Mongo adapter compare the scoped owner, both active membership generations, ownership revision and recipient consent before replacing the owner and writing one audit event. The authenticated member gateway exposes `POST /v1/communities/{id}/ownership/consent` for the target and `POST /v1/communities/{id}/ownership/transfer` for the owner. Consent is single-use and stale or denied transfers consume it. Exact committed retries are idempotent and inactive, non-owner and cross-community requests fail closed. The desktop client records recipient consent and exposes transfer only when the authenticated ownership read proves the current owner. Transfer requires explicit target selection and confirmation, re-reads authoritative state before the mutation, sends its current revision and target generation, blocks duplicates and never retries automatically. Recipients never receive owner controls or candidate lists. Durable settings implementation and broad client UI remain separate child work.
- **9.** In progress. A bounded durable role aggregate now has strict role, assignment, generation and `general` channel overwrite validation in the shared Rust storage contract. MongoDB stores one scoped `role_config` row, exposes authenticated `roles` and owner-only revisioned `replace_roles` worker commands, fences replacements with the shared chat counter and records an audit event. History and post resolve the current member's permissions inside the Mongo transaction. The member gateway exposes `GET` and `PUT /v1/communities/{id}/roles` with bounded schema checks. Real Debian Mongo tests cover owner-only role replacement, immediate post denial, member allow overwrites, owner bypass of channel denies, departure cleanup of role assignments and member overwrites, channel-local message sequencing, and worker restart persistence; shared Rust unit tests cover the documented permission tier order and exact-generation member overwrites. Client projection, role settings UI, category overrides, delegated role management and live role events remain open.
- **10.** In progress. MongoDB now stores channel metadata, ordering, topics, slowmode and permission mode in the same revisioned durable role aggregate. The authenticated member gateway exposes owner-only replacement with optimistic revision checks, and member history/post commands route through durable text channels while announcement channels remain read-only. Removing a channel writes a scoped tombstone in the same transaction and permanently fences identifier reuse. The Debian integration suite verifies catalog replacement, restart persistence, deletion tombstones, reuse rejection and a newly created channel's message path. Authenticated live channel-catalog invalidation, permission-filtered directory projection, slowmode enforcement, and a focused owner channel metadata editor are implemented. Full channel creation/deletion/reordering UI, overwrite editing, and broader settings coverage remain open.
- **11.** In progress. Durable authenticated member timeouts bind one active member generation to an exact expiry and record one nine-field `timeout_applied` audit receipt with idempotent `request_id` retries and conflict detection. The owner at the exact owner generation and members whose exact-generation roles include `ADMINISTRATOR` or `MODERATE_MEMBERS` may apply or observe timeouts, with self and owner protection. Malformed input, active-generation stale rows, worker restart, Mongo crash recovery, local session retirement, durable cross-worker denial and gateway catalog invalidation are covered by real Debian Mongo and gateway/client tests. Kicks, bans, automatic moderation, moderation hierarchy, broad audit UI/export, moderation UI controls and milestone 12 onward remain open.

**Milestone 7 checks.** From the repository root, run `node --test services/storage/test/recovery.test.mjs` (Node.js 24+) and `cargo test --workspace` (stable Rust). The [MongoDB integration workflow](../.github/workflows/mongo-integration.yml) runs separately on GitHub Actions.

## Priority order

The list runs from highest to lowest priority. Acceptance checks apply even where part of a feature already works.

| Milestone | Deliverable | Acceptance check |
| --- | --- | --- |
| 1. Message history | Serve a Discord-shaped history page alongside v1. Negotiate it per channel and preserve stable local IDs for edits, replies and deletion. | Compare both APIs against the same data, verify denied reads, check Serein decoding and open the channel in Vesktop. |
| 2. Guild snapshot | Supply guild, category, channel, member, user, role and permission records from one versioned snapshot. Use one scoped identity map across history and the snapshot. | Confirm ordering, hoists, visibility and role colors match the operator. Verify two hosts with overlapping IDs stay isolated. |
| 3. Message actions | Route create, edit, reply and delete through the same object model. Preserve nonce replay and authoritative permission checks. | Exercise native controls, retries, denied writes and deleted parents. Check that no operator request carries a Discord token. |
| 4. Live delivery | Add a host WebSocket with heartbeat, sequence tracking, reconnect and bounded replay. Start with message create, update and delete, then role and channel changes. | Run two clients through a disconnect, a missed deletion and permission revocation. Retire polling only after resync works. |
| 5. Native interaction coverage | Feed isolated records to more of Discord's own list, profile, composer and menu components. Replace plugin controls as supported commands become available. | Test hover, keyboard, context menus and accessibility in Vesktop, Vencord desktop and web. Confirm returning to Discord restores its view. |
| 6. [Identity and membership](host-membership-increment.md#individual-membership-on-one-host) | Replace the shared guest with individual host sessions. Support joining by domain or invitation, leaving and session revocation. | Sign in as two members, revoke one session and confirm the other still works. |
| 7. Durable storage and recovery | Persist memberships, messages, permissions and audit history. Ship backups, a restore procedure and health checks. | Restore a backup on a fresh host and verify ownership, permissions and message history. |
| 8. Server ownership and settings | Create independent communities on one host. Support owner transfer, server settings and branding. Distinguish the host operator from each community owner. | Transfer one community and verify the former owner loses owner-only actions while other communities stay unchanged. |
| 9. Roles and permissions | Bring role creation, ordering, member assignments and category, channel and member overrides into server settings. | Test inheritance, hierarchy limits and immediate revocation across two connected clients. |
| 10. Channel management | Create, edit, reorder and delete categories, text and announcement channels. Add permission sync and slowmode. | Reorder and move a channel between categories. Verify visibility, ordering and slowmode after reconnecting. |
| 11. Moderation | Support timeouts, kicks, bans, audit logs and automatic moderation. | Verify enforcement on the server, privilege checks and an audit record for each action. |
| 12. Everyday chat | Add paginated history, search, synced read state, typing, mentions, notifications, reactions, pins and polls. | Confirm two members see consistent state after reconnecting and search respects channel visibility. |
| 13. Forums and threads | Add public and private threads, forum guidelines, tagged posts, filtering, sorting, pinning, locking and archiving. | Create a post with a starter and required tags, reply, lock it and verify access after restart. |
| 14. Media and uploads | Support attachments, previews, embeds, galleries, object storage and operator limits. | Enforce size and access limits on upload and retrieval, including after access is revoked. |
| 15. Voice chat | Decide the media encryption model. Add self-hosted voice rooms, associated text chat, mute, deafen, push-to-talk and speaking indicators. | Join from two networks, test relay and reconnect, then revoke a participant's access. |
| 16. Camera and screen sharing | Add webcam video, window and screen capture, application audio where supported, and stream quality controls. | Test camera and screen sharing independently, verify consent and stop all tracks on leave. |
| 17. Customization and onboarding | Add custom emoji, stickers, role icons, banners and onboarding flows. | Verify uploads and changes respect permissions and appear consistently for new and returning members. |
| 18. Bots and integrations | Pilot a public client library against one host. Start with REST, then test Gateway events, slash commands and webhooks. | A scoped bot receives a message, replies once across reconnects and loses access on revocation. |
| 19. Stages and scheduled events | Add moderated speaker and audience roles, requests to speak, scheduling and reminders. | Promote and demote a speaker, then reschedule an event and verify reminders update. |

Each milestone gets focused commits and separate pushes. Keep v1 available during migration. A host that advertises a capability must satisfy it. A failed or forbidden request must never trigger a fallback that bypasses validation.

## Reference and scope

Use [Discord's message documentation](https://docs.discord.com/developers/resources/message) and [permissions reference](https://docs.discord.com/developers/topics/permissions) for the public contract. Compare wire behavior with [Serein at d1ab639](https://github.com/ViceVerse-cz/Serein/tree/d1ab63966a129f93577bf82f5279a573975331c7), especially the history reader in `discord-api`, `MessageDto` in `discord-protocol`, dispatch handling in `discord-gateway` and permission invalidation in `client-core`. Serein is an independent Rust client. Passing a decoder check establishes compatibility for the tested payload only.

The history API supports recent and older pages of up to 50 messages. A full Discord login or Gateway session and connecting unmodified clients directly to Intercord remain outside this slice. No global Discord API redirection is required.

For milestone 5, compare [Disorder's event projection](https://github.com/yumlevi/vencord-matrix/blob/e0a4a9690250e163bc9ef1376bbec3d8fe7b4464/src/plugins/matrixBridge/bridge.ts#L2808-L2897) and [menu and network filters](https://github.com/yumlevi/vencord-matrix/blob/e0a4a9690250e163bc9ef1376bbec3d8fe7b4464/src/plugins/matrixBridge/index.tsx). It dispatches synthetic guilds, channels and messages into Discord's stores. Intercord currently keeps its records local to the open view. Before changing that boundary, test outbound REST, Gateway traffic, read receipts, analytics and cleanup on disconnect for leaks of operator data. Review licensing before reusing code.

## Verify message history

The v1 directory advertises a decimal-string `discordId` on channels and members. For a real Discord-authenticated member, the member `discordId` is the member's normal Discord user snowflake. That is the public compatibility identity used by `<@userId>` mentions, authors, replies and context-menu records. It is not an authorization credential. The lab may use deterministic synthetic snowflakes until the production Discord identity projection is connected. The adapter reads `GET /api/v10/channels/{discordId}/messages?limit=50` on the verified operator origin. A channel without that field continues using v1. Requests accept one optional `limit` from 1 through 50 (default 50) and one optional `before` in either order. For the next older page, pass the last message's `id` from the newest-first response as `before`. Only IDs strictly below that positive decimal uint64 are returned, even if the cursor message was deleted. An empty array ends pagination. Duplicate fields, invalid values, `after`, `around` and unknown parameters return HTTP 400. The adapter checks the channel and author mappings, message order and reply references before presenting the page chronologically.

The extension field `intercord_id` on messages and references carries the operator's local key for v1 writes. Treat numeric IDs as host-local wire identifiers. Never use one as authorization or as a key in Discord's live stores. A deleted parent has `referenced_message: null`. For a parent outside the page, only the reference is required.

For a local gateway on port 4000, save a populated public history page to a temporary file. The example uses the Retro Games community ID and requires curl and jq.

```sh
gateway=http://127.0.0.1:4000
community=0194ad36-298f-7b7a-aee5-a860e50fef23
channel=$(curl -fsS "$gateway/v1/communities/$community/channels" | jq -er '.channels[] | select(.id=="general") | .discordId')
page=$(mktemp)
curl -fsS "$gateway/api/v10/channels/$channel/messages?limit=50" -o "$page"
node tools/check-serein.mjs /path/to/clean/Serein "$page" --fetch
node tools/check-serein.mjs /path/to/clean/Serein "$page"
rm "$page"
```

The [checker](../tools/check-serein.mjs) requires Git, Node, Cargo, a linker and the clean revision linked above. The first run permits Cargo dependency downloads. Subsequent runs default to offline mode. The [Rust check](../tools/check-serein.rs) deserializes the page using Serein's own `MessageDto`, converts each row into its model and verifies IDs, content, edits and reply metadata. No Discord credentials are needed. Keep real history files out of source control.

The first lab run compared both history endpoints across all 12 channels. Serein decoded a four-message sample with an edited reply and a deleted parent. Vesktop displayed the updated history. Desktop and web builds compiled, with live client verification limited to Vesktop.

## Verify a guild snapshot

When community metadata advertises `guildSnapshot.version` 1, the plugin fetches `GET /api/v10/guilds/{guildSnapshot.id}` from the same operator. The response includes the owner, roles, members, visible categories and channels, permission overwrites and effective permissions. History uses the same channel and user IDs. Only hosts that omit the capability use the legacy directory. Malformed or inaccessible snapshots fail closed.

Reuse the gateway, community and Serein checkout from the history check above.

```sh
guild=$(curl -fsS "$gateway/v1/communities/$community" | jq -er '.guildSnapshot | select(.version == 1) | .id')
snapshot=$(mktemp)
curl -fsS "$gateway/api/v10/guilds/$guild" -o "$snapshot"
node tools/check-serein.mjs /path/to/clean/Serein "$snapshot"
rm "$snapshot"
```

Serein decoded 4 categories, 12 channels, 5 roles and 9 members in Retro Games and checked effective channel permissions. In Vesktop, switching between #general and #nintendo loaded the corresponding histories. Collapsing Platforms hid five channels and expanding it restored them. The owner popout showed Owner and Member. Automated tests cover overlapping IDs across hosts and duplicate category names. Each open server allocates its own local IDs for Discord components.

## Verify message actions

Community metadata advertises `messageActions.version` 1. The staged desktop lab sends a guest token only to the configured operator. The browser remains read-only. Older hosts without this capability keep the v1 write routes.

- POST to `/api/v10/channels/{channel_id}/messages` with `content`, a stable `nonce` and `enforce_nonce: true`. Replies also carry `message_reference` with the channel and parent message IDs.
- PATCH the message URL with `content`. Both creation and editing return the history message format.
- DELETE the message URL for an empty HTTP 204. The adapter checks the target against IDs from history or a previous write before sending.

On Linux, use Node.js 22.18 or later in 22.x, or Node.js 24 or later. After installing Mix dependencies, run the following from the repository root.

```sh
MIX_ENV=prod mix compile --warnings-as-errors
node tools/check-actions.mjs
```

The [integration test](../tools/check-actions.mjs) runs a temporary loopback gateway with a fresh credential and storage file. It exercises the Vencord adapter, compares v1 history, retries writes, checks denials and deletes a parent while preserving its reply. In Vesktop, hover and right-click exposed the message controls. Reply opened the composer, edit opened the inline editor and delete opened a confirmation dialog. The live controls were canceled without modifying shared history.

## Verify live delivery

Hosts advertise `liveDelivery.version` 1. The desktop helper opens an anonymous WebSocket at `wss://{operator}/v1/channels/{local_channel_id}/live`. The socket reports creates, edits and deletions. Each notification triggers an authorized history refresh. The stream carries no message bodies or credentials.

The gateway keeps the last 32 notifications per channel in memory. A reconnect supplies `epoch` and `seq` to replay missed changes. A restart or an expired cursor produces a reset. The plugin refreshes history and the directory after reconnecting. A denied subscription removes the channel from the open view. The lab currently loads role and channel configuration at startup. Independent live role and channel events remain future work.

Run the message action check above to exercise two simultaneous clients, heartbeats, channel isolation, replay of a missed deletion, a gateway restart and revoked access. In the lab, Vesktop reconnected after restarting the gateway with #nintendo open. Vencord Web continues polling because browser WebSockets can send cookies automatically.
