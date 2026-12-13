# Membership admission

Run `cargo test --workspace` from the repository root with stable Rust. The [crate](src/lib.rs) parses backend names and plans joins. It has no database driver, running service or session API.

## Reading a plan

The caller must verify identity, issuer, eligibility and consent. [`admission::plan`](src/admission.rs) checks the operator origin, community ID, host-local member, previous generation and join policy. Joining by invitation requires a matching, unexpired invite with uses left. An invalid invite never becomes a direct join.

`None` denies the request. `Retry` matches an active receipt exactly and requires no write. `Commit` proposes a write but reserves nothing.

Generations and timestamps (Unix milliseconds) use nonnegative signed 64-bit values. Generation zero means a confirmed new member, never a failed read. Generation `i64::MAX` is reserved for departure.

## What a future MongoDB adapter must prove

In the [last-use test](src/admission/tests.rs), Alice and Bob both get `Commit` for one remaining invite use. Race those joins on a [replica set](../../docs/server-design.md#two-storage-engines-one-observable-contract). Exactly one must succeed.

Recheck policy, inactive member generation and the full invite at commit, including expiry and revocation. Record membership, receipt, invite use and audit event atomically. Interrupt before commit: no partial state. Lose the reply after commit: an exact retry returns the same generation without spending another invite use. [Restore on a fresh host](../../docs/host-membership-increment.md#milestone-7-recovery) without reviving old sessions.

## Opt-in MongoDB transaction test

The separate [MongoDB integration workflow](../../.github/workflows/mongo-integration.yml) runs the [test package](../../tools/mongo-it/Cargo.toml) against a disposable, loopback-only replica set on a GitHub-hosted runner. It uses `workflow_dispatch` for manual runs and runs automatically for changes to the harness itself. The Rust driver is a dev dependency of that separate workspace only; normal builds and tests still need no MongoDB installation, credentials or network access to a database.

The test covers one winner of a concurrent last-use race, rollback before commit, and retry after the caller loses the successful response. It also saves the committed synthetic rows from one database snapshot, stops the source replica set and restores them into a fresh replica set. The restored invite counts and retry receipts must still agree, and incomplete snapshots must be rejected before writing.

This drill is not a production adapter, an operator backup format, a failover test or a restore on a fresh Intercord host.
