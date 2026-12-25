# Storage decisions

Intercord uses MongoDB as the canonical storage adapter for the current
deployment. ScyllaDB remains the planned scale adapter. The logical contract is
kept as similar as possible so moving the message and event workloads later
does not require changing membership, role, channel, ownership or gateway APIs.

## Current adapter

MongoDB is the right current adapter for the small-host deployment because the
membership and ownership operations need multi-document
authorization fences, compare-and-swap revisions, audit records and restore
verification. A replica set supplies the transaction and majority-write
semantics already covered by the real Debian tests.

MongoDB follows the Scylla logical shape even where the physical implementation
differs.

- Messages use a scoped channel key and a sortable immutable message ID.
- Nonce reservations store the channel, author, nonce, stable message ID and
  payload hash.
- Membership rows are scoped by immutable origin, community ID and host-local
  member identity. The later role and channel aggregates will bind assignments
  to membership generations.
- Permissions use decimal unsigned-compatible masks and separate allow and deny
  overrides.
- Durable changes will feed one deterministic outbox event contract before
  search and broad Gateway projections are added.

## Planned Scylla adapter

ScyllaDB will partition message history by origin, community, channel and a
static time bucket, then cluster by the sortable message ID. Conditional nonce
reservations will preserve exact retries. It will not replace MongoDB until it
passes the same contract suite for concurrent retries, crash recovery, paging,
permission revocation, event deduplication and restore.

The physical differences are limited to partition walks, conditional writes,
repair workers and asynchronous projections. The public API, authorization
rules, IDs, nonce semantics, permission model and event identifiers stay the
same.

Voice room leases and SFU seats are control-plane state. They must use the
same MongoDB authorization fences as membership, roles and channels before a
future media service is advertised. RTP/DTLS state is ephemeral and is never
a second durable membership authority.

## Cutover requirements

A storage cutover requires an explicit export, dual-write validation, sampled
dual reads, durable checkpoints and verification of IDs, counts, permissions,
audit records and attachment references. Changing `STORAGE_BACKEND` alone never
migrates or repairs data. A host advertises ScyllaDB support only after the
adapter and restore drill pass on real infrastructure.
