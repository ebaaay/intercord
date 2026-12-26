# Private MongoDB membership adapter

The library stores admission decisions. The separate `intercord-mongo` executable is a private child of one trusted gateway, not a login endpoint. It accepts length-prefixed JSON on stdin and writes only length-prefixed replies to stdout (four-byte big-endian lengths; 12 MiB request and response limits). The larger frame bound carries the 8 MiB attachment payload after base64 and JSON encoding. Never expose this pipe to a client: the gateway must verify the issuer, subject, intended host and community, purpose, eligibility, consent and expiry.

Run `cargo test --locked --manifest-path services/storage-mongo/Cargo.toml` from the repository root. That workspace pins the [official Rust driver](https://docs.rs/crate/mongodb/3.10.2) (Apache-2.0). Root workspace builds do not include it. The [MongoDB integration workflow](../../.github/workflows/mongo-integration.yml) exercises the adapter on a disposable replica set.

## Optional Linux desktop restart test

Use a disposable Linux checkout with /proc mounted, Node 24+, Elixir 1.18/OTP 27,
stable Rust, the locked Node packages (root and identity), cached Cargo crates
and the locked Mix dependencies already available. Use the local mongod from
the verified Ubuntu 24.04 x86_64 MongoDB 8.0.40 archive pinned in
[the adapter test script](../../tools/run-mongo-it.sh). From the repository root,
compile the development gateway into the default build directory and run

```sh
MIX_ENV=dev HEX_OFFLINE=1 mix compile
TMPDIR=/tmp INTERCORD_TEST_MONGOD=/absolute/path/to/mongod \
  cargo test --offline --locked --manifest-path services/storage-mongo/Cargo.toml \
  --test port -- --ignored --exact desktop::two_members
```

Require one passing test. The [MongoDB integration workflow](../../.github/workflows/mongo-integration.yml)
runs it and `desktop::forced_cleanup` when the adapter, gateway, ID service or the
client's `.ts` modules change. Run only the Cargo entry point. It owns a private replica set,
keys and child processes. The test keeps the ID service, native clients and
loopback TLS proxy alive while replacing Phoenix and its worker around a Mongo crash
and recovery. It checks direct admission, author-scoped retries and conflicts,
stale sessions, fresh sign-in without rejoining and both histories. Two messages
and two nonce records must survive the crash. After Alice signs out, the host
must refuse Alice's old session. Bob's next post must increase both counts to
three while the join count stays at two.

Each sign-in runs the ID service's [Discord code](../identity/src/discordIdentity.mjs)
in a fresh browser: `/sign-in`, the S256 authorization redirect, the callback,
`/pair`, consent and native redemption. Only `discord.com` is a local
[double](../identity/test/productPeer.mjs). Every sign-in first cancels at Discord,
then checks that another browser cannot use the callback and that a used state
or code is refused. The proxy records everything the clients send to Phoenix.
The test fails if a Discord token, code, state, browser cookie or a PKCE
verifier that was sent to Discord appears there as plain text, hex, or inside up
to two layers of base64url, such as a signed proof. It does not find other
encodings or partial values, and it does not check what the native client
receives. The
[fixture](../identity/fixtures/issuer/discordAcceptance.mjs) mounts the request
handler itself because `startIdentity` refuses `.test` names. The
[identity suite](../identity/test/discordIdentity.test.mjs) covers that entry point.

`desktop::sign_in::ordinary_build` runs the same way with an ordinary desktop
build instead of the lab build. The client has only a pinned sign-in service, and
the ID service runs through `startIdentity`, once with one community and once with
two. [publicNetwork.mjs](../../apps/vencord/fixtures/publicNetwork.mjs) stands in
for public DNS and the public certificate roots, outside the plugin. A gateway
that trusts another issuer is refused before sign-in. Then two members join, read
and post, one signs out and loses access, and a restarted app signs in again
without joining again.

Neither test exercises Electron or live Discord. Failures report the expected
phase without relaying child logs.

Each gateway binds loopback port zero. The test requires Phoenix 1.8.18
with Bandit 1.16.0 to report the bound address via `Endpoint.server_info(:http)`.
The isolated Linux supervisor needs `PR_SET_CHILD_SUBREAPER` and readable
`/proc/self/task/*/children`. It allows eight seconds for gateway shutdown
and two for remaining descendants, then up to three for forced cleanup.
Forced cleanup fails the phase. As with any SIGKILL timeout, this assumes
the kernel can schedule and terminate the processes. To check separate-session
cleanup without Mongo or Phoenix, use the same Cargo command with
`--exact desktop::forced_cleanup` (requires `sh`, `setsid` and `sleep`).

## Create a community

`intercord-mongo --init` creates a community in an empty database, or beside other communities in one database. It needs a running MongoDB, the `intercord_app` user and a private file with its address. If you have none of these yet, set them up first.

### Prepare MongoDB

**Run MongoDB and the gateway as the same system user.** The worker accepts only a socket that nobody else can open, so a packaged MongoDB that runs as `mongodb` does not work with a gateway that runs as `intercord`. Run all of this as the gateway's user, with your own directory:

```sh
umask 077
cd /srv/intercord
mkdir db run objects
openssl rand -hex 32 > keyfile
mongod --replSet intercord --auth --keyFile keyfile --dbpath db --port 27017 \
  --bind_ip 127.0.0.1 --unixSocketPrefix "$PWD/run" --filePermissions 0700
```

Leave it running and open a second shell as the same user. `%2F` stands for each `/` in the path of the socket.

```sh
cd /srv/intercord
SOCKET=%2Fsrv%2Fintercord%2Frun%2Fmongodb-27017.sock
mongosh "mongodb://$SOCKET/admin?directConnection=true"
```

Start the replica set, wait until the prompt says `primary`, and create an administrator for the users of this server:

```js
rs.initiate({ _id: "intercord", members: [{ _id: 0, host: "localhost:27017" }] })
db.createUser({ user: "admin", pwd: passwordPrompt(), roles: ["userAdminAnyDatabase"] })
exit
```

Now make the worker's password, its address file and its user. `mongosh` asks for the administrator's password.

```sh
export PASSWORD=$(openssl rand -hex 32)
(umask 277; printf %s "mongodb://intercord_app:$PASSWORD@$SOCKET/intercord?authSource=intercord&replicaSet=intercord&directConnection=true" > mongo-uri)
mongosh "mongodb://admin@$SOCKET/admin?directConnection=true" --eval '
  db.getSiblingDB("intercord").createUser({
    user: "intercord_app", pwd: process.env.PASSWORD, roles: ["readWrite"]
  })'
unset PASSWORD
```

The address must look exactly like this, with 64 lower-case hexadecimal characters as the password. `printf %s` matters, because a line break at the end of the file is refused.

### Run `--init`

Set the same variables as for [the worker](#running-the-private-port):

```sh
export INTERCORD_ORIGIN=https://community.example
export INTERCORD_COMMUNITY_ID=$(uuidgen)
export INTERCORD_MONGO_URI_FILE=/srv/intercord/mongo-uri
export INTERCORD_ATTACHMENT_OBJECT_DIR=/srv/intercord/objects
```

`INTERCORD_COMMUNITY_ID` must be a new lower-case UUID for each community. It never changes: every stored row, member ID and session depends on it, and there is no way to rename it. `uuidgen` makes one on Linux. Save it in the gateway's configuration, then run `--init`:

```sh
echo "$INTERCORD_COMMUNITY_ID"
intercord-mongo --init --name "Retro Games" --join open --description "Classic games and high scores."
intercord-mongo --check
```

| Argument | Value |
| --- | --- |
| `--name` | 1 to 100 characters. Most emoji count as two or more. |
| `--join` | Applies after the owner has joined. `open` lets anyone join. `invite` requires an [invite](#invites), which the owner can create after joining. |
| `--description` | Optional, 1 to 160 characters, counted in the same way |

The name and description must not start or end with a space. Control characters, line separators, text-direction characters and invisible characters are refused, because a client that cannot show the name signs its members out.

The command creates every collection and index that is missing, then writes the community's `policies`, `community_settings`, `chat_counters` and `role_config` rows in one transaction. The community starts with the channel `general`, which every member can read and post in. Nothing else needs to be done by hand. Then the [owner joins](#the-owner-invite).

It refuses, with a reason on stderr and exit code 1, when:

- a setting or argument is missing or not valid, MongoDB is not running, or stdout is not a terminal,
- any collection holds a row of this community, or the attachment directory holds one of its files,
- a needed collection exists as a view or with options such as a validator or collation, has a wrong index, or already holds rows without a required index. `--init` is stricter than `--check` here, which does not look at options.

Those refusals come before the first write. Rows of other communities are never read into the new one or changed. If the command is interrupted, run it again. What remains is at most empty collections, and `--check` fails until the community is complete. An interrupted run can leave a transaction open, which MongoDB ends after 60 seconds, so the next run may wait that long. When two runs create the same community at once, one succeeds and the other refuses. If a run was interrupted after it created the community but before it showed the owner invite, `--check` passes and `--owner-invite` makes a new one.

### The owner invite

The new community is closed, whatever `--join` says, so that a stranger cannot become the owner by joining first. `--init` shows one owner invite, a 43-character code. Start the worker and gateway, sign in from Discord as the future owner and enter the code. That person becomes the owner, the code stops working and the `--join` setting takes effect.

- The code is shown only on a terminal, once. Over SSH use `ssh -t`. The command refuses to write it to a pipe, a file or the service journal, before it changes anything.
- A terminal can be recorded too, and the command cannot detect that. Do not run it inside `script`, a tmux session that is logged or shared, `ssh -tt` with its output sent to a pipe, or `systemd-run --pty`. `docker run -t` keeps the code in `docker logs`. If the code may have been recorded, make a new one before anyone uses it.
- The database holds only its SHA-256 digest, in the `policies` row.
- It expires after 23 hours and 55 minutes. The community stays closed until someone uses a valid one.
- If it is lost or expired, run `intercord-mongo --owner-invite` on a terminal with the same settings. It shows a new code, and the old one stops working. It refuses once anyone has joined.
- If somebody else used the code first, they are the owner, and both `--owner-invite` and `--init` refuse this community. Before anyone relies on it, run `--init` with a new community ID, or delete all data of this community and run it again.

Communities made before this command keep their owner. In one that nobody has joined yet, the first person to join still becomes the owner. Run `intercord-mongo --owner-invite` to close it and choose the owner instead. Upgrade the worker first: an older worker refuses a community that has an owner invite.

### Database rights

`--init` and the worker use the same `intercord_app` user, and the built-in `readWrite` role on the `intercord` database covers both. The worker needs less than that. To give it only what it needs, run `--init` first and then replace the role:

| Action on database `intercord` | `--init` | Worker |
| --- | --- | --- |
| `find`, `insert`, `listCollections`, `listIndexes` | yes | yes |
| `update`, `remove` | no | yes |
| `createIndex` | yes | no |

In MongoDB, `insert` is enough to create a collection.

```js
// In mongosh, signed in as the administrator. createRole works only once.
const intercord = db.getSiblingDB("intercord")
intercord.createRole({ role: "intercord_worker", roles: [], privileges: [{
  resource: { db: "intercord", collection: "" },
  actions: ["find", "insert", "update", "remove", "listCollections", "listIndexes"]
}] })
intercord.updateUser("intercord_app", { roles: ["intercord_worker"] })
```

`--owner-invite` needs no more than the worker. Before the next `--init`, or before you create an index for an upgrade, give the user `readWrite` again. Afterwards repeat only the last line above.

```js
db.getSiblingDB("intercord").updateUser("intercord_app", { roles: ["readWrite"] })
```

## Check a community's data

`intercord-mongo --check` shows that the worker can start. It does not notice most lost rows. `intercord-mongo --verify` reads everything one community stores and checks that it fits together. Use the same settings as for the worker, as the same system user:

```sh
intercord-mongo --verify
```

It reads all rows as they were at one moment, so the community can stay in use, and it never writes. It needs the `find`, `listCollections` and `listIndexes` rights. It looks for:

- a missing collection or index, a row that the worker cannot read, and rows of this community in a collection that this version does not know,
- the owner, roles, timeouts, consents, invites and removed channels, compared with the members and the audit history, for example an invite that was revoked but exists,
- joins, departures, kicks, timeouts and ownership transfers that the audit history should have but does not, or the other way round,
- messages, uploads and forum writes without their request receipt, audit row or outbox row, and the reverse,
- messages, uploads, forum text and threads that differ from their receipt, for example a private thread that became public, and a thread that is not in the state its last update left,
- a message counter that does not match the rows it counted,
- every attachment: its row, its receipt, its file and the SHA-256 of its content.

| Exit code | Meaning |
| --- | --- |
| 0 | No problems found |
| 1 | Damage found. Stdout starts with `Checked` and names each problem and how often it occurs |
| 2 | The check could not be completed, or the command is not known. Stderr says why |

```text
Checked 75 rows and 1 attachment files.
PROBLEM attachments: files that are missing: 1
```

The output holds no names, IDs or content. One lost row can cause several problems. A damaged row or file does not stop the check. Without `INTERCORD_ATTACHMENT_OBJECT_DIR` the files are not read: a line that starts with `NOT CHECKED` says how many, and the exit code is 2 unless there is other damage. Versions from before `--verify` answer it with exit code 1 and no output, so a script should also look for `Checked`.

A line that starts with `Note` is not damage:

- `files without an upload` are left by an upload that failed. They are also what remains if the rows of an upload that nobody posted are lost.
- `older data` was written by a version that stored less, and the worker still accepts it: uploads without a receipt (before [#173](https://github.com/ebaaay/intercord/pull/173)), removed channels without a record of it (before [#161](https://github.com/ebaaay/intercord/pull/161)), and timeouts that were numbered from zero after someone joined again (before [#207](https://github.com/ebaaay/intercord/pull/207)). An upload that is newer than one with a receipt, and a removed channel with a message that is newer than the first upload or thread, count as damage instead. If this community never ran such a version, treat the note as a loss.

It cannot notice a loss that nothing else records:

- an invite that is gone, or one that has its uses back, and the audit row of one that was revoked,
- a pending ownership consent, a spent sign-in proof, the receipt of an ownership transfer, the audit row of a role or channel change, or a removed channel that had no messages,
- older community settings, or a Discord ID that is missing or belongs to another member,
- the time of a chat message, as long as the day is right,
- several collections that are all from the same older moment, for example `messages`, `nonces` and `chat_counters`, or `attachments` and `attachment_nonces`. Always restore a whole backup.

Sessions are never stored, so there are none to check.

On a small virtual machine with three cores, 400,000 messages took 6 seconds and 120 MB of memory. Each further message needs about 190 bytes. MongoDB keeps a consistent view for 300 seconds by default, which is enough for roughly 15 million messages on that machine. That many messages also need about 3 GB of memory. A community that needs longer ends with exit code 2, and the answer names the setting to change and a value for it. Attachment files are read afterwards and do not count.

Every collection that a feature lists must name its check in [read.rs](src/worker/verify/survey/read.rs), or the worker does not compile. Links to other rows belong in [compare.rs](src/worker/verify/survey/compare.rs). Every storage test ends with `--verify`, so a new field, event or row that its check does not know fails the tests of the feature that writes it. A test that damages rows itself calls `skip_final_check` and says why.

## Back up a community

`intercord-mongo --backup` saves one community while it is in use, with the same settings and system user as the worker. It needs the same rights as `--verify` and never writes to the database. Make a directory that only this user can open, then run it:

```sh
install -d -m 0700 /var/backups/intercord
intercord-mongo --backup /var/backups/intercord
```

It creates `intercord-<community>-<UTC time>` in that directory:

| File | Content |
| --- | --- |
| `rows/<collection>.bson` | Every row of this community as MongoDB stores it, all from one moment. No other community's rows |
| `files/<sha256>` | The attachment files |
| `manifest.json` | Format, versions, community, time, finished upgrade steps, and the size and SHA-256 of every file |
| `manifest.sha256` | The checksum of the manifest |

A backup gets its name only once it is complete and on disk. An interrupted run leaves at most a directory that begins with `.partial-`, which the next run removes. An attachment file that the newest earlier backup already has is shared with it through a hard link, so it takes no more space. Each backup is still complete without the others.

The command also makes the checks of `--verify` on what it saves, except that it does not reread the original of a shared attachment file:

| Exit code | Meaning |
| --- | --- |
| 0 | Saved, no problems found |
| 1 | Saved, but the community has the problems that stdout names. Keep the older backups |
| 2 | No backup was made. Stderr says why |

**It is not encrypted.** Whoever can read a backup can read all messages, Discord IDs and files of the community, including private threads. Directories have mode 0700 and files 0600. Encrypt every copy that leaves the machine. The checksums find damage, not a deliberate change.

**It does not hold any key or password.** Save these separately: the member key and signing key of the ID service, the gateway's keys and settings, and the MongoDB password. Without the ID service's member key every member gets another host-local ID and is locked out of the restored community.

**It notices losses that `--verify` can only note.** Nobody writes [older data](#check-a-communitys-data) any more. So if a community has more of it than in the newest backup without problems, something was lost since, and the backup says so with exit code 1. Every later backup says the same, until you restore, or move the earlier backups away because you accept the loss.

`intercord-mongo --check-backup <backup>` compares every file with the manifest and repeats the checks of `--verify` on the content. It needs no settings and no database, so it also works on a copy on another machine. The exit codes are those of `--verify`. If the community already had problems when the backup was made, it says so.

On a virtual machine with three cores, 1 million messages took 18 seconds, 734 MB of disk space and 250 MB of memory. While a backup of 800,000 messages ran, reading and signing in took about 10 percent longer than before, and one request waited 1.6 seconds.

## Restore a community

`intercord-mongo --restore` puts a backup into a database that has nothing of this community. Use the same version of Intercord as the backup or a newer one.

1. Turn off the old host for good. Two running copies would drift apart.
2. Start MongoDB on the new host as a replica set named `intercord`, and create the `intercord_app` user with the `readWrite` role.
3. Set the worker's variables. `INTERCORD_ORIGIN` and `INTERCORD_COMMUNITY_ID` must be those of the backup; `--check-backup` names them. The attachment directory must be empty and have mode 0700.
4. Restore and check:

```sh
intercord-mongo --check-backup <backup>
intercord-mongo --restore <backup>
intercord-mongo --check
```

It first checks the whole backup, then writes, and at the end verifies the community as `--verify` does. The exit codes are 0 for a sound community, 1 for one that was restored with problems, and 2 when nothing usable was restored.

It refuses a backup that is damaged, incomplete, from another community or from a newer version, and a database or directory that already has anything of this community. Other communities in the same database stay as they are. If the community already had problems when the backup was made, it restores only with `--accept-problems`.

Until the last write, neither the worker nor any other command accepts the community. If a restore is interrupted, run it again. It removes what the first run left and starts over.

**What does not come back:**

- Everything after the time of the backup. That includes kicks, bans, timeouts and role changes, so repeat them before you let members in. Timeouts from before still end at their original time.
- Sessions, which are never stored. Everyone signs in again. Nobody has to join again.
- Unused invites and pending ownership consents, because they may have been used or taken away since. Invites come back as revoked.
- The owner invite of a community that nobody has joined yet. The community stays closed until you run `--owner-invite`.

**Keys, which are not in the backup:**

- The ID service needs its old `member-key`. With another one every member gets a new host-local ID, and nobody can return.
- The gateway may get a new admission key. The voice server then needs the public key that belongs to it.

## Running the private port

Build from the root with `cargo build --locked --release --manifest-path services/storage-mongo/Cargo.toml --bin intercord-mongo`. Set `INTERCORD_ORIGIN`, `INTERCORD_COMMUNITY_ID` and `INTERCORD_MONGO_URI_FILE`. The gateway reads the same community ID and starts only when it is a lower-case UUID with hyphens. It serves that one community and answers 404 for every other. `INTERCORD_MONGO_URI_FILE` is an absolute path to a private read-only file (0400 or 0440) with no trailing newline. The [parser](src/worker/config.rs) accepts only a direct, authenticated Unix socket for the `intercord` replica set and database, using `intercord_app` and a random 64-character lowercase hex password. Keep the socket owner-only. No TCP fallback. Run `intercord-mongo --check` with the same configuration: exit zero means a writable primary, scoped policy, counter, collections, the proof-expiry index, the scoped canonical-member unique partial index and the forum write-limit index on `audit` were found. Index keys must be in the documented order. The worker makes the same checks when it starts and on every ping. The features [list every collection and index](src/worker/schema.rs) and say which of them these checks require. Neither the worker nor `--check` creates or repairs anything. To set up a new community, use [`--init`](#create-a-community).

Set `INTERCORD_ATTACHMENT_OBJECT_DIR` to an absolute owner-only directory (0700) when uploads should be stored as private immutable files instead of inline base64 fields. The worker writes and fsyncs a temporary 0600 file, hard-links it into the directory under a scope-bound digest name, verifies the digest on every read, and only then commits the MongoDB metadata and nonce receipt. A configured directory is required to be present and private at startup and at `--check`. Existing inline rows remain readable. Object files are content-addressed within one community scope, so identical bytes are shared while attachment IDs and authorization remain separate. Include the object directory with the MongoDB database and keys in backups. The worker does not garbage-collect orphaned objects or restore missing files.

Operators can lower either attachment write limit by adding the corresponding
setting to the gateway service environment. The supplied systemd unit reads
`/etc/intercord/lab.env`. The private worker inherits that environment.

| Setting | Default | Accepted range |
| --- | --- | --- |
| `INTERCORD_ATTACHMENT_MAX_BYTES` | 8388608 (8 MiB) | 1–8388608 decoded bytes per new upload |
| `INTERCORD_ATTACHMENT_MAX_FILES` | 4 | 1–4 references per new text-channel message |

Use unsigned decimal integers without whitespace or leading zeroes. Unset
settings use their defaults independently. Invalid values prevent worker
startup and fail `--check`. Run the check with the service environment and
restart the gateway to apply changes. The gateway advertises the effective
limits in `attachmentLimits` for compatible clients. A write over the limit
returns HTTP 422. Previously stored files and messages remain accessible to
authorized members, and already committed exact retries can still replay.

The gateway verifies a versioned Intercord ID proof and the matching host-signed join offer before calling the worker. A canonical `icp2` proof carries the Discord user snowflake as `discord_id`, a positive uint64 decimal string, alongside the pairwise `m_...` member pseudonym in `sub`. A legacy `icp1` proof has no `discord_id` and retains its pre-canonical semantics; the gateway must never invent one. The worker validates a present `discord_id` strictly (ASCII digits only, no leading zero, signed values, whitespace, non-strings or values above `18446744073709551615`) and never authorizes from a client-supplied ID alone. The `m_...` value remains only the host-local membership and session key, not a second account.

For a canonical proof the gateway submits the verified `discord_id`, the pairwise member pseudonym, the version-separated replay digest `SHA256([op, 0, "icp2", 0, jti])`, the verified expiry (at most 120 seconds remaining) and a fresh bearer digest. For a legacy proof it omits `discord_id` and sends the original digest `SHA256([op, 0, jti])`. The selected version and digest stay fixed across retries. An absent `discord_id` selects the legacy `recover`/`admit` paths, while a present value selects `recover_bound`/`admit_bound`; explicit `null`, malformed values and duplicate fields are rejected before dispatch. Legacy commands never invent or clear a canonical mapping, and legacy grants do not require one. Canonical commands bind a legacy row atomically on first verified use or verify the existing mapping, failing closed on conflict, cross-scope ownership or corruption. A proof is spent even when admission later fails. Resume never joins and, for a confirmed-absent member, does not insert a row. Session digests live only in memory, for at most 900 seconds. Restarting the worker requires fresh sign-in, not a new membership. Revocation removes one session. Departure atomically advances the member generation, drops its receipt, retains the canonical mapping, records the event and fences concurrent posts. Every authorized operation rechecks the current revision; a canonical grant also rechecks the persisted one-to-one canonical binding in its transaction.

`renew` replaces a bearer digest with the client's next one, by the [renewal rules](../../docs/host-membership-increment.md#session-renewal). It first runs the same transaction as `auth`. Both answer with `sign_in`, an ID that the gateway may send as `session` in every command except `renew`, `resume` and `join`. Sign-ins and replaced digests live in the worker's memory only, in [`grants.rs`](src/worker/grants.rs). Each member has at most ten there. `renew` answers `reused` when it has ended a sign-in that two parties used, and `revoke` adds `"ended":true` when there was a sign-in to end.

The first admitted member creates the scoped ownership record. While the community has an [owner invite](#the-owner-invite), only its holder can be that member. Before an owner
can call `POST /v1/communities/{id}/ownership/transfer`, the authenticated
recipient must call `POST /v1/communities/{id}/ownership/consent` with the
current ownership `revision`. The worker binds that consent to the recipient's
active generation and revision. The transfer request still carries `target`,
`target_generation` and `revision`; the worker compares the owner identity, both
active generations, revision and the exact consent in one transaction. It
atomically deletes the consent, updates ownership and inserts one
`ownership_transferred` audit event. A stale or otherwise denied owner attempt
also consumes a matching consent, so the owner must obtain a fresh recipient
decision. A transfer may carry a `request_id` of 1 to 128 letters, digits, `_`
or `-`. The worker then stores a receipt in the same transaction. The former
owner can repeat the exact request after a lost reply or a restart, from any
session of the same membership generation, and gets the same revision with
`retry: true`. Reusing the ID for another transfer answers `conflict` to the
owner and `denied` to anyone else. Without a `request_id`, only the session that
made the transfer can repeat it, and only until the worker restarts. Adding a
`request_id` to such a repeat stores no receipt, so that is also denied after a
restart. A repeat ends voice seats only if this gateway has seen no answer to
the transfer since it started. A recipient departure
removes any pending consent, so a rejoin requires a fresh decision. A timeout
removes it too. Consent takes the same write fence as timeouts, departures and
transfers. One that races a timeout or departure of the same member either
commits first and is removed, or is refused. After a transfer to someone else,
an older consent stays stored but is unusable, because it names the previous
ownership revision. Repeating a stored consent succeeds without writing
anything. The former owner remains a member but has no owner-only authority until
ownership is transferred back.

Existing databases need an explicit ownership backfill before this route can
be used. When the `ownership` collection or its row is missing, members can still sign
in, but the worker refuses everything that depends on the owner: channels,
messages, forums, roles, moderation, voice, transfers and leaving. `--check`
does not notice this. It stays so until an operator creates the collection and
records the chosen current owner and that member's active generation. Verify
the member row in the same scoped database before inserting a row such as
`{_id: {origin, community}, member, generation, revision: 0}`. Take a backup
and record the operator and verification time. A missing or malformed row is
treated as unavailable and never inferred from an arbitrary member. The
`ownership_consents` collection must also exist, but starts empty; never
backfill a consent because it records a recipient decision.

The `community_settings` collection stores read-only member metadata. Each
scope has one exact row with `_id` containing
`origin` and `community`, a validated `name`, nullable `description` and
nullable HTTPS `icon`, plus a nonnegative `revision`. The worker must reject a
missing, cross-scoped, extra-field or malformed row instead of inventing
defaults. Its read command projects only the public name and versioned
branding fields. It never returns the revision, owner, session or database
keys. Existing databases require an operator backfill after verifying the
scope and chosen values in a backup. No consent, ownership, member or audit
row is inferred during that backfill. Mutating settings will require a later
owner-authorized compare-and-swap transaction.

Message parity fields (`messageId`, `bucket`) and nonce parity fields are an
explicit operator backfill for existing databases. Derive `messageId` from the
canonical message sequence and `bucket` from `createdAt` in UTC. Verify every
message and nonce reference before enabling a future ScyllaDB dual-write. The
worker accepts legacy rows during the transition, but new writes include both
fields and malformed parity fields fail closed.

This increment stores a bounded ordered channel set in the durable role aggregate with categories, text and announcement records. Member history and post commands can route to durable text and announcement channels. Posting in either needs `VIEW_CHANNEL`, `READ_MESSAGE_HISTORY` and `SEND_MESSAGES` in that channel. An announcement channel also needs `MANAGE_MESSAGES`, so on existing hosts only the owner and administrators can post there until a role or a channel overwrite grants it, unless a role already has that bit (13). Uploading a file to a channel needs the same rights as posting in it. `MANAGE_MESSAGES` is also Discord's permission to delete other people's messages, which this port does not support yet. Allowing it with an overwrite in the announcement channel, instead of in a role, keeps that right to the one channel. Both kinds share the nonce, burst and slowmode rules, and the directory reports each member's answer as `canSend`. The legacy `general` route remains available. It supports up to 200 channel records, 256 distinct members including retained departures, 4,096 live grants, and the latest 50 messages in order. Channel replacement is owner-only and revisioned. Removing a channel writes a scoped tombstone in `channel_tombstones` in the same transaction, and a removed identifier cannot be reused. Tombstones retain only the identifier and removal revision, so they do not disclose channel metadata to members. Existing deployments must create the empty `channel_tombstones` collection before upgrading, because readiness fails closed when the collection is absent. Operators must backfill tombstones for historical channel IDs that are absent from the active catalog before enabling reuse fencing. It permits ten fresh posts per member in ten seconds. Identical retries return the original message; changed content under the same nonce conflicts. Keep a consistent backup of all collections. Only expired proof rows are garbage-collected. There is no automatic history pruning, message editing, deletion or backup repair in this port.

The `directory` command returns the owner, roles, channels and active members as one viewer may see them, in sections with digests. See [the member directory](../../docs/member-directory.md). It reads no messages apart from the newest ID of each visible channel, and it needs no collection or index of its own. The older `channels` command lists active members only: authors who left come with the history page that shows them.

Durable member timeouts are stored per target in `member_timeouts`, with a strictly validated row containing only the scoped `_id`, positive int64 `generation`, `until` (Unix milliseconds), nonnegative int64 `revision` and a 1-128 character `[A-Za-z0-9_-]` `requestId`. A timeout applies for 1-2,419,200 seconds (28 days) to one active member at the exact generation observed by the caller. Only the current owner at the exact owner generation, or a member whose `@everyone` role or assigned roles at their exact active generation include `ADMINISTRATOR` or `MODERATE_MEMBERS`, may observe or apply timeouts; role names never grant authority. Applying a timeout, and changing or ending one that is running, also follows the rank rule shared with `kick`: nobody can act on themselves or on the current owner, the owner can act on anyone else, and every other actor needs a highest assigned role strictly above the target's. Members without assigned roles have position zero, and `ADMINISTRATOR` does not bypass the hierarchy. As in Discord, nobody can time out a member who has `ADMINISTRATOR`, not even the owner: take the role away first, or kick them. If `@everyone` has `ADMINISTRATOR`, nobody can be timed out. The rule is checked inside the transaction from the current roles. Every retained timeout row is parsed strictly, including expired and older-generation rows, so malformed state fails closed.

The `apply_timeout` command validates those bounds and authorization in one transaction, fences concurrent membership and ownership changes with the shared `chat_counters` departure fence, writes the timeout row and one nine-field `timeout_applied` audit receipt, then returns the exact generation, `until`, `revision` and `retry` flag. The request ID is scoped by origin and community. A repeat with the exact same actor generation, target, target generation and duration returns the original receipt with `retry: true` and writes nothing; any changed reuse of the request ID conflicts. The exact repeat still returns its receipt after a role change, as long as the actor keeps the permission to moderate. The `timeouts` command returns all active member generations and the unexpired timeouts of active members, sorted by member. Every moderator gets the same list, including members they cannot act on. The list does not say which members those are, and every refusal is a plain `denied`. A moderation screen needs the target's rank, owner and administrator state from the worker to explain why a member cannot be changed. Each timeout is reported under the member's current generation, which is the one to use when changing it.

An unexpired timeout applies to the member until its original `until`, including every generation started by a later rejoin. As in Discord, it has no effect while the member is the current owner or has `ADMINISTRATOR`. It keeps running and stays listed, and it applies again if the member loses the role before `until`. Meanwhile nobody can extend it, but anyone who may act on the member by rank can shorten or end it. Discord refuses that too. A member with a running timeout can neither consent to receive ownership nor receive it, administrator or not. The stored `generation` only records which one it was applied to. Applying a timeout immediately retires matching local worker grants. For everyone else, an unexpired timeout denies direct authentication, resume, admission retry, leave, history, posts, role, ownership and timeout commands, and is rechecked from durable state on every authorized operation, so other workers reject stale grants on the target's next request. The gateway publishes a catalog invalidation after an accepted apply so connected member sockets reauthorize and close. Applying a timeout again replaces `until` and advances `revision`, also across generations. There is no separate lift command: a moderator who outranks the member ends a timeout early by replacing it with a one-second one. Timeout rows are not deleted on expiry or generation replacement, an expired row never applies again, and expiry never deletes membership or changes its generation. Existing deployments must create the empty `member_timeouts` collection before upgrading because readiness fails closed when it is absent. Older workers ignored a timeout from an earlier generation, so a member could rejoin and receive ownership while a timeout was still running. An owner with such a row is exempt from it.

When upgrading from a version without the rank rule, update every worker of a community, because older workers do not check it. Moderators whose permission comes only from `@everyone` can no longer time anyone out, and a moderator can no longer change or end a timeout on someone of equal or higher rank.

The `kick` command removes one active member at the exact generation observed by the caller. The actor must be the current owner at the exact owner generation, or hold `ADMINISTRATOR` or `KICK_MEMBERS` at their exact active generation. The rank rule described for timeouts applies too, without the exemption for administrators. An absent target is denied. An inactive target or another generation conflicts.

A kick shares the departure transaction with `leave`. It strips role assignments, member overwrites and pending ownership consent, advances the generation, retains the canonical Discord binding and records the departure as `kicked`. It also writes one seven-field `member_kicked` audit receipt with a request ID scoped by origin and community. While the actor keeps general kick authority, an exact repeat returns the original receipt with `retry: true` and writes nothing, even after the target rejoins. Changed reuse of the request ID conflicts. Matching local grants are retired after the commit, other workers reject stale grants from durable state, and the gateway publishes a catalog invalidation. A kick is not a ban, so the member may rejoin when the admission policy allows it. A kick does not touch the timeout row, so a member kicked while timed out can rejoin, but the new session is refused until the timeout expires or a moderator ends it. The desktop client reads the target's generation through `timeouts`, so an actor with only `KICK_MEMBERS` cannot kick from it yet.

## Public and private forum projection

The forum slice projects configured forum channels, public and private threads, starter posts, replies, pagination and moderator lifecycle controls; it does not implement direct messages, message editing, deletion or automatic pruning. A forum channel must have validated guidelines and one to twenty uniquely named tags; pinned, locked and archived are moderator-controlled booleans. The directory reports `canPost` and `canModerate` explicitly, with moderation matching owner, `ADMINISTRATOR` and `MODERATE_MEMBERS` authority.

Threads carry a required `visibility` of `public` or `private`, and posting or listing without one defaults to public. Public lists exclude private threads. Private lists return only the caller's own private threads to non-moderators and every private thread to moderators; for a private thread, detail, reply and update routes allow only its author or a moderator, subject to the existing channel checks. Missing threads and inaccessible private threads return `not_found` without revealing whether the thread exists. Lists exclude archived threads by default. An explicit `archived=true` list filter is moderator-only, and pagination cursors bind the channel, tag, sort, archived and visibility filters so a cursor cannot cross into another view. Posting, replying and updates validate nonce, title, tags, content, thread state and moderator authority. Each mutation writes its forum row, nonce receipt, audit event and outbox event in one transaction; exact retries return the original receipt without advancing the scope counter, while changed reuse of a nonce conflicts. Stored threads, messages and receipts are parsed strictly, including starter linkage, message ordering and millisecond timestamps, and malformed state fails closed. Legacy `forum_threads` rows without `visibility` remain readable as public, receipts written before visibility replay exact public retries with `visibility: public`, and `vfc1` cursors issued before the flags byte remain accepted for open public lists.

`forum_thread_page` returns the starter and up to 50 replies strictly older than the optional positive `before`, or the newest ones without it, in ascending order. `nextBefore` is the first of them if older replies exist, otherwise null. It checks the thread, its visibility and the channel for every page, so a position alone gives no access. The gateway signs it into a cursor for one member and thread. Ping reports `forumPagination: 1`. `forum_thread` still returns the first 200 messages for older clients. Both read a range of whole `_id` values in `forum_messages`, which the automatic `_id` index serves, so neither needs another index. Filters on `_id.thread` or `_id.seq` would scan the collection.

New posts and replies are limited per member and forum channel, with one shared allowance for both: ten writes in ten seconds, then the channel's slowmode since that member's last post or reply. The owner, administrators and members with `BYPASS_SLOWMODE` (bit 52) in that channel skip slowmode, as in text channels, but not the burst limit. As in Discord since 23 February 2026, `MANAGE_MESSAGES`, `MANAGE_CHANNELS` and `MANAGE_THREADS` do not skip it. The worker answers `rate_limited` and stores nothing. The reply also has `retryAfterMs`, the wait until the same write would pass, and `slowmode`, true if slowmode ends last. Text channels answer the same way. A row stamped ahead of the clock never makes the wait longer than its limit, so the wait can then be too short, and the next refusal names the rest. Exact retries return their receipt first, so they are never limited or counted, and pin, lock and archive updates do not count either. The check reads the member's `forum_post_created` and `forum_reply_created` audit rows inside the write transaction, so a restart, a new session or a rejoin does not reset it, and concurrent writes conflict on the scope counter and check again. Audit rows hold the real time of the write. A message, its thread and its outbox event may be stamped later, because they never go before the thread's last activity. Keep forum audit rows for at least the longest slowmode (six hours).

Deployments made before `--init` must create the empty `forum_threads`, `forum_messages`, `forum_nonces`, `outbox`, `attachments` and `attachment_nonces` collections before readiness succeeds and before upgrading to a worker that serves forum or attachment commands. `intercord-mongo --check` fails closed when any required collection is absent; it never provisions, migrates or repairs collections. Create them in the scoped database with the schema below, leave them empty, and verify with `--check`. There is no automatic forum or attachment backfill or repair.

Existing deployments must also create the forum write-limit index before upgrading, because a worker that needs it will not start without it. In `mongosh`, connected to the `intercord` database, run:

```js
db.audit.createIndex({ "_id.origin": 1, "_id.community": 1, "channel": 1, "actor": 1, "event": 1, "createdAt": -1 })
```

Wait for the command to return, then verify with `--check`. No backfill is needed, because existing forum audit rows already hold these fields. Older workers ignore the index, so it can be created while they are running and kept after a rollback.

## Calling the store

A trusted host selects the sync client, database and fixed operator origin and community ID. Verify identity, eligibility and consent before calling the store. Use a host-local member ID and hash the encoded invite upstream. Never log invite digests, receipts or database commands.

- `recover` reads without joining. An absent member in a configured scope starts at generation zero. A read failure is never absence. This compatibility path does not bind or verify a canonical Discord identity; the worker selects it when a command omits `discord_id`.
- `recover_bound(member, discord_id)` verifies the canonical positive uint64 decimal string and transactionally verifies the member's persisted scoped mapping. A matching modern row is read-only. A legacy row without `discord_id` is atomically upgraded on first use; a conflicting or ambiguous mapping fails closed. It never joins or inserts an absent membership row. The worker selects this path when a canonical `discord_id` is present.
- `admit` takes the original inactive generation and either direct admission or a scoped invite digest. The [planner](../storage/src/admission.rs) proposes a join. The transaction increments the observed policy counter, debits any valid invite, records the member and receipt, and inserts one audit event. Only a majority-acknowledged commit returns `Committed`. This serializes joins within a scope. This compatibility path does not bind or verify a canonical Discord identity; the worker selects it when a command omits `discord_id`.
- `admit_bound(request, discord_id)` performs the same admission while transactionally binding or verifying the canonical Discord identity before planning and commit. A legacy row is upgraded atomically as part of that transaction. The worker selects this path only when a canonical `discord_id` is present, not for legacy commands.
- After a lost response, an exact match with the stored active receipt returns `Retry` with the same generation and no writes. For a canonical retry of a modern bound row, the canonical mapping is verified without a write; the only retry-time write is the first transaction upgrade of a legacy row that lacked `discord_id`. The gateway preserves the selected wire version and replay digest across retries and never substitutes one version for another. Legacy commands targeting an already-bound row preserve its mapping. Never refresh the generation, switch methods or infer failure from `CommitUnknown`. Treat all errors as no grant. Neither result authorizes a session.

## Identity wire migration and rollback

The worker dual-reads legacy commands, which omit `discord_id`, and canonical commands, which carry it, without changing stored mapping semantics. The older worker deserializes strictly and rejects unknown fields, so the worker and gateway must be upgraded together as a private pair before an `icp2` issuer is enabled. Deploy dual-read clients and gateways first and the `icp2` issuer last. Old consumers fail closed rather than silently downgrading.

For rollback, switch the issuer back to legacy `icp1` emission first while dual-read remains deployed. Keep persisted `discord_id` values, mappings and the unique partial index. Never deploy a pre-canonical (pre-#165) worker that cannot read rows containing `discord_id`, and retain the legacy worker paths while legacy gateways may omit the field. A proof or offer already issued in the new version must fail closed at an old consumer rather than being downgraded.

Retire dual-read only in a later controlled release after inventorying all legacy emitters and confirming there are no live `icp1`/`ica1` proofs or offers. Drain at least the 120-second proof and offer lifetime; operationally allow at least one full release train (24 hours). Update the worker and gateway atomically before removing legacy readers, and never drop persisted canonical mappings. See the [identity wire contract](../identity/discord-identity.md) and [maintenance policy](../../docs/maintaining.md).

## Invites

Members create, list and revoke invites through the gateway:

| Route under `/v1/communities/{id}` | Who may use it |
| --- | --- |
| `POST /invites` with `max_age` (60 to 604800 seconds), `max_uses` (1 to 1000) and `request_id` | Owner, `ADMINISTRATOR`, `CREATE_INSTANT_INVITE` (bit 0) |
| `GET /invites` | The same members, for the invites that they made. Owner, `ADMINISTRATOR` and `MANAGE_GUILD` (bit 5), for every invite |
| `POST /invites/revoke` with `id` and `request_id` | As for `GET` |

**Upgrades.** An upgrade changes no role, but a stored role may already hold one of the two bits, because the worker has always accepted any number. Discord's usual `@everyone` includes bit 0, so a community that copied that number lets every member invite from now on. Check the roles before the upgrade. In a community that `--init` made, only the owner and administrators can invite until the owner grants more.

- **The code** is 256 random bits. The gateway returns it once and stores only its SHA-256 digest, so neither the list nor a copy of the database can show it. The list names invites by a separate ID.
- **Lost replies.** Repeat the exact request with the same `request_id`, and only after the first one has ended. Of two that are sent at once, one returns a code that no longer works. The reply names the same invite. If nobody has used it, it gets a new code, and the first one stops working. Otherwise `code` is null, and the code in use keeps working.
- **Limits.** 100 working invites for each community, 20 for each member, and 10 new ones for each member in 10 minutes. Beyond that the answer is 429. For the last limit it names the time to wait. The other two end only when an invite expires, is used up or is revoked.
- **Joining** spends one use in the same transaction as the membership. A wrong, expired, used up or revoked code gets the same 403, and there is no route that tells a stranger about a code.
- **Leaving and kicks** end the invites that the member made, so nobody lets themselves back in. Any other valid invite still lets them join again, as in Discord. A timeout keeps applying.
- **Roles.** An invite keeps working when its creator loses the permission. Revoke it if it should not.
- **By hand.** Invites that an operator added to the collection appear in the list without a creator and can be revoked. `remaining` must be an `Int32` and `expires` a `Long`. `mongosh` writes other numbers by default, and such a row admits nobody and is not listed. The same goes for an invite that a member made, if someone raises its `remaining` above `maxUses`: the list and a join accept the same rows.
- **Rollback.** An older worker does not end a member's invites when it kicks them, and cannot read the invites that members made.
- **Backups.** Some invites in a backup were revoked or used up since. So [`--restore`](#restore-a-community) brings all of them back as revoked, and members make new ones.

Creating and revoking each write one `audit` row, `invite_created` and `invite_revoked`.

## Deadlines and lost answers

The gateway waits at most five seconds for a command, including its time in the queue. One command is with the worker at a time and at most 32 wait; more are refused at once. A worker that reports `deadlines: 1` in its ping receives the time that is left, as `{"within_ms":4200,"command":{...}}`.

The worker answers by that deadline, even if MongoDB does not. It keeps running, so nobody is signed out. Retries of a transaction stop at the same deadline. There are three outcomes without a result, which clients all see as 503:

| Outcome | Meaning |
| --- | --- |
| not sent | The worker never received the command. |
| `unavailable` | The worker gave up before the commit. Nothing was changed, and nothing will be. |
| `unknown` | The commit was under way. Repeat the exact request to learn the result. |

A command past its deadline may still wait for the server, but it can no longer commit. While four such commands wait, new ones answer `unavailable`. Signing out still works then.

After an `unknown` answer, that commit may stay open for a while. Until it ends, the worker admits nobody to a voice channel, because the open commit may be a kick or timeout of the same member. A call that is already running keeps its lease until it has to be renewed.

## Changing the worker

Each feature has its own file in [`src/worker`](src/worker). The commands of the larger features are in a `*_commands.rs` file next to the rules and queries. A feature describes itself in one `FEATURE` constant, which lists its commands and collections. A new feature file needs its `mod` line and its entry in `FEATURES`, both in [`mod.rs`](src/worker/mod.rs).

- **Command.** Add a struct with `#[serde(deny_unknown_fields)]`, name it with `request!` together with an example, implement `MemberCommand` and list it in the feature's `commands`. Tests take every command from that list and check that it refuses unknown, repeated and missing fields and callers without access.
- **Access.** `MemberCommand` does not compile without a policy. [Dispatch](src/worker/dispatch.rs) checks the session and then the policy inside the command's transaction, and only then calls the handler. The handler reaches the database through the context that it receives and gets what the policy read as its last argument. Use a policy from [`access.rs`](src/worker/access.rs) or write one next to the feature. `AnyMember` checks no permission, so a test names the commands that use it.
- **Fence.** A command that writes must also write a row that role changes, kicks and timeouts write, usually with `departure_fence`. Without it, a member can lose a right between the check and the commit and the write still goes through. The access tests cannot see a missing fence. Test it by holding the command while another worker takes the right away, as [`invites.rs`](tests/port/invites.rs) does.
- **Effects outside the database.** The driver may run a handler again. Set `ctx.after` to end sessions once the transaction has committed.
- **Collection or index.** Add it to the feature's `collections` and describe it below. Startup, `--check`, each ping and `--init` read all of these lists, and the test fixture runs `--init`. Existing databases need a new required entry before the upgrade, so document the command that creates it.
- **Test with a real server.** Add an ignored test to the feature's file in [`tests/port`](tests/port), with shared helpers in [`support.rs`](tests/port/support.rs). The integration workflow finds it by itself. The workflow fails when a test from the base branch is gone, unless [`removed.txt`](tests/port/removed.txt) names it.

## Private data contract

Use a complete, validated database on a replica set. `--init` creates one. The adapter does not issue invites, migrate data or certify a restore. Keys below are embedded BSON `_id` values, in the listed order, with the normal unique index and simple collation. Use only canonical writers. An invite digest is 32 bytes of generic BSON binary.

| Collection | Key, in order | Other fields |
| --- | --- | --- |
| policies | origin, community | Boolean direct; nonnegative int32 or int64 joins; only until the owner joins, `owner_invite` with a 32-byte generic binary digest and int64 expires (Unix milliseconds) |
| ownership | origin, community | Pairwise member, positive generation and nonnegative revision |
| ownership_consents | origin, community, member | Positive target generation and nonnegative ownership revision; single-use |
| community_settings | origin, community | Name, nullable validated description and HTTPS icon, nonnegative revision |
| role_config | origin, community | Nonnegative int64 revision; roles, assignments and channels arrays. A role has id, name, int32 position, nullable color, hoist and permissions as a decimal string. An assignment has member, int64 generation and roleIds. A channel has id, name, type, nullable parentId, int32 position, nullable topic, int64 slowmode, permissionsMode, overwrites and, for a forum, forum. An overwrite has type, id, nullable int64 generation, and allow and deny as decimal strings |
| members | origin, community, member | Boolean active; nonnegative int64 generation; receipt only while active; optional canonical positive uint64 decimal string `discord_id` |
| member_timeouts | origin, community, member | Pairwise member; positive int64 generation and until (Unix ms), nonnegative int64 revision, validated requestId; retained after expiry and generation replacement |
| channel_tombstones | origin, community, channel | Nonnegative removal revision; retained to fence identifier reuse |
| invites | origin, community, digest | Boolean revoked; int32 remaining (0 to 1000); int64 expires (Unix milliseconds). Rows from the invite commands also have id, inviter, maxUses (int32) and BSON datetime createdAt |
| audit | member (full member key), generation (int64), scoped transfer revision, scoped transfer, timeout, kick or invite request, or scoped forum event key | event: joined, left, kicked, invite_created, invite_revoked, ownership_transferred, ownership_transfer_receipt, timeout_applied, member_kicked, forum_post_created, forum_reply_created or forum_thread_updated; forum events include actor, actorGeneration, channel, thread and event-specific starterId, visibility, messageId or lifecycle booleans |
| proofs | origin, community, proof (lowercase SHA-256 hex) | BSON datetime expires, TTL index with expireAfterSeconds 0 |
| chat_counters | origin, community | int64 next, initially 0; optional int64 departures fence |
| messages | origin, community, channel, seq (int64) | author, content, BSON datetime createdAt, logical `messageId` decimal string and UTC `bucket` (legacy rows derive these from seq) |
| nonces | origin, community, channel, author, nonce | seq (int64), hash (SHA-256 hex of UTF-8 content), logical `messageId` and `bucket` for adapter parity |
| forum_threads | origin, community, thread | channel, required visibility (`public` or `private`; legacy rows without it read as public), validated title, author, unique tags (at most 20), starterSeq, pinned/locked/archived booleans, createdOrder/activityOrder, BSON datetime createdAt/activityAt, nonnegative revision |
| forum_messages | origin, community, thread, seq (int64) | pairwise author, validated content, BSON datetime createdAt and starter boolean; the starter must match the thread author and createdAt |
| forum_nonces | origin, community, operation, target, author, nonce | lowercase SHA-256 request hash and canonical JSON response receipt; exact retries only |
| outbox | origin, community, event, thread, plus message or revision where applicable | type, ordering, actor/actorGeneration, channel/thread, BSON datetime createdAt and event details; written in the same transaction as the matching audit row |
| attachments | origin, community, attachment (`att-` plus lowercase SHA-256 hex) | channel, nonce, author, validated filename and content type, positive size, lowercase SHA-256 hex, either base64 data or `storage: object-v1`, BSON datetime createdAt and revoked boolean |
| attachment_nonces | origin, community, member, nonce | request hash and the content-addressed attachment ID; exact retries only |

An active receipt contains the previous int64 generation and either `direct: true` or the digest. Retain inactive rows after departure so the canonical mapping remains reserved. A restore must never roll generations back. The adapter alone cannot distinguish a missing member after an incomplete restore from a first join.

The `audit` collection must have a plain index with keys `{ "_id.origin": 1, "_id.community": 1, "channel": 1, "actor": 1, "event": 1, "createdAt": -1 }`. It bounds the forum write limits to at most ten entries for the burst check and the newest entry of each event for slowmode. Without it both queries scan the whole `audit` collection, including rows of other communities in the same database, inside the write transaction. That can outlast the gateway's five-second limit and hold up the worker's other requests. Readiness therefore fails closed if the index is missing, or exists only with its keys in another order or as a partial, sparse, hidden, unique, collated or TTL index.

The `members` collection must have a unique partial index with keys `{ "_id.origin": 1, "_id.community": 1, "discord_id": 1 }`, `unique: true`, and `partialFilterExpression: { "discord_id": { "$type": "string" } }`. The partial filter permits legacy rows without the field while enforcing one canonical Discord ID per scope across active and inactive rows. Readiness fails closed if this index is missing, has its keys in another order or has extra options. Existing databases must create the index only after verifying there are no conflicting canonical mappings; do not invent mappings during backfill. An index over the same three fields that has another key order or other options must also be dropped, because the check fails for as long as it exists: find its name with `db.members.getIndexes()`, run `db.members.dropIndex("<name>")` and then create the right one. Legacy rows without `discord_id` remain readable and are bound transactionally on their first verified resume or admission. A malformed stored value, more than one scoped owner, a member with a different stored ID, or an ID already owned by another scoped member returns a fail-closed error and never authorizes access. Every canonical grant rechecks the mapping and scoped ownership in the same transaction as each authorized operation, so direct database removal or reassignment invalidates existing canonical sessions; legacy grants retain the pre-canonical semantics and do not require a mapping.
