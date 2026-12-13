# Discord compatibility roadmap

Intercord hosts the community. A Vencord adapter translates the operator's data into records that Discord's local components can display. Discord account credentials, membership, network connections and shared stores stay separate. Intercord discovery and host authorization remain the entry point on every client.

## Delivery order

**Milestone 1 is implemented for the Retro Games lab.** The next milestone is the guild snapshot. The plugin still uses the v1 directory for community metadata and v1 routes for writing messages.

| Milestone | Deliverable | Acceptance check |
| --- | --- | --- |
| 1. Message history | Serve a Discord-shaped history page alongside v1. Negotiate it per channel and preserve stable local IDs for edits, replies and deletion. | Compare both APIs against the same data, verify denied reads, check Serein decoding and open the channel in Vesktop. |
| 2. Guild snapshot | Supply guild, category, channel, member, user, role and permission records from one versioned snapshot. Use one scoped identity map across history and the snapshot. | Confirm ordering, hoists, visibility and role colors match the operator. Verify two hosts with overlapping IDs stay isolated. |
| 3. Message actions | Route create, edit, reply and delete through the same object model. Preserve nonce replay and authoritative permission checks. | Exercise native controls, retries, denied writes and deleted parents. Check that no operator request carries a Discord token. |
| 4. Live delivery | Add a host WebSocket with heartbeat, sequence tracking, reconnect and bounded replay. Start with message create, update and delete, then role and channel changes. | Run two clients through a disconnect, a missed deletion and permission revocation. Retire polling only after resync works. |
| 5. Native interaction coverage | Feed isolated records to more of Discord's own list, profile, composer and menu components. Replace plugin controls as supported commands become available. | Test hover, keyboard, context menus and accessibility in Vesktop, Vencord desktop and web. Confirm returning to Discord restores its view. |
| 6. Membership and richer chat | Add individual host sessions, role management, moderation and durable storage, then reactions, typing, pins, uploads, threads and forums. | Test two identities with different privileges, audit writes and verify restart recovery. Keep unsupported actions unavailable. |

Each milestone gets focused commits and separate pushes. Keep v1 available during migration. A host that advertises a capability must satisfy it. A failed or forbidden request must never trigger a fallback that bypasses validation.

## Reference and scope

Use [Discord's message documentation](https://docs.discord.com/developers/resources/message) and [permissions reference](https://docs.discord.com/developers/topics/permissions) for the public contract. Compare wire behavior with [Serein at d1ab639](https://github.com/ViceVerse-cz/Serein/tree/d1ab63966a129f93577bf82f5279a573975331c7), especially the history reader in `discord-api`, `MessageDto` in `discord-protocol`, dispatch handling in `discord-gateway` and permission invalidation in `client-core`. Serein is an independent Rust client. Passing a decoder check establishes compatibility for the tested payload only.

The first slice covers a recent page of up to 50 messages. Pagination, a full Discord login or Gateway session, and connecting unmodified clients directly to Intercord are outside that slice. No global Discord API redirection is required.

## Verify message history

The v1 directory advertises a decimal-string `discordId` on channels and members. The adapter reads `GET /api/v10/channels/{discordId}/messages?limit=50` on the verified operator origin. A channel without that field continues using v1. Requests accept one optional limit from 1 through 50. The server returns newest first. The adapter checks the channel and author mappings, message order and reply references before presenting the page chronologically.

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
