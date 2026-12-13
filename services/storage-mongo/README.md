# Private MongoDB membership adapter

This library stores admission decisions. It is not a running service, a login path or a session store. The Phoenix gateway does not call it.

Run `cargo test --locked --manifest-path services/storage-mongo/Cargo.toml` from the repository root. That workspace pins the [official Rust driver](https://docs.rs/crate/mongodb/3.10.2) (Apache-2.0). Root workspace builds do not include it. The [MongoDB integration workflow](../../.github/workflows/mongo-integration.yml) exercises the adapter on a disposable replica set.

## Calling the store

A trusted host selects the sync client, database and fixed operator origin and community ID. Verify identity, eligibility and consent before calling the store. Use a host-local member ID and hash the encoded invite upstream. Never log invite digests, receipts or database commands.

- `recover` reads without joining. An absent member in a configured scope starts at generation zero. A read failure is never absence.
- `admit` takes the original inactive generation and either direct admission or a scoped invite digest. The [planner](../storage/src/admission.rs) proposes a join. The transaction increments the observed policy counter, debits any valid invite, records the member and receipt, and inserts one audit event. Only a majority-acknowledged commit returns `Committed`. This serializes joins within a scope.
- After a lost response, an exact match with the stored active receipt returns `Retry` with the same generation and no writes. Never refresh the generation, switch methods or infer failure from `CommitUnknown`. Treat all errors as no grant. Neither result authorizes a session.

## Private data contract

Use a complete, validated database on a replica set. The adapter does not initialize policies, issue invites, migrate data or certify a restore. Keys below are embedded BSON `_id` values, in the listed order, with the normal unique index and simple collation. Use only canonical writers. A digest is 32 bytes of generic BSON binary.

| Collection | Key, in order | Other fields |
| --- | --- | --- |
| policies | origin, community | Boolean direct; nonnegative int32 or int64 joins |
| members | origin, community, member | Boolean active; nonnegative int64 generation; receipt only while active |
| invites | origin, community, digest | Boolean revoked; int32 remaining (0 to 1000); int64 expires (Unix milliseconds) |
| audit | member (full member key), generation (int64) | event: joined |

An active receipt contains the previous int64 generation and either `direct: true` or the digest. Retain inactive rows after departure. Before live use, departure must advance the generation, clear the receipt and invalidate sessions atomically. A restore must never roll generations back. The adapter alone cannot distinguish a missing member after an incomplete restore from a first join.
