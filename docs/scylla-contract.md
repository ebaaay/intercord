# ScyllaDB adapter contract

This is the storage contract for a future ScyllaDB adapter. It follows the
public Discord storage evidence and the same observable behavior as the
verified MongoDB adapter. It does not advertise ScyllaDB support until the
adapter and contract suite exist.

## Message history

Partition messages by immutable scope, channel and a static UTC bucket.
Cluster by an unsigned decimal Snowflake or an Intercord sortable ID. The
partition key must remain bounded even for a hot channel.

```sql
CREATE TABLE messages_by_channel_bucket (
    origin text,
    community text,
    channel text,
    bucket date,
    message_id text,
    author text,
    content text,
    created_at timestamp,
    payload_hash text,
    PRIMARY KEY ((origin, community, channel, bucket), message_id)
) WITH CLUSTERING ORDER BY (message_id DESC);
```

The adapter walks buckets through an opaque cursor. It merges pages by
`message_id`, removes duplicates, and returns at most the requested page size.
It never assumes that adjacent buckets are transactionally isolated.

## Nonce reservation

Reserve a nonce with a conditional insert. The reservation stores the stable
message ID, bucket and content hash. An identical retry reads the same result.
A changed payload is a conflict. If the reservation and message write are
interrupted, a repair worker reconciles the reservation with the message row
before acknowledging a retry.

```sql
CREATE TABLE message_nonces (
    origin text,
    community text,
    channel text,
    author text,
    nonce text,
    message_id text,
    bucket date,
    payload_hash text,
    PRIMARY KEY ((origin, community, channel, author), nonce)
);
```

## Edits and deletions

MongoDB changes the message, its nonce receipts, the change log, the limits and
the audit row in one transaction. ScyllaDB has none, so the adapter differs in
these places:

