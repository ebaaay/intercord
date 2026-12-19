# Membership admission

Run `cargo test --workspace` from the repository root with stable Rust. The [crate](src/lib.rs) parses backend names and plans joins and ownership transfers. It has no database driver, running service or session API.

## Reading a plan

The caller must verify identity, issuer, eligibility and consent. [`admission::plan`](src/admission.rs) checks the operator origin, community ID, host-local member, previous generation and join policy. Joining by invitation requires a matching, unexpired invite with uses left. An invalid invite never becomes a direct join.

`None` denies the request. `Retry` matches an active receipt exactly and requires no write. `Commit` proposes a write but reserves nothing.

Generations and timestamps (Unix milliseconds) use nonnegative signed 64-bit values. Generation zero means a confirmed new member, never a failed read. Generation `i64::MAX` is reserved for departure.

## Ownership transfer

[`ownership::plan_transfer`](src/ownership.rs) compares a trusted request with the scoped owner record and both active memberships. Authenticate the actor, verify eligibility and consent, and keep the original membership generations and ownership revision on retries. Neither an administrator role nor operating the host makes someone the owner.

A proposal grants no rights. The Mongo adapter stores one scoped ownership record and exposes the private worker `transfer_ownership` command through the authenticated member gateway at `POST /v1/communities/{id}/ownership/transfer`. Mongo compares the prior owner, both active generations and the ownership revision in one transaction, replaces the owner and writes one audit event. An exact retry returns the committed result without another audit event. The endpoint is owner-only and rejects missing or stale sessions, inactive targets, malformed identities and cross-community IDs. Serialize transfers with departures and advance the revision even when ownership returns to the same member.

## Membership transaction contract

In the [last-use test](src/admission/tests.rs), Alice and Bob both get `Commit` for one remaining invite use. Race those joins on a [replica set](../../docs/server-design.md#two-storage-engines-one-observable-contract). Exactly one must succeed.

Recheck policy, inactive member generation and the full invite at commit, including expiry and revocation. Record membership, receipt, invite use and audit event atomically. Interrupt before commit: no partial state. Lose the reply after commit: an exact retry returns the same generation without spending another invite use. [Restore on a fresh host](../../docs/host-membership-increment.md#milestone-7-recovery) without reviving old sessions.

## Opt-in MongoDB transaction test

The separate [MongoDB integration workflow](../../.github/workflows/mongo-integration.yml) runs the [test package](../../tools/mongo-it/Cargo.toml) against a disposable, loopback-only replica set on a GitHub-hosted runner. It runs automatically only when the private adapter or its harness changes. For changes limited to the default planner, use `workflow_dispatch` to run it manually. The driver is isolated in the separate test workspace and [private membership adapter](../storage-mongo/README.md). Root builds and tests still need no MongoDB installation, credentials or database connection.

The default Phoenix demo does not start the adapter. The [opt-in member gateway](../elixir/gateway/lib/gateway/application.ex) starts it as a private MongoDB worker. The [optional Linux desktop restart test](../storage-mongo/README.md#optional-linux-desktop-restart-test) exercises that connection with synthetic identities, separately from the MongoDB integration workflow.

The workflow tests the private adapter for atomic join, one winner for the last invite use, and retries without another invite debit or audit event. The separate logical restore drill saves the committed synthetic rows from one database snapshot, stops the source replica set and restores them into a fresh replica set. The restored invite counts and retry receipts must still agree, and incomplete snapshots must be rejected before writing.

These tests do not establish production failover, an operator backup format or restore on a fresh Intercord host.
