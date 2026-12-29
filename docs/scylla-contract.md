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
- Keep the deleted row as a marker with its deletion time. Do not delete it, or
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

## Settings and channel changes

Each change of the community's settings or of one channel writes one audit row,
keyed by scope, event and request ID. It is also the receipt: an exact retry by
the same membership returns it, and anything else under that ID conflicts. Look
it up by its full key. The limit of ten changes in ten seconds counts the rows of
one actor and event, so it needs a table like the one for forum writes. MongoDB
saves the change, the receipt and the shared write fence in one transaction. An
adapter must not confirm a change whose receipt may be missing.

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
