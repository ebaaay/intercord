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
    PRIMARY KEY ((origin, community, member), channel)
);
```

Read the partition, then write all changed channels in one batch that is
conditional on `revision`. The batch stays in one partition, so it needs one
lightweight transaction. A departure deletes the channels and raises
`generation` in the same kind of batch. Without a transaction over the
membership row, a mark can still land just after a departure, so readers must
compare `generation` with the membership.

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

## Migration gate

The adapter remains disabled until it passes the Mongo contract suite for
concurrent nonce reuse, crash recovery, paging across buckets, permission
revocation during replay, event deduplication and restore. A cutover requires
dual-write validation, sampled dual reads, durable checkpoints and an explicit
operator verification of IDs, counts, permissions and attachment references.
