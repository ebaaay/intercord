# Finding and hosting external communities

This is a proposed protocol for the Vencord plugin. The examples use reserved domains. No registry or DNS service is live.

## Joining by name

A member types games.example or games.example/retro. The plugin normalizes the DNS name and looks up https://games.example/.well-known/communities over ordinary HTTPS. The bare domain selects the default community. A path selects a lowercase ASCII slug. A host can run multiple communities on one installation. A single-community host may choose its slug at setup and explicitly retain old names for links made by older releases.

Example discovery response

```json
{
  "version": 1,
  "origin": "https://chat.host.example",
  "default": "retro",
  "communities": {
    "retro": "0194ad36-298f-7b7a-aee5-a860e50fef23"
  }
}
```

1. Fetch anonymously. Use a fixed path and HTTPS on port 443, a short timeout, a 16 KiB limit and no redirects. Reject malformed hosts, credentials, IP literals and unsupported versions. Normalize international names to ASCII and display the canonical domain. Restrict connections to public addresses, including after resolution changes. Enforce the address policy where the connection is actually made. A renderer-only URL check cannot guarantee this.
2. Validate the origin as a bare HTTPS origin under the same network rules. Derive /v1 and wss://chat.host.example/v1/gateway from that origin. Fetch public community metadata at /v1/communities/{id} and verify the ID. Show the domain, operator origin and community name before consent. Discovery never grants membership.
3. Key local data by account, canonical discovery domain and immutable community ID. Treat the slug as mutable. Bind login assertions to the approved origin and community ID. Never forward credentials on redirects. Use separate credentials for each host. Require fresh approval on origin changes. A changed ID means a different community. For stronger continuity across domain transfers, pin a community signing key on first join and require a signed rotation or explicit trust reset.

Sidebar entries, bookmarks and invite links may retain an older slug. A host
that changes its configured name can publish the old name as an explicit alias
for the same community ID, so those addresses do not create a second identity.
4. Cache discovery for up to five minutes. If lookup fails, keep the community in the sidebar as offline. Never silently switch to another directory entry.

Only publish communities intended to be discoverable. For private groups, use an unlisted ID and an expiring invite secret in a link fragment. Redeem the secret through a POST body after consent. Keep it out of discovery, logs and referrers. Enforce use limits atomically. A leaked ID conveys no privileges.

**Short names.** Offer an optional naming directory that maps a unique handle such as @retro to a verified domain and community ID. Verify control using a random DNS TXT challenge, renew periodically and protect handle transfers. Display names can collide. Direct domain joins must continue working during a directory outage. This naming directory is separate from the account directory described in [account-directory.md](account-directory.md), which only remembers a person's community bookmarks. A shared OAuth outage can still block new logins.