- An `UPDATE` in ScyllaDB creates a missing row. An edit that races a deletion
  would bring back a row with only a key and text, as
  [Discord saw with Cassandra](https://discord.com/blog/how-discord-stores-billions-of-messages).
  Edits and deletions must be conditional on the stored author, and a row
  without an author must read as deleted.
- Keep the deleted row as a marker with its deletion time and its original
  creation time, from which its Discord-shaped ID derives. Do not delete it, or
  its number could be given out again. With Snowflake IDs that risk is gone, but
  replies still need to know that their parent was deleted.
- Take the next number of the change log with a conditional update on one row per
  channel. Partition the log by scope and channel, cluster it by number, and
  split it by number range when it grows.
- `message_limits` already uses one row per member and channel, which a
  conditional update can guard. The limit on posts still counts rows in
  `messages` and needs the change that forum writes need, below.
- Write the receipt first and the effects after it. Each effect can be repeated,
  so a repair worker can finish an interrupted deletion from its receipt.
- Change the message before its row in the log becomes visible. Otherwise a
  client reads the old text, moves past the number and misses the change. A
  reader must also stop at the first missing number, because a higher one can
  become visible earlier. A writer that dies after it took a number leaves a gap
  at which every reader would wait for ever. So the repair worker must fill such a
  number, with the change if its message was changed and with an empty entry
  otherwise, once the writer can no longer act.
- `msg-7` does not say in which day's partition the message is. Edits, deletions
  and replies need a lookup from the number to the partition, or IDs that
  contain the time.
- A deletion finds the receipts of a message and the other messages that show a
  file. Both need their own table, or the nonce stored with the message.
- Insert messages with a conditional write as well. ScyllaDB
  [advises against mixing](https://docs.scylladb.com/manual/stable/features/lwt.html)
  conditional and plain writes to the same rows.

## Reactions

```sql
CREATE TABLE message_reactions (
    origin text,
    community text,
    channel text,
    message_id text,
    counts frozen<list<tuple<text, bigint>>> static,
    member text,
    emojis map<text, timestamp>,
    PRIMARY KEY ((origin, community, channel, message_id), member)
);
```

One partition holds all reactions of a message, at most one row per member. The
static column is the counts row of the MongoDB adapter. A page reads the static
column and the reader's own row.

- MongoDB changes the member's row, the counts, the change log and the limit in
  one transaction. In ScyllaDB, a
  [conditional batch](https://docs.scylladb.com/manual/stable/features/lwt.html)
  within the partition covers the member's row and the counts, on the condition
  that the counts are still what was read. That also keeps the limit of 20
  emoji when two members add different ones at once.
- A moderator who removes one emoji from everybody, or all emoji, changes one row
  per member who reacted, also of former members. That is too much for one batch
  in a large community. So the conditional write changes only the static column:
  it takes the emoji out of the counts and notes the removal under a new number.
  Each entry of a member needs the number that was current when it was added, so
  that readers ignore older entries at once and a later reaction counts again.
  A repair worker deletes the ignored entries afterwards. This needs a static
  `removals frozen<map<text, bigint>>`, and `emojis` must hold the number beside
  the time. A repeated request finds its receipt and removes nothing newer.
- The log row comes after that batch, as for edits. A repeated request finds the
  reaction in place, so the adapter must write a log row that a crash left out.
- The batch cannot check that the message still exists, because that is another
  partition. A deletion marks the message first and then deletes the partition.
  A reaction that slipped in between must be removed by the same repair worker,
  and readers ignore reactions of a deleted message.
- "Who reacted" reads the partition in member order and filters by emoji.
- The limit per member needs a conditional update on one row.

## Pins

```sql
CREATE TABLE message_pins (
    origin text,
    community text,
    channel text,
    message_id text,
    pinned int static,
    last timestamp static,
    member text,
    at timestamp,
    PRIMARY KEY ((origin, community, channel), message_id)
);
```

One partition holds the at most 250 pins of a channel, and a page reads and sorts
it. A conditional batch on `pinned` and `last` keeps the limit and gives each pin
its own time. The log rows come after it, as for reactions. Readers ignore the
pin of a deleted message, and the repair worker removes it.

## Polls

```sql
CREATE TABLE polls (
    origin text,
    community text,
    channel text,
    message_id text,
    question text static,
    answers frozen<list<tuple<text, text>>> static,
    multiple boolean static,
    ends_at timestamp static,
    ended_at timestamp static,
    counts frozen<list<bigint>> static,
    voters bigint static,
    member text,
    chosen frozen<set<int>>,
    at timestamp,
    PRIMARY KEY ((origin, community, channel, message_id), member)
);
```

One partition holds a poll and its votes, at most one row per member. A page reads
the static columns and the reader's own row.

- A vote is a conditional batch of the member's row and the counts, on the
  condition that `counts` and `voters` are what was read and `ended_at` is null.
  The end is a conditional update of `ended_at`. Both are decided in one
  partition, so no vote follows the end.
- The message is in another partition. Write the poll first and the message after
  it, so that nobody sees a poll as plain text. A repair worker removes a poll
  whose message never came. A deletion marks the message first, and readers ignore
  the poll of a deleted message, as for reactions.
- The log row comes after the batch and must be repeatable, as for reactions.

## Mentions

A page needs the mentions of its messages, and counting needs the messages of one
target after a position. So there are two tables: one by channel and message, as
the MongoDB row, and one with the partition (origin, community, target, channel)
and the message as its clustering key. The read state counts at most 100 rows after
the position in the partitions of each target and channel, and a message with two
targets of the member counts once. The second table is written after the message and
can be left behind, so a reader ignores a row whose message is gone or has another
edit time.

## Webhooks

```sql
CREATE TABLE webhooks (
    origin text,
    community text,
    webhook text,
    channel text,
    name text,
    digest blob,
    creator text,
    created_at timestamp,
    PRIMARY KEY ((origin, community), webhook)
);
```

One partition holds the webhooks of a community, and a list reads all of it. The
limit of 15 in a channel needs a conditional update on a counter for that channel.
Removing a channel marks it first and then deletes its webhooks. Readers ignore a
webhook of a removed channel, and a repair worker deletes what is left.

## Bots

```sql
CREATE TABLE bots (
    origin text,
    community text,
    member text,
    name text,
    permissions bigint,
    channels list<text>,
    creator text,
    created_at timestamp,
    PRIMARY KEY ((origin, community), member)
);

CREATE TABLE bot_tokens (
    origin text,
    community text,
    member text,
    digest blob,
    PRIMARY KEY ((origin, community), member)
);
```

Each has one partition for a community. Looking for a token reads all of its
partition, which has at most one row for each bot. A row in `bots` never changes
and is never deleted. MongoDB replaces a token, or ends it with the membership, in
one transaction with the check that a message of the bot makes. Here a new token is
one write to one row, so the old one ends with it. A token that a departure left
behind opens nothing, because every command also asks whether the bot is a member.
A message can still pass if its check came just before. The limit of 5 needs the
same conditional update as the limit of members.

## Message search

MongoDB keeps one `message_search` row per live message, with its author and
different words, and changes it in the transaction of the message. ScyllaDB has
no index over several channels at once and no such transaction. There a separate
search service is fed from the change log.

- It lags behind and can miss an entry, so every hit must be read again: the
  message must exist, contain the words and be in a channel that the member may
  read now. A hit that fails tells the member nothing.
- A deletion must reach the service, and be repeated until it has, because the
  words of a deleted message may not stay there.
- Posts are not in the change log today. They need an entry too, or a second feed.
- Words come from the same function `search_index::tokens`, for storing and for
  asking. After a change of that function, every message must be fed again.
- The service can be made anew from the messages, so it needs no backup. Until
  that has finished, the host offers no search.

## Forum write limits

The limit on forum posts and replies needs its own table, partitioned by
origin, community, channel and actor and ordered by time, newest first. The
burst check reads at most ten rows and slowmode reads the newest one. Both
kinds of write go into the same partition.

MongoDB checks the limit and stores the write in one transaction, and
concurrent writes conflict on the scope counter. ScyllaDB has no such
transaction. The adapter needs a replacement, such as a conditional update on
one row per partition, so that two concurrent writes cannot both pass. An exact
retry must still return its receipt without counting.

## Read state

MongoDB keeps one row per member with a map of channels. That row is one
partition here:

```sql
CREATE TABLE read_states (
    origin text,
    community text,
    member text,
    channel text,
    generation bigint STATIC,
    revision bigint STATIC,
    window_at timestamp STATIC,
    writes int STATIC,
    last_read bigint,
    changed_revision bigint,
    marked_unread boolean,
    unread_revision bigint,
    PRIMARY KEY ((origin, community, member), channel)
);
```

Keep `unread_revision` when the member reads forward, and use zero if it is
absent. Read the partition, then write all changed channels in one batch that is
conditional on `revision`. The batch stays in one partition, so it needs one
lightweight transaction. A departure deletes the channels and raises
`generation` in the same kind of batch. Without a transaction over the
membership row, a mark can still land just after a departure, so readers must
compare `generation` with the membership.

## Settings, channel and role changes

Each change of the community's settings, one channel or one role writes one audit row,
keyed by scope, event and request ID. It is also the receipt: an exact retry by
the same membership returns it, and anything else under that ID conflicts. Look
it up by its full key. The limit of ten changes in ten seconds counts the rows of
one actor and event, so it needs a table like the one for forum writes. MongoDB
saves the change, the receipt and the shared write fence in one transaction. An
adapter must not confirm a change whose receipt may be missing.

## Automatic moderation rules

One row per community with a revision, read by its key for every text that a
member writes. A save replaces it only at the revision that was read, in one
transaction with its receipt, the audit log entries and the shared write fence.
An adapter must refuse texts while it cannot read the row.

## Scheduled events

One partition per community with a row for each of the at most 100 events that
have not ended. A list reads the whole partition. A change replaces the row only at
the revision that was read, in one transaction with its receipt, the audit log
entry and the shared write fence. Interested members can be a set in the row,
because a community has at most 256 members. An adapter without a transaction over
the channels and members must leave out events of a deleted channel and the
interest of former members when it reads.

## Onboarding

One partition per community: one row with the questions, and one for each member
who was asked or has answered. A save replaces the questions only at the revision
that was read, in one transaction with its receipt, the audit log entries and the
shared write fence. An answer is written only for the current membership and at the
revision that was read, and it is deleted with the membership. An adapter without a
transaction over the channels must check the channels again when it reads, as this one
does, and must ignore the answers of an earlier membership.

## Audit log

An entry for people to read, beside the receipt of the action. Partition by scope
and month and cluster by `entry` descending, a time-based number that no other
row counts. A page then reads at most three partitions, from the newest. Give the
rows a time to live of 45 days. MongoDB saves the entry with its action in one
transaction. An adapter must write both in one logged batch or repeat the entry,
under the same number, until it is stored.

## Durable events

Every committed message, channel, role, membership and moderation change gets
a deterministic event ID. Store the outbox by scope and event sequence, then
publish asynchronously with idempotent consumers. Search and Gateway consumers
must retry the same event ID and must recheck current visibility before
returning data.

## Permission and membership rows

Keep member identity composite and bind role assignments and member overrides
to the active membership generation. Store permission masks as decimal strings
or unsigned-compatible text and overrides as separate allow and deny values.
Channel hierarchy uses a parent ID plus an explicit ordered channel list. A
category name never acts as an identity.

## Member profiles

One optional row per scope and member holds the display name, user name and
picture ID from their own sign-in, for one membership generation. Ending the
membership deletes it, and no write may leave a row behind for an ended one.

## Bans

A ban is one row per scope and member, with the Discord ID that their sign-in
proved. A sign-in must find it by either, so the adapter needs a second table
or an equivalent lookup by scope and Discord ID, and both must change together.
A missing or unreadable answer refuses the sign-in. It never means "not banned".

MongoDB stores the ban, the end of the membership, the receipt and a counter
that every join compares in one transaction, so a join that did not see the ban
cannot commit after it. ScyllaDB has no such transaction. The adapter needs a
replacement that keeps this promise: once a ban has been answered, no join or
sign-in that relied on the time before it may be accepted. The same holds for
the moderator. A ban or its removal must fail if they lost the right before it
was stored.

## Migration gate

The adapter remains disabled until it passes the Mongo contract suite for
concurrent nonce reuse, crash recovery, paging across buckets, permission
revocation during replay, event deduplication and restore. A cutover requires
dual-write validation, sampled dual reads, durable checkpoints and an explicit
operator verification of IDs, counts, permissions and attachment references.
