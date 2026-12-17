# Operator recovery and release sign-off

**Status: not verified.** This checklist is an acceptance gate, not a procedure for changing a live host. [Milestone 7](compatibility-roadmap.md) requires a backup restored on a fresh Intercord host. A [synthetic replica-set restore](../services/storage/README.md) and an [opt-in backend restart test](../services/storage-mongo/README.md) do not establish that an operator can recover from losing the original host.

## Assign incident ownership

In the private incident record, name the primary responder, backup, escalation route, person authorized to approve the return to service, and time of the next update. Record the suspected start time in UTC, affected functions, last known good revision, risk of data loss, decisions taken, and next check. The primary responder owns the incident until the replacement acknowledges the handoff. If data integrity is uncertain, keep the affected service out of rotation rather than promoting an unchecked copy.

Use [ordinary issue triage](maintaining.md#triage-an-issue) for a sanitized reproduction. Follow [private security reporting](../SECURITY.md) for suspected exposure. Keep backups, user records, credentials, and raw logs out of public reports.

## Define the recovery contract

Agree on the maximum tolerable loss of recent writes (recovery point objective, or RPO) and time to verified service (recovery time objective, or RTO) before testing. Record the supported revision and storage engine, data needed to restore service, versioned backup format, consistency and integrity checks, who can access backups, and retention and expiry for each data class. Specify how recovery preserves departed-member markers and prevents deleted data from reappearing or membership generations from going backwards. The latest 50 visible messages are a page limit, not a retention policy.

## Collect evidence for four separate gates

1. **Representative deployment.** On an approved isolated environment, record the exact candidate build, readiness checks, and result through the supported desktop entry point. Verify discovery, two synthetic members joining, reading and posting, and anonymous writes being denied. A time-boxed access-only check does not replace those checks.
2. **Backend restart.** Explicitly run the [opt-in Linux test added in #96](https://github.com/ebaaay/intercord/pull/96) for the candidate. As documented in the PR, the existing hosted Mongo job does not run this opt-in case. Verify that stale sessions fail, returning members do not rejoin, and messages and retry records survive the crash. Passing this test establishes the synthetic backend restart case, not real Electron UI, deployment, or loss of the source host.
3. **Fresh-host restore.** Use only synthetic communities and the candidate's documented backup format. Verify the manifest, checksum, and consistent write markers; isolate the source; restore into a fresh host that cannot read the original service or its data. Prove that corrupt, partial, incompatible, or stale backups cannot enter service. Repeat the [two-member recovery checks](host-membership-increment.md#milestone-7-recovery), including ownership, permissions, message authorship, audit history, spent invites, departed members, rejected old sessions, and exact retries with no duplicate effects. Measure time from simulated outage to verified readiness, and loss from the outage to the latest recovered consistent write marker. Compare both to the agreed targets.
4. **Failed cutover and rollback.** Record the last known good revision and the data compatibility boundary. Rehearse stopping a failed candidate before it accepts writes. Separately rehearse the decision after it accepts synthetic writes. Show that there is only one writer, and verify write accounting, permissions, history, and readiness before reopening. If switching back would discard writes or require an unsupported downgrade, block rollback and document the forward-recovery path. A restart or restore alone does not prove rollback safety.

## Record the release decision

Keep a separate result for each gate. Record the exact revision and environment, date, operator and independent reviewer, expected state, observed results, redacted evidence, and remaining risks. Mark a gate **blocked** when a required check is missing, fails, or misses its agreed target. Recheck affected gates after relevant changes. Passing these gates is evidence for release review, not permission to deploy.

**Still to establish:** named responders and escalation routes, update cadence, RPO and RTO targets, backup schedule and retention periods, supported format and tools, restore and rollback procedures, readiness signals, drill dates and evidence, observed recovery time and loss, and the reviewer and release decision. Keep private contact details and sensitive materials out of this repository.