**Hosting.** A host can serve the tiny discovery file from a static website while another provider runs the application. A project-operated subdomain can serve people without domains. Moving providers requires restoring the community database, attachments and keys, updating the discovery file and reauthorizing the new origin. Domain ownership alone does not transfer data. This design borrows [Matrix discovery](https://spec.matrix.org/latest/server-server-api/#resolving-server-names). It does not require server-to-server federation.

## Service responsibilities

- The TypeScript plugin renders the sidebar, channel browser and chat. It separates external content from Discord data and never loads code from a host.
- Elixir/Phoenix handles REST, socket sessions, membership checks, moderation, rate limits and event delivery. Use supervised processes for active communities. Keep durable state out of process memory.
- The next durable-roles slice will use one revisioned aggregate for the bounded `general` channel slice. Its Mongo worker will validate assignments and permission overwrites against active membership generations and resolve history and post permissions inside the same transaction as the operation.
- Rust owns database access behind a private interface. Only the host selects STORAGE_BACKEND=mongodb or STORAGE_BACKEND=scylladb. Avoid browser access to database credentials. Use the official [MongoDB](https://www.mongodb.com/docs/drivers/rust/current/) and [ScyllaDB](https://rust-driver.docs.scylladb.com/stable/) Rust drivers.
- Object storage holds attachments. Issue short-lived downloads after checking access. Search and thumbnails are derived data with separate access checks.

## Two storage engines, one observable contract

| Operation | MongoDB | ScyllaDB |
|---|---|---|
| Read history | Compound index on community, channel and ordered message ID | Partition by community, channel and time bucket. Cluster by ordered message ID and walk earlier buckets as needed |
| Retry a send | Unique index on community, channel, author and nonce. Store a payload hash | Conditional insert reserves that key with stable message ID, bucket and payload hash. Retries complete the same write after interruption |
| Create a forum post | Transaction creates thread, starter message and event on a replica set | Reserve post ID, store starter and thread metadata together in one partition, then publish the listing asynchronously. Repair missing listings from durable creation records |
| Deliver events | Transactional outbox on a replica set | Reconcile durable writes into projections using deterministic event IDs. Do not assume cross-partition isolation |

Use a server-assigned stable ordering key and opaque cursors. Reject nonce reuse with changed content. Acknowledge only durable writes. Events may repeat, so clients deduplicate by ID. Fail closed when current membership or permission state cannot be verified. Keep permission reads authoritative even when forum lists or search results lag.

MongoDB is the recommended small-host option with a replica set for [transactions](https://www.mongodb.com/docs/manual/core/transactions/). ScyllaDB suits operators prepared to manage partitioning and repair. Its [batch isolation](https://docs.scylladb.com/manual/stable/cql/dml/batch.html) is limited to one partition. Switching an existing host requires an explicit export, import and verification of IDs, counts, permissions and attachment references before cutover. Changing the setting alone does not migrate data.

Run the same contract suite on both engines. Include concurrent nonce reuse, crash recovery between writes, paging across bucket boundaries, interrupted forum creation, deleted posts, revoked access during replay, and backup restore. Test capability parity before advertising both adapters as supported.

The proposed ScyllaDB tables and migration gate are documented in
[scylla-contract.md](scylla-contract.md). The repository currently verifies
MongoDB only. ScyllaDB remains disabled until its adapter passes the shared
contract suite.

The selected deployment strategy is documented in [storage-decisions.md](storage-decisions.md). MongoDB is canonical now, while ScyllaDB is a later adapter with the same logical contract.

## Channels and posts

The first durable channel slice stores channel metadata in the same revisioned
role and permission aggregate. Categories, text channels and announcement
channels have stable IDs, explicit positions, optional category parents,
 bounded topics, slowmode and explicit permission mode. Owner-only replacement
uses the same Mongo transaction fence as role changes. Member history and post
commands now resolve this aggregate by channel ID. Posting in an announcement
channel needs `MANAGE_MESSAGES` as well as `SEND_MESSAGES`. The directory is filtered by
permission, catalog changes are announced live, and the worker enforces
slowmode for text messages, forum posts and forum replies inside the write
transaction.

| Type | Behavior |
|---|---|
| Category | Groups channels and supplies synced permission defaults |
| Text | Ordered messages, reactions, replies, pins and optional threads |
| Announcement | Restrict publishing by role. Cross-host following is a later feature |
| Forum | Searchable public and private threads with guidelines, tags, sorting, pinned posts, locks and archiving |
| Media | Same post model with an attachment-first gallery and previews |
| Voice | Joinable real-time room with associated text chat |
| Stage | Moderated voice with speakers, audience and requests to speak |

Following [Discord threads](https://docs.discord.com/developers/topics/threads) and [channel fields](https://docs.discord.com/developers/resources/channel), forum and media parents contain posts. Each post is a thread with a title, starter message, applied tag IDs and replies. Keep allowed tags on the parent. Store reply count, latest activity and preview as rebuildable projections. Ordinary text threads can reference an existing message.

- POST /v1/channels/{id}/posts accepts title, tags, starter content, attachments, optional visibility (`public` or `private`) and nonce. Validate tag membership, required tags and create-post permission. Never show a post without its starter. A private thread is visible only to its author and moderators.
- GET /v1/channels/{id}/posts supports tag and visibility filters, latest activity or creation order, and a cursor with an ID tie-breaker. Public lists exclude private threads; private lists return only the caller's authored private threads to non-moderators and all private threads to moderators.
- POST /v1/threads/{id}/messages requires reply permission and an accessible parent and thread. Reject direct message sends to forum parents. Missing or inaccessible private threads return not found without disclosing whether they exist. Locked threads require moderation to reopen.
- PATCH /v1/threads/{id} checks each requested action separately. Only authorized moderators can pin, lock or apply restricted tags.
- Deliver thread events, search hits, badges, attachment previews and counts only to users who can currently view the parent and thread.
- Voice uses a separate authenticated control plane and an isolated SFU/TURN media service. The first slice uses transport encryption through the SFU and does not claim operator-resistant E2EE. See [the voice contract](voice-chat.md).

Members read and change messages below
`/v1/communities/{community}/channels/{channel}/messages`. A host offers these
routes with `"memberMessageActions": {"version": 1}` in the community metadata.

- `GET` returns the newest 50 messages, or with `cursor` the 50 before it.
  Messages can have `replyTo`, `parentDeleted` and `editedAt`. `canManage` says
  whether the member may delete the messages of others, and `change` is an
  opaque marker of the channel's last edit, deletion or changed reaction. With that marker in
  `since`, the answer also has the current state of every message that changed
  after it, in
  `updated` and `deleted`. `reset` means that the client must drop its older
  pages.
- `GET` with `around=msg-7` returns that message and the ones next to it, on hosts
  with `"memberMessageWindow": {"version": 1}`. `limit` is 1 to 50, and 50 without
  it. The message is in the middle, unless the channel begins or ends nearby. Then
  the other side fills the page. `nextCursor` leads to older messages with `cursor`,
  and `newerCursor` to newer ones with `after`. Each is null at its end of the
  channel. A page with `after` starts with the message that follows the cursor,
  takes the same `limit`, and has `newerCursor` but no `nextCursor`. Once that is
  null, the reader has reached the newest message. A message that was deleted, is in
  another channel or never existed is 404 each time. `since` and `with` work as on
  the other pages.
- `POST` takes `content`, `nonce`, optional `attachments` and optional `replyTo`.
- `PATCH /{message}` takes `content` and `nonce`. Only the author may edit.
- `DELETE /{message}` takes `nonce` and answers 204. The author and members with
  `MANAGE_MESSAGES` may delete.

A host with `"memberSearch": {"version": 1}` in community metadata accepts
`POST /v1/communities/{id}/search` with a member bearer and a JSON body.
Discord's search GET puts the words in the URL. This route uses a POST body
to keep them out of URL logs. Supply `content` (up to
1,024 characters and ten distinct indexed words), `author` (a host-local
`m_…` member ID), or both. Optional `channel` restricts the search to one text
or announcement channel. The worker checks access again on every page.
A hidden or missing channel returns 403. A worker without budgeted search returns 404.
More than ten distinct indexed words returns 422 with code
`search_too_many_words` and an `error` message that the client can display.

The response contains `messages` (up to 25 history messages with their
`channel`, newest first), `total` (hits counted from this page onward),
`atLeast` (true when the count is a lower bound), and `next`. Send the
`next` object (`at` in milliseconds, `channel`, and `message`) as `before`
in the next request. Continue even if a page is empty and stop when `next`
is null. Offsets, exact phrases, and relevance sorting are unavailable.

Each member can search five times in any ten-second window across all their
sessions. A 429 includes whole seconds in `Retry-After` and Discord's JSON
fields `message`, `retry_after` (seconds), and `global: false`. Other v1 routes return
`retryAfterMs` and `reason`.

Reactions are below `/{message}/reactions`, on hosts with
`"memberMessageReactions": {"version": 1}`. An emoji in a path is
percent-encoded.

- `GET` on the messages takes `with=reactions`. A message with reactions then has
  `"reactions": [{"emoji": "👍", "count": 2, "me": true}]`, in the order of first
  use. Without `with`, nothing mentions them. A page can be shorter than 50
  messages to fit the response limit. Continue with its `nextCursor`.
- `with=stickers` adds the [stickers](expressions.md#in-messages) of a message.
- `PUT /{emoji}/@me` and `DELETE /{emoji}/@me` add and remove the member's own
  reaction, without a body. The first use of an emoji on a message needs
  `ADD_REACTIONS`. Joining an existing emoji requires channel history access.
  During a timeout, members can remove their own reactions and read who reacted.
  With 20 different emoji on the message, another is 409.
- `DELETE /{emoji}/{member}`, `DELETE /{emoji}` and `DELETE` on `/reactions`
  itself need `MANAGE_MESSAGES` and take `nonce`.
- `GET /{emoji}` names up to 100 `members` who reacted. If `more` is true, pass the
  last of them in `after`.

Each write answers with the message's reactions, and is announced as an `update`
if it changed something.

Repeating a request with the same nonce changes nothing. A missing or deleted
message is 404, 429 says how long to wait, and 403 refuses one action without ending the session.

On the live socket at `/v1/communities/{community}/channels/live`, a client names
the channel it shows with `{"op":"watch","channel":"general"}`. The host answers
`watching`, or `unwatched` if the member may not read the channel, and then sends
`{"op":"message","channel":"general","kind":"create"}`, or `update` or `delete`.
These notices have no content, author or message ID. The worker checks the
session and the channel before each one, and again after every change of roles,
channels or members. Notices that arrive close together are combined, up to two
times a second.

A host with `"memberTyping": {"version": 1}` in its metadata also says who is
typing. A client that wants this watches with
`{"op":"watch","channel":"general","typing":true}`. It sends
`{"op":"typing","channel":"general"}` while its member types, and receives
`{"op":"typing","channel":"general","members":["m_…"]}` with at most ten members.
A mark lasts ten seconds in the client, or until a message of that member arrives.
Nothing announces its end. The writer needs the right to post, which the worker
checks at most once a minute and again after every change of roles, channels or
members. A reader gets marks only if a check in the last minute has allowed the
channel, and none while a change is being checked. A mark that waits when a change
is announced is dropped. Marks can still pass for up to a minute after a right has
ended without an announcement: through another gateway, directly in the database,
because a sign-in expired, or because a change whose result was unclear was saved
after it had been announced. On a host with voice chat a change is announced only
after the voice seats have been checked, which a slow worker can delay by about
five seconds. A socket passes on one mark in five seconds and receives one frame
a second. Nothing is stored. Members on other gateways don't see the mark, and
forum threads have none.

All sockets of a gateway share one queue for these checks, about 30 a second, so
that they never crowd out reads and posts. The price is delay on a busy host.
Measured with everyone in one channel on a 4-core machine: with 240 sockets the
last client heard of a change after 8 to 10 seconds, with 1,000 after 35 to 40,
while reads and posts of others were answered as usual. After a message only the
sockets that watch its channel wait for a turn. After a change of roles, channels
or members every socket that watches a channel does.

Turns go in rounds. In one round each channel gets at most one turn, and so does
each member, however many sockets and channels they have. What is left over waits
for the next round, and nobody is passed over for good. A client that has just
named a channel goes ahead, but at most every second time. Measured with 60 members
in one channel and one member who watches 20 busy ones: the last of the 60 heard of
a message after 3.8 seconds, and after 1.9 without that member.

**What still shows between channels.** A notice waits for about one check, a
thirtieth of a second, for each other channel in which someone waits at that
moment, and for as many again while clients open channels. That includes channels
that the member may not see. Someone who measures the delay of many notices can
therefore learn that something happens elsewhere on the host, but not where, what,
or how many people watch. Measured with one hidden busy channel and 40 watchers:
usually 72 instead of 36 milliseconds, and 103 at most. Requests that share the
storage worker show the same.

A member can have 20 live sockets, all sign-ins together. One more is closed with
1013. The client then reads by polling and tries again, each time later, up to
every 30 seconds.

A member can send 600 frames in 60 seconds, all live sockets together, and a
guest as many on each socket. Every frame counts, also a ping or one that the
host does not know, and so does opening a socket. The next one ends its
connection with 4008, the code Discord uses for its own limit of 120 on each
connection. The client connects again as after a lost connection. It sends a
ping every 15 seconds and two frames when it changes the channel, so this leaves
room for about five changes a second for a whole minute.

A client also reads its
channel once a minute, in case a notice was lost or came to another gateway.
After a notice or a reconnect the client asks with `since`, so nothing is lost,
only late. When a member signs out, or a replaced
bearer is used again and that ends the sign-in, its sockets close at once. The older `/v1/channels/{channel}/messages` routes keep their exact
answers for older clients, without replies, edits or deleted messages.

Uploads need `ATTACH_FILES`, and only the uploader can read a file before a message uses it.

Private attachments use the same host session and channel permission checks as
messages. Uploads are bounded to 8 MiB, stored with scoped metadata and an
`att-` identifier of their own, and returned only through an authenticated
retrieval route. The wire contract does not expose object-store credentials.

A host whose metadata has `attachmentThumbnails.version` 1 also answers
`GET /v1/communities/{community}/attachments/{attachment}/thumbnail` with a PNG
or JPEG of at most 512 by 512 pixels, made by the
[thumbnail service](../services/media/README.md). Every request first passes the
same checks as a download of that file, and a refusal is the same. The answer has
`no-store`, and its type comes from the service, not from the upload. The gateway
keeps up to 16 MiB of thumbnails in memory by the SHA-256 of the file, and none
on disk. One can stay there after its message is deleted, until others need the
room or the gateway restarts, but nobody can get it. Without a thumbnail a client
shows the original:

| Status | Meaning |
| --- | --- |
| 404 | This host makes no thumbnails, or the ID is malformed |
| 415 | The upload does not say PNG, JPEG or WebP |
| 422 | The service refused this image or came to no result. An image without a result gets one more try, five minutes later |
| 429 | Too many wait, or this member waits for another thumbnail. It has `burst` and two seconds, as for an upload. Ask for one at a time |
| 503 | The service or the storage worker does not answer |

The service makes one image at a time. A change of the community's picture goes
before all thumbnails that wait, and thumbnails of links come last. It still waits
for the image that the service has already.

A host with `"attachmentDimensions": {"version": 1}` in the community metadata
accepts `dimensions` in the `with` list of `GET /messages`. An attachment whose
dimensions are known then also has `width` and `height`, in pixels as the
picture is shown, after its EXIF orientation. Chromium does not turn a WebP, so
its orientation does not count. Without `with`, nothing mentions them. Pictures
from before this, and those that the host could not measure, have none, so a
client must do without them. Dimensions do not say that a client can show the
picture: animated ones and ones above the client's own limits have them too.

A host with `"linkPreviews": {"version": 1}` in the community metadata accepts
`embeds` in the `with` list of `GET /messages`. It offers this only while its
operator lets it contact linked sites. A message can then have `embeds`, a list
with one card in the shape of Discord's: `type` (`link`), `url`, and at least one
of `title`, `description` and `provider` with its `name`. All of it is the site's
own word, so a client shows it as plain text. The card comes after the message, as
a change of it, and is no edit. The author needs `EMBED_LINKS`. A card that
the host or a client cannot accept is left out, and its message stays.

A card can have a `thumbnail` with a `hash`, `width` and `height`. It has no
address, because a client must never load anything from the linked site. The bytes
are at `/v1/communities/{community}/card-pictures/{channel}/{message}/{hash}` for
whoever can read the message at that moment: a PNG or JPEG of at most 128 by 128
pixels and 70 KiB. Any other hash than that of the present card is a 404.

The authenticated member API exposes forum threads through
`/v1/communities/{community}/forums/{channel}/threads` for listing and creating
posts, `/v1/communities/{community}/threads/{thread}` for a thread detail or
moderator update, and `/v1/communities/{community}/threads/{thread}/messages`
for replies. Every route requires the current host session. Lists default to
public threads; the optional visibility filter selects public or private
threads. Private threads are readable and writable only by their author or a
moderator, subject to the existing channel permissions. Lists exclude archived
threads by default; the explicit archived filter is moderator-only. Opaque
cursors are bound to channel, tag, sort, archived and visibility state.

A host whose metadata has `forumPagination.version` 1 also answers
`GET /v1/communities/{community}/threads/{thread}?limit=50`, with an optional
`cursor`. The reply has `thread`, `starter`, `messages` (up to 50 replies in
ascending order, never the starter) and `nextCursor`, which is null once no
older reply exists. The cursor is opaque and signed for one origin, community,
thread and member. It marks a position and grants no access. The same route
without a query keeps returning the first 200 messages for older clients. A
thread that does not exist, a private one of someone else and one in a channel
that the member cannot read all return the same 404 instead of a session-revoking
403. Mutation responses carry the durable thread or message and the replay
marker is consumed inside the gateway contract. Malformed query, request or
worker data fails closed before any response is returned.

A host whose metadata has `privateThreads.version` 1 also has private threads in
text channels, on the same routes: `forums/{channel}/threads` with
`"visibility": "private"`, `"tags": []` and optionally `"invitable": false`. Such
a thread has `invitable`, which `PATCH` changes like `locked` and `archived`. Only
its members and whoever has `MANAGE_THREADS` see it. For everybody else each route
answers the 404 of a thread that does not exist. Below `threads/{thread}`:

| Route | Body | Answer |
| --- | --- | --- |
| `GET members` | | `members` with `id` and `addedAt`, `canAdd`, `canRemove` |
| `GET members/{member}` | | `id` and `membership`. 403 for whoever may change nobody |
| `PUT members/{member}` | `membership`, `requestId` | `changed` |
| `DELETE members/{member}` | `membership`, `requestId` | `changed` |
| `DELETE members/@me` | `requestId` | `changed` |

`membership` names the person's present membership of the community. Read it when
somebody is chosen and send it with the invite: 409 means that they left and came
back since. It is opaque, only valid for this thread and person, and different
each time, because the number inside says how often somebody has left. After a
lost answer, repeat the same body. The first answer comes again. 429 without a wait
means that the thread has its 100 members.

With `threadAutoArchive.version` 1, which a host has after its operator's `--upgrade`,
threads of text and announcement channels close after a time without activity:

- `autoArchive` in the body of a start or a `PATCH` is that time in minutes, one of
  60, 1440, 4320 and 10080. A start without it gets 1440. The author and whoever has
  `MANAGE_THREADS` change it, in a locked thread only the latter. Another number, and
  any in a forum, answers 422.
- `?autoArchive=true` on any route that answers with threads (list, detail, start,
  reply and `PATCH`) adds `autoArchive` to each thread that has such a time. Without
  the parameter nobody gets it, because older clients refuse unknown fields. Threads
  from before the upgrade have none.

A thread that closes by itself sends no notice, and is `archived` in the next answer.
Messages, opening it again and another duration start the time again.

With `messageThreads.version` 1 a public thread can start from a message of a text
channel, and in an announcement channel it has to:

- `"source": "msg-7"` in the body of a start names the message. 403 means a
  missing right or a channel that the member cannot read, also one that does not
  exist, 404 that the message is gone, 409 that it has a thread, also if it is gone
  by now, or that the nonce was used for another start, and 422 that a source is missing in an
  announcement channel or that the thread would be private.
- `?source=true` on the same routes as `autoArchive=true`, also together with it, adds
  `sourceId` to each thread that started from a message.
- `with=threads` on `channels/{channel}/messages`, also in a list with others, adds
  `thread` to each message that started one: the whole thread as above, with
  `sourceId` and `autoArchive`. The start counts as a change of the message, so
  clients that watch the channel hear of it and `since` brings it. Later changes of
  the thread do not, so only its ID and title are sure to be current. Deleting the
  message leaves the thread.

With `privateThreadNotices.version` 1 the live socket at `channels/live` tells the
members of a private thread about it, and nobody else:

- `{"op":"threads"}`, once on each connection, asks for
  `{"op":"thread","thread":"thread-1","channel":"general","message":"fmsg-2"}` after
  a new message. Without `message` the member was added. The writer's own devices and
  moderators who are not in the thread hear nothing. It does not say whether the
  message mentions the member.
- `{"op":"watch","thread":"thread-1"}` watches a thread in place of a channel. The
  host answers `watching` or `unwatched` with `thread`, and then sends
  `{"op":"message","thread":"thread-1","kind":"create"}` for a reply, or `update` when
  its state or members changed. `unwatched` is also the answer for a thread that does
  not exist, and comes when the member has lost it. A moderator can watch as well.

The host asks the database who may hear of it before each notice. Notices can get
lost or come twice, so clients also read the list now and then.

A message, forum post or reply that the write limit or slowmode refuses
answers 429 with `{"error": "Too Many Requests", "retryAfterMs", "reason"}`.
`retryAfterMs` is the wait in milliseconds, at most six hours. It is too short
if the last write was stamped ahead of the clock, and the next refusal then
names what is left. `reason` is `slowmode` or `burst`, whichever ends later.
`Retry-After` has the same wait in whole seconds, rounded up. Nothing is stored,
and the same nonce may be sent again after the wait. Hosts from before this send
only `error`.

The members of a community share the time of its one storage worker. The gateway
measures how long each command takes, and next comes the waiting command of the
member who had the least time while the line was there. All sign-ins of a member
count together. The gateway's own checks, posts and sign-in, page reads, and long
commands such as the member directory share the time first. Long ones get a
smaller part while others wait, and bearers that the worker has not named the
smallest.

In each of these groups one member can have 31 commands waiting, and fewer while
many wait. One command of each group always finds a place, so what a member reads
does not refuse their post or their call. A command beyond the limit is not sent
to the worker and answers 429 with `burst` and an estimate of when there is a
place again, on `/api/v10` with Discord's body. One device rarely gets there.
Several devices of a member, or many members who open the community at the same
moment, can.

An upload answers the same 429, with `burst` and two seconds, while its member
already has two uploads in progress or the community has four. The gateway
decides this before it reads the file, because each upload takes several times
its size in memory. A client may stop sending when it gets the answer. A
slow line has 45 seconds to deliver a file, and each 512 KiB of it have to
arrive within 15 seconds. An upload that takes longer than 90 seconds in all is
cut off. A web server in front that passes on only complete files lets
slower lines take their time.

A signed-in guild snapshot, `GET /api/v10/guilds/{id}`, answers Discord's 429
body with `retry_after` in seconds, and `Retry-After` rounded up. One member
gets a snapshot every two seconds. All members of a community together get one
at a time, followed by a pause of three times as long as it took, so snapshots
leave the storage worker at least three quarters of its time. Members who come
too early get different times, and those who were given a time go ahead of those
who ask again. A client waits for that time and then repeats the request.

Start with direct domain joins, login, text, roles and forum posts. Prove one complete end-to-end path on MongoDB, then run the same tests on ScyllaDB. Add media previews, directory handles and voice after the core permissions and recovery tests pass.
