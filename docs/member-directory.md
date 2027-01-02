# Member directory

`GET /v1/communities/{id}/directory` gives a signed-in member the community's owner, roles, channels and members. The host decides what each member receives. The client keeps the last answer and asks only for what changed.

A host offers it with `"memberDirectory": {"version": 1}` in the community metadata, always together with `historyPagination`, because the authors of old messages who have left come only with history pages. A client that does not know the version uses the older `GET /v1/communities/{id}/channels`.

## What each member receives

| Data | Who receives it |
| --- | --- |
| Name, colour, position and hoist of every role, and who has it | Every member, as in Discord |
| Permission bits of roles | Only the owner, for legacy role settings |
| Whether a role is an administrator role | Members who may time out, kick or ban. Nobody can time out an administrator |
| The owner's member ID | Every member |
| Member key (`m_…`) and Discord user ID | Every member |
| `generation` of each membership, needed to act on it | The owner, and members who may edit roles, kick or time out |
| Channels and forum settings | Members who may see the channel |
| Categories | Members who see a channel in it. Also empty ones for the owner, `ADMINISTRATOR` and `MANAGE_CHANNELS`, if they may see the category |
| `revision` of roles and channels | Only the owner, because it also counts hidden changes |

The Discord user ID is the one in the signed proof at sign-in. A member who joined before proofs carried it has none until they sign in again. The proof has no user name or avatar. A desktop app can ask the sign-in service for them as a [second signed statement](../services/identity/discord-identity.md#profile-statement), and the directory passes them to clients that the host's worker knows to ask for. They are what the community claims: the member's details say so, and only the Discord ID tells people apart. A picture is only Discord's ID of it, and the client loads it from Discord's own picture server. The Discord ID is never used to decide what someone may do.

Channels are sent in order without their positions, because gaps would show where hidden channels are.

## Sections and digests

The directory has 66 sections, in this order: the head, the newest message IDs, and 64 groups of members. A member's group is the place of the first character after `m_` in `A-Z a-z 0-9 - _`. That character is random, so the groups are about equal.

Each section has a digest of 16 base64url characters. It covers exactly what this member receives, with the host and community. A change that a member cannot see therefore changes none of their digests. Sixteen `A` characters stand for an empty group and for a section the client does not have.

The client sends the 66 digests that it holds, without separators, as `?known=`. It leaves the parameter out if it has none. The answer is one of:

```json
{"version": 1, "unchanged": true}
```

```json
{
  "version": 1,
  "digests": "…1,056 characters…",
  "head": {
    "owner": "m_…",
    "can": {"manageCommunity": false, "manageRoles": false, "manageChannels": false, "editChannels": false, "managePermissions": false, "moderate": false, "kick": false, "ban": false, "editRoles": false, "viewAuditLog": false},
    "roles": [{"id": "mods", "name": "Mods", "position": 1, "color": "#ff0000", "hoist": true}],
    "channels": [
      {"id": "games", "name": "Games", "type": "category"},
      {"id": "general", "name": "general", "type": "text", "categoryId": "games", "topic": null, "slowmode": 0, "canSend": true, "canAttach": true, "canReact": true}
    ]
  },
  "latest": {"general": "msg-7"},
  "buckets": [{"index": 26, "members": [{"id": "m_a…", "roleIds": ["mods"], "discordId": "175928847299117063"}]}]
}
```

- `head` and `latest` are present exactly when their digest differs from the one the client sent.
- `buckets` has the groups that differ, up to 512 KiB. If some are still missing, the client asks again with the digests it now holds. A group that became empty is not sent.
- The client shows the directory only when all 66 digests match one answer, so it never mixes two versions. It gives up after 16 requests and keeps the last complete directory.

A member may also have `username`, `global_name` and `avatar`, as their own sign-in [told them](../services/identity/discord-identity.md#profile-statement). They are text from outside, and `discordId` alone says who somebody is.

The head also has `"timedOutUntil": 1800000000000`, in Unix milliseconds, while this member is timed out. Everything in `can` and every right in `channels` is `false` then. Nobody else sees it here. A gateway from before this field refuses the directory of a timed-out member, so update the gateway together with the worker.

`canReact` of a text or announcement channel says whether this member may add an emoji that nobody has used on the message yet (`ADD_REACTIONS`). Joining an existing one needs only access to the history. A worker from before this field leaves it out. A gateway from before it refuses the directory, so update the gateway before or together with the worker.

`canMentionAll` of a text or announcement channel says whether this member's posts there may mention roles and `@everyone` (`MENTION_EVERYONE` and the right to post). Only an answer to `roleIds=true` has it, beside each role's `discordId`. A worker from before this field leaves it out, and then a client offers neither. A gateway from before it refuses such an answer, so update the gateway before or together with the worker.

A channel of the type `stage` has `canConnect`, `canRequestToSpeak` and `canModerateStage`, and no `canSpeak`, because nobody speaks there by `SPEAK`. Clients skip a channel of a type that they do not know. A gateway from before stages refuses a directory with one, so update it before the first stage is created.

With `"threadRights": {"version": 1}` in the metadata, `?threadRights=true` adds four rights to every text and announcement channel, and to no other. It goes together with `known` and `roleIds=true`, in any order. Ask for it in every request or in none, because the digests of both answers differ.

| Field | What this member may do there |
| --- | --- |
| `canCreatePublicThreads` | Start a public thread (`CREATE_PUBLIC_THREADS`). In an announcement channel only from a message |
| `canCreatePrivateThreads` | Start a private thread (`CREATE_PRIVATE_THREADS`). Always `false` in an announcement channel |
| `canSendInThreads` | Write in the threads that they see (`SEND_MESSAGES_IN_THREADS`). Starting one needs it too, so without it the first two are `false` |
| `canManageThreads` | See, lock, close and change the threads of others, also private ones (`MANAGE_THREADS`) |

They do not say whether a thread is locked, and whoever started a thread may close it without `canManageThreads`. A host without the capability answers 404 to `threadRights=true`.

With `voiceChatV2` in the metadata, `?streamRights=true` adds `canStream` to every voice channel in the same way: whether this member may share a [camera or screen](voice-chat.md#version-2-camera-and-screen) there. The host decides again at each `join`.

Each role also has `icon`, the hash of a picture, and `emoji`, a Unicode emoji. At least one of them is null. [Role icons](expressions.md#role-icons) says where the picture is. A gateway sends them if the metadata has `memberRoleIcons`.

The head has `banner`, the hash of the [banner](expressions.md#the-banner) or null, if the metadata has `memberBanner`.

`can` says what the host accepts from this member today. It helps a client decide which controls to show. The host checks every change again.

`editChannels` allows changing single channels, and `manageChannels` replacing the whole list, which only the owner may do. A client from before `editChannels` expects a `revision` with `manageChannels` and refuses the directory without it, so the two stay apart.

`viewAuditLog` allows reading the [audit log](audit-log.md). A gateway from before it refuses the directory, as with `editRoles`.

`createExpressions` allows adding emoji and stickers and changing one's own, and `manageExpressions` changing those of everybody. Both are false during a timeout. A gateway asks the worker for them together with the icons of roles, so an older one is not affected. Without them, a client offers no changes.

`editRoles` allows scoped role changes, and `manageRoles` still identifies the owner. A gateway from before `editRoles` refuses the new directory shape, so update the gateway before or together with the worker.

## Adding to version 1

Hosts and clients update at different times. A host may add to version 1 what an older client can ignore:

- A field in the answer, `head`, `can`, a role, a channel, a forum, a tag or a member. A client reads only the fields it knows and passes on none of the others.
- A kind of channel. A client leaves out kinds that it does not know.

A field listed above keeps its name, type and limits, and stays present. A client refuses an answer without it. A right that was added to `can` later counts as not given where it is missing.

Anything else needs version 2: a changed meaning, a removed field, another way to divide the sections, or something that a client must understand to stay correct. A client that does not know the version uses the older route.

The gateway checks every field that the worker sends and refuses unknown ones, so that nothing reaches a member without a check. Update the worker and gateway together.

## Limits

The directory holds up to 5,000 active members, 250 roles and 200 channels, and one answer is at most 5 MiB. Joining is still limited to 256 members per community, because the lists for ownership transfer and timeouts are not paged yet.

After each change of roles, channels or members, connected clients get an event without content on the live socket. Each waits a random one to two seconds and asks again, so that a large community does not ask all at once. The client accepts a gzip answer to this request only. Its size limit counts the unpacked bytes. The worker keeps the member list in memory between requests. It reads the counters that every join and departure moves inside each transaction, and reads the list again when one has moved, or after a minute.

Two things can show up late or indirectly:

- A member who joined before proofs carried a Discord ID gets it at their next sign-in. That sends no event, so connected clients see it at their next regular read, and up to a minute later if another worker handled the sign-in.
- After a message in any channel, the next read takes longer, because the worker looks up the newest message of each visible channel again. A member who measures this could tell that someone posted somewhere, also in a channel they cannot see, but not where or what.
