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
that both members stay signed in, and both histories. Two messages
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

[deploy/host](../../deploy/host/README.md) has a script and units that do all of this for one community on one machine. The steps below are for doing it by hand.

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

The command creates every collection and index that is missing, then writes the community's `policies`, `community_settings`, `chat_counters`, `role_config` and `upgrades` rows in one transaction. The community starts with the channel `general`, which every member can read, post in and upload files to. Nothing else needs to be done by hand. Then the [owner joins](#the-owner-invite).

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

`--owner-invite`, `--upgrade` and `--remove-unfinished-restore` need no more than the worker. A second community in the same database needs no more either. The user needs `readWrite` again only to create an index: when `--init` says that it lacks a right, or when an upgrade asks for one. Afterwards repeat only the last line above.

```js
db.getSiblingDB("intercord").updateUser("intercord_app", { roles: ["readWrite"] })
```

## Check a community's data

`intercord-mongo --check` shows that the worker can start. It does not notice most lost rows. `intercord-mongo --verify` reads everything one community stores and checks that it fits together. Use the same settings as for the worker, as the same system user:

```sh
intercord-mongo --verify
```

It reads all rows as they were at one moment, so the community can stay in use, and it never writes. It needs the `find`, `listCollections` and `listIndexes` rights. It looks for:

- a missing collection or index, a row that the worker cannot read, and a collection that this version does not know, unless its rows name another community,
- the owner, roles, timeouts, bans, consents, invites, names and removed channels, compared with the members and the audit history, for example an invite that was revoked but exists, or a member who is banned,
- webhooks that are missing, were deleted or differ from the requests that changed them, by an unknown member, or more than 15 in a channel,
- bots that are missing, differ from the request that made them, are people or joined again, more than 5 at once, and tokens of nobody who is a bot,
- joins, departures, kicks, timeouts and ownership transfers that the audit history should have but does not, or the other way round,
- messages, uploads and forum writes without their request receipt, audit row or outbox row, and the reverse,
- edits and deletions without their receipt or their row in `message_changes`, a deleted message that exists again, and a receipt that still describes one,
- reactions whose counts differ from who reacted, or whose message never existed,
- pins of a message that never existed or by an unknown member, more than 250 in a channel, and two with the same time, and pins that are missing or are there again although the audit log has one entry more for the other,
- a gap in the numbers of a channel's messages or changes, and read marks beyond the last message,
- messages, uploads, forum text and threads that differ from their receipt or last edit, for example a private thread that became public, and a thread that is not in the state its last update left,
- a message counter that is lower than the rows it counted,
- the community's picture: its SHA-256, type and sides, and the audit row of the change that set it,
- the banner: the same,
- custom emoji: the SHA-256 of each picture and whether it moves, who added it, the audit rows of its changes, and more than 50 of a kind,
- stickers: the same, with their tags and descriptions, and more than 5 of them,
- the icon of each role: its SHA-256 and type, or that it is an emoji, and the audit row of the change that set it,
- the dimensions of pictures: that they are within the limits and belong to an upload,
- every attachment: its row, its receipt, its file, the SHA-256 of its content, and that nobody but the uploader can open one that is in no message.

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

The exit code is also 2 for a community that still needs [`--upgrade`](#upgrading-an-existing-community), and other damage is reported all the same. A community that a newer version has upgraded is not read at all.

`invites of someone who has left` are real, also when nothing was lost. A worker from before [#261](https://github.com/ebaaay/intercord/pull/261) does not end a member's invites when they leave, and these can still let people in. The owner, or a member with `MANAGE_GUILD`, can revoke them.

A line that starts with `Note` is not damage:

- `files without an upload` are left by an upload that failed. One that was still going on when the check began can count too. They are also what remains if the rows of an upload that nobody posted are lost.
- `older data` was written by a version that stored less, and the worker still accepts it: uploads without a receipt (before [#173](https://github.com/ebaaay/intercord/pull/173)), removed channels without a record of it (before [#161](https://github.com/ebaaay/intercord/pull/161)), and timeouts that were numbered from zero after someone joined again (before [#207](https://github.com/ebaaay/intercord/pull/207)). An upload counts as damage instead if it is newer than the first one that is stored as a file or has an ID of its own, because those always had a receipt. So does a removed channel with a message that is newer than the first upload or thread. If this community never ran such a version, treat the note as a loss.
- `files that only their uploader can open` were posted by an older worker after the upgrade. Run `--upgrade` again.
- `reactions that an older worker left` belong to a message that a worker from before [#333](https://github.com/ebaaay/intercord/pull/333) deleted. Nobody can see them.
- `pins that an older worker left` belong to a message that a worker from before pins deleted. Nobody can see them. The next pin in a channel with 250 rows removes them.
- `pins that are missing, or a clock was wrong` and `pins that were taken away, or a clock was wrong` mean that the audit log says the opposite of what is there, and that the times of this message's changes go back by about a day or more. A clock that was more than a day wrong causes both: the audit log then loses the last entry before an earlier one. A clock that was behind has the same effect as one that was ahead. If no clock was that wrong, treat the note as a loss. If the pin is right as it is, nothing needs to be done: the note goes away when those entries expire. If the times go back less or not at all, it is a problem and not a note.
- `webhooks that an older worker left` belong to a channel that a worker from before webhooks deleted. Nobody can see or use them.
- `names of an earlier membership` were left by a worker from before [#408](https://github.com/ebaaay/intercord/pull/408). Nobody can see them.
- `messages without their words`, `words without their message` and `the word index is not complete` are about [message search](#the-word-index). `--upgrade` corrects all three.
- `changes that the audit history does not describe` are made by `replace_roles`, by `replace_channels` and by an `--upgrade` that grants `ATTACH_FILES` or `EMBED_LINKS`. From then on, roles and channels are never compared with their history, and damage in them that the worker accepts goes unnoticed. The audit row of a role or channel change that is lost has the same effect. If the community never had one of the three, treat the note as a loss.
- `values that differ from the last save` and `values that clients cannot show` are community settings that were changed in the database. If nobody did that, treat the note as damage.
- `not the picture of the last change` means that the picture was removed or replaced in the database. If nobody did that, treat the note as damage. It can also appear if two machines changed the picture at almost the same time and their clocks differ. A picture that no change ever set is not a note but a problem, `changes of the picture that are missing`, until the next change replaces it.
- `a replaced picture that no change set` is what remains after that: an earlier picture was put there or damaged in the database, or the audit row of its change is lost. This note never goes away.
- `not the icon of the last change`, `changes of role icons that are missing` and `a replaced role icon that no change set` say the same about the icon of a role. The first one also appears if the owner removed a role with `replace_roles` and then made one with the same ID.
- `icons that an older worker left` belong to a role that a worker from before role icons deleted. Nobody can see them, and a new role with the same ID starts without one.

It cannot notice a loss that nothing else records:

- an invite that is gone, or one that has its uses back, and the audit row of one that was revoked,
- a pending ownership consent, a spent sign-in proof, the receipt of an ownership transfer, the audit row of a role, channel or settings change or of a removed picture or role icon, or a removed channel that had no messages and was not deleted through `delete_channel`,
- what is inside `role_config`, if the worker still accepts it: a role, its permissions, its place or its members, or the settings, permissions and place of a channel. If every change so far was made with the commands for one role or one channel, no `--upgrade` had to grant `ATTACH_FILES` and none of their audit rows is lost, a role that is missing, came back or has permissions it never had is noticed. One that is back to earlier permissions is not. Then a channel must also be as its last change left it, apart from its place in the list. The check knows nothing about a channel that was never changed on its own, such as `general` in a new community. If the last change of `general` brought back what it was at first, any earlier version of it passes,
- an older ban in place of the last one, if the person did not join again in between,
- who gave the ownership away in the first transfer, if that one has no receipt,
- the name and picture that a sign-in told,
- the `icon` address, and the name and `direct` of a community whose settings nobody has saved yet,
- how someone joined, and the duration and the reason of a timeout,
- older community settings, or a Discord ID that is missing or belongs to another member,
- the time of a chat message, as long as the day is right, the time of an edit, and an edit that a later one replaced,
- which message an edited message answers, and whether it shows another file of the same author in the same channel,
- the newest message of a channel that is lost together with its receipt, if nobody has read, changed or answered it,
- the record of a moderator who took reactions away,
- a whole forum thread that is lost from all its collections,
- all reactions of a message lost at once, its counts and the rows of its members. A part of them is noticed, because the counts no longer fit,
- a poll and all its votes lost at once, because the message then looks like any other,
- the stickers of a message, for the same reason,
- whom a message mentions, because that depended on the rights of that moment,
- a webhook that is lost together with the audit row that made it, the audit row of one that ended with its channel or got a new token, and an earlier token in place of the last one,
- a pin whose first entry in the audit log is older than 44 days, or that was as often pinned as unpinned in the entries that are left,
- the newest row of a channel in `message_changes`, if it was for a reaction, a pin or a poll,
- what a member has read, and their recent times in `message_limits` and `reaction_limits`,
- several collections that are all from the same older moment, for example `messages`, `nonces` and `chat_counters`, or `attachments` and `attachment_nonces`. Always restore a whole backup.

- a sign-in that is lost, because signing out and time remove them too.

On a small virtual machine with three cores that was also busy with other work, 400,000 messages, a tenth of them edited, took 10 seconds and 120 MB of memory. Each further message needs about 190 bytes. The word index, which came later, adds a few dozen; that is not measured. MongoDB lets one consistent read take 300 seconds by default. A community that needs longer ends with exit code 2, and the answer names the setting to change, `minSnapshotHistoryWindowInSeconds`, and a value for it. Attachment files are read afterwards and do not count. The answer suggests at most four hours, because a few large uploads that are stored in MongoDB can make the estimate far too high.

Every attachment file is read in full, one after the other: about 85 MB a second on the same machine, which is 20 minutes for 100 GB, with one processor core in use. Nothing is printed until the end.

Every collection that a feature lists must name its check in [read.rs](src/worker/verify/survey/read.rs), or the worker does not compile. Links to other rows belong in [compare.rs](src/worker/verify/survey/compare.rs). Every storage test ends with `--verify`, so a new field, event or row that its check does not know fails the tests of the feature that writes it. A test that damages rows itself calls `skip_final_check` and says why.

## Back up a community

`intercord-mongo --backup` saves one community while it is in use, with the same settings and system user as the worker. It needs the same rights as [`--verify`](#check-a-communitys-data) and never writes to the database. Make a directory that only this user can open, here the user `intercord-host`:

```sh
sudo install -d -m 0700 -o intercord-host /var/backups/intercord
intercord-mongo --backup /var/backups/intercord
```

It creates `intercord-<community>-<UTC time>` in that directory:

| File | Content |
| --- | --- |
| `rows/<collection>.bson` | Every row of this community as MongoDB stores it, all from one moment. No other community's rows |
| `files/<sha256>` | The attachment files, without those of deleted messages |
| `manifest.json` | The community, the time, the version that made the backup, the problems that it found, the finished [upgrade steps](#upgrading-an-existing-community), and the size and SHA-256 of every file |
| `manifest.sha256` | The checksum of the manifest |

A backup gets its name only once everything that could be read is on disk. A run that is interrupted leaves at most a directory that begins with `.partial-`, and the next run removes it. Every backup needs the space for all files again. Without `--keep`, the command never deletes a finished one. Do not use a directory inside another backup or inside the attachment directory.

**It leaves 1 GiB and 1,000 files (inodes) free on that disk**, because the database often lies on the same one. It looks at the free space before it starts, while it saves the rows and before it copies the files, and otherwise makes no backup. Quotas are not looked at.

`--backup --keep 7 <directory>` also removes older backups. It first reads the new one again, with the checks of `--check-backup`, and gives it its name only if that finds no problem. Then the newest seven without problems stay, with the new one, and everything between them. **Nothing is removed if the community has a problem or no backup was made.** Before one goes, it is compared with the new one, as `--check-backup <new> <old>` does. If the new one lacks anything of it, or it cannot be read, it stays. Then the exit code is 1, stderr names it, and this repeats with every run until someone moves it away or deletes it. Older means by the time in the name. These always stay, and the answer counts those whose name looks like a backup of this community:

- a link, a file, or a directory with another name, of another system user or of another community,
- a backup in which a file was added, is missing or has another size, whose manifest was changed, or that a newer version made. A change that keeps the size of a file is not noticed here,
- a backup from a later time than the new one, which a wrong clock can leave behind,
- a backup that is write-protected or immutable, or that is a mount or has one in it.

A backup that is removed loses its name first. So a run that is stopped leaves only whole ones, and the next run removes the rest. Only files with the names that `--backup` gives are ever deleted. An unfinished one that cannot be removed is named on stderr, and stops nothing. With `--keep` the exit code is then 1.

It also makes the checks of `--verify`. Exit code 0 means saved, no problems found. With 1 it is saved, but with the problems that stdout names, so keep the older backups. It can then lack attachment files that are lost, damaged or closed to this user, even all of them if their volume is not mounted. Correct the cause and run it again. Exit code 1 also means that the backup is good but an older one could not be removed. With 2 no backup was made, and stderr says why.

A community that still needs `--upgrade` can be saved. The backup keeps it as it is, without the missing steps. One that a newer version has upgraded is refused, and so is a database with a collection that this version does not know, if a row in it can be of this community. So if you make daily backups with your own copy of the program, update it together with the worker: one from before [picture dimensions](#running-the-private-port) makes no backup once a picture has them. The [host scripts](../../deploy/host/README.md) use one program for both.

**A backup on the same disk does not survive that disk.** Copy it to another machine, and check the copy there:

```sh
intercord-mongo --check-backup <backup> [<earlier backup>]
```

This needs no settings and no database. It compares every file with the manifest, and says which kind of files are missing, changed, extra or replaced by links. Only if all are as they were saved does it read the rows, and make the checks of `--verify`. Run it as the user that owns the backup.

| Exit code and message | What to do |
| --- | --- |
| 0 | No problems were found. Keep it |
| 1, `This backup is damaged` | Its files changed, or some cannot be read. Copy it again or use another copy. If there is none, use an earlier backup |
| 1, `the community had problems then` | The backup is as it was made, with the problems that `--backup` named, such as missing attachment files. Keep it and the earlier ones, correct the cause and make a new one |
| 1, `This backup lacks data that the earlier one has` | The community itself lost data between the two backups. Keep the earlier one and delete no older ones. Run `--verify`, and find out who or what changed the database before you make more changes. After an older backup was put back, this is expected |
| 1 or 2, `A newer version` | Check it with that version. The backup can be good |
| 2, `could not be read` | The path is wrong or this user may not open it. This says nothing about the backup |
| 2, `not a complete backup` | It lacks its manifest or a directory, or the manifest was changed, or someone put its rows together by hand. Use another copy |
| 2, `The earlier backup cannot be used` | This is only about the second backup. Check the first one without it |

With an earlier backup of the same community it also finds what `--verify` cannot notice alone: rows that never go away in normal use but are gone, such as a row of `audit`, and rows that are older than before. It cannot tell a lost row from one that may go, such as an entry of `audit_log`, a reaction or an invite. `--verify` itself notices a lost ban by the audit history.

**It is not encrypted.** Whoever can read a backup can read all messages, Discord IDs and files of the community, including private threads. Directories have mode 0700 and files 0600. Encrypt every copy that leaves the machine. The checksums find damage, not a deliberate change.

A finished backup can be [restored](#restore-a-community).

**It does not hold any key or password.** Save these separately: the member key and signing key of the ID service, and the settings of the gateway. The gateway's own key and the MongoDB password can be new. Without the ID service's member key every member gets another host-local ID and is locked out of the restored community.

## Restore a community

`intercord-mongo --restore <backup>` puts a backup into a place that has nothing of its community: neither a row in the database nor a file in the attachment directory. It uses the settings and the system user of the worker. The database user needs the [rights](#database-rights) of `--init` and of the worker, which `readWrite` covers. `INTERCORD_ORIGIN` and `INTERCORD_COMMUNITY_ID` must be those of the backup, which `--check-backup` prints.

**Stop the gateway and every worker of this community first, and start them only at the end.** A worker that was running would go on with what it remembers, and new messages would get the IDs of messages that were lost, which clients may still show. Someone who signs in while the place is empty also leaves a row there: the restore then refuses with `already has data in the collection proofs`, for up to two minutes.

```sh
intercord-mongo --restore <backup> && intercord-mongo --check && intercord-mongo --verify
```

If attachment files survived, for example because only the database disk was lost, the restore refuses. Set `INTERCORD_ATTACHMENT_OBJECT_DIR` to a new, empty directory for this command **and for the worker**. The backup has every file that it needs. Keep the old directory until `--verify` passes. `--check` does not look at files. Only `--verify`, with the worker's settings, notices that the worker still uses the old directory or none.

1. It makes all checks of `--check-backup`. A backup with problems is refused, unless they are [some that you can accept](#accept-the-problems-of-a-backup).
2. It creates missing collections and indexes and writes every row as it was saved, and the attachment files. Other communities in the same database are not touched.
3. It reads everything back, compares it with the backup and makes the checks of `--verify`.
4. Only then, with one last write, it opens the community.

Exit code 0 means restored. With 2 the community is not open, and stderr says why and whether anything was written. In one case, if the answer to the last write was lost, it can be open, and stderr says so. `--check` then gives the answer.

**If it is interrupted, the community stays closed.** This also holds after a crash, a full disk or a lost connection. Until the last write, its row in `policies` holds a mark that no worker accepts. `--check` names the unfinished restore, and `--init`, `--upgrade`, `--verify`, `--backup` and another `--restore` refuse. Correct what stopped it, check that the gateway is stopped, and remove what was written:

```sh
intercord-mongo --remove-unfinished-restore <backup>
```

- `<backup>` is the one that you want to restore next, also another one than before. It is only read. Nothing is removed before all of it has passed `--check-backup`, because the unfinished restore could be the only copy.
- It removes every row of this community, also what a sign-in or an older `--upgrade` left there, and the mark last. Other communities are not touched. Without the mark it refuses, so it never removes a community that is open. The database user needs the [rights](#database-rights) of the worker.
- **It never deletes attachment files,** because it cannot know who wrote them. If the attachment directory holds files of this community, it prints what their names begin with. Then set `INTERCORD_ATTACHMENT_OBJECT_DIR` to a new, empty directory, for `--restore` and for the worker. An interrupted run can also leave a `.upload-` file, which names no community.
- If a restore or another removal is still running, it stops by itself and changes nothing more. After a killed one this command can wait for a minute and a half, until MongoDB ends what was left open.

Exit code 0 means removed: run `--restore` again. With 2 stderr says why, and whether it stopped halfway. Then the community is still closed, and it is safe to run the same command again.

**Upgrade steps that the community lacked are still missing.** `--check` then asks for [`--upgrade`](#upgrading-an-existing-community). A backup of a newer version is refused.

Use only this version until the community is open. Older ones do not know an unfinished restore, and their `--upgrade` can write into it.

Everything comes back as it was at the time of the backup, also invites and roles that were taken away since. Messages deleted since can be read again, people kicked or banned since are members again, and bans lifted since apply again. The keys and passwords [come from elsewhere](#back-up-a-community), because the backup does not hold them.

### Accept the problems of a backup

A community can be damaged before it is saved. `--backup` then says so with exit code 1. If there is no better backup, `--restore` takes this one all the same, if it has no other problems than these:

| Problem | What it means afterwards |
| --- | --- |
| `attachments: files that are missing` | The message is there, its file does not open. Uploading the same file again brings it back |
| `messages: messages that are missing`, `messages: channels with a gap between messages`, `message_reactions: reactions to a message that is gone` | The others are there. Answers to a lost message look like answers to a deleted one |
| Uploads, forum writes or messages `without a receipt` | Somebody who repeats such an old request could make it twice. Once the author deletes such a message, nothing says any more who asked for that. Then `--verify` names a problem that no later backup can be restored with, see below |
| Deletions `without a receipt`, if the audit history names the moderator | The same |
| `outbox: forum writes that are missing` | Nothing. No program reads them yet |
| `a needed index is missing or wrong` | Nothing. A restore makes every index anew |

`--restore` prints the problems, restores nothing and names a code. Repeat the command with it:

```sh
intercord-mongo --restore <backup> --accept-problems <code>
```

The code belongs to this backup and to exactly these problems. The restore opens the community only if it has the same ones and no others, and `--verify` keeps naming them, with exit code 1. `--remove-unfinished-restore` takes the same code, because it must not remove anything for a backup that could not be restored afterwards.

Everything else stays refused:

- **every hole that the check notices in the members, bans, timeouts, roles, channels, invites, ownership or the audit history,** and rows that contradict each other. Somebody could be back in, or have a right that was taken away. A hole that can also have a harmless cause counts too: a deletion without any record of who asked for it, and these [notes](#check-a-communitys-data) of `--verify`: `changes that the audit history does not describe`, `values that differ from the last save`, both notes about pictures and `removed channels without a record of it`. So do fewer saved settings than their revision says, which `--verify` does not mention,
- **a row that the worker cannot read.** Nobody knows what it said, and the worker could fail at it,
- **a lost message that was pinned, started a thread or showed a file,** because its pin, thread or file says something else,
- **the newest messages of a channel.** The next message would get the number of a lost one, together with its receipt and reactions,
- **a collection that was missing as a whole, if the worker needs it,** and every other problem that the backup names and that cannot be seen in it, or the other way round,
- a backup that is damaged, incomplete, of another community or of a newer version, and one that says that there were no problems.

**What `--verify` cannot notice is not refused either.** [The list](#check-a-communitys-data) is above. Of the audit history these are the rows of a revoked invite, of an ownership transfer's receipt, of a webhook that ended with its channel or got a new token and of reactions that a moderator took away, and a change of a role or a channel of which every row is lost. An invite that was revoked and is back is noticed only if one of its rows is left. Rows of `audit_log` expire, so nobody can tell that some or all are missing.

`--check-backup` says which of the two it is. If the community still runs, repair it there and make a new backup.

## Running the private port

Build from the root with `cargo build --locked --release --manifest-path services/storage-mongo/Cargo.toml --bin intercord-mongo`. Set `INTERCORD_ORIGIN`, `INTERCORD_COMMUNITY_ID` and `INTERCORD_MONGO_URI_FILE`. The gateway reads the same community ID and starts only when it is a lower-case UUID with hyphens. It serves that one community and answers 404 for every other. `INTERCORD_MONGO_URI_FILE` is an absolute path to a private read-only file (0400 or 0440) with no trailing newline. The [parser](src/worker/config.rs) accepts only a direct, authenticated Unix socket for the `intercord` replica set and database, using `intercord_app` and a random 64-character lowercase hex password. Keep the socket owner-only. No TCP fallback. Run `intercord-mongo --check` with the same configuration: exit zero means a writable primary, scoped policy, counter, collections, the proof-expiry index, the scoped canonical-member unique partial index, the forum write-limit index on `audit` and a finished [upgrade](#upgrading-an-existing-community) were found. Index keys must be in the documented order. The worker makes the same checks when it starts and on every ping. The features [list every collection and index](src/worker/schema.rs) and say which of them these checks require. Neither the worker nor `--check` creates or repairs anything. To set up a new community, use [`--init`](#create-a-community).

Set `INTERCORD_ATTACHMENT_OBJECT_DIR` to an absolute owner-only directory (0700) when uploads should be stored as private immutable files instead of inline base64 fields. The worker checks the member and the permission, then writes the file, and only then opens the transaction that stores its row and checks both again. Other members' messages therefore cannot hold up a large upload. An upload that is refused or lost in between can leave a file that no row names. The worker writes and fsyncs a temporary 0600 file, hard-links it into the directory under a scope-bound digest name, verifies the digest on every read, and only then commits the MongoDB metadata and nonce receipt. A configured directory is required to be present and private at startup and at `--check`. Existing inline rows remain readable. Uploading to a text or announcement channel, and posting there with files, needs `ATTACH_FILES` as well as the right to post. The directory reports it as `canAttach`. Only the uploader can read a file until a message uses it. After that, everyone who can read the channel can. Turning the channel into a forum or voice channel closes its files together with its messages. Every upload gets an ID of its own, so nobody can find out from the bytes whether someone else has stored the same file. Files from older workers can keep an ID made from their bytes. An upload shares the scope write fence with posts, departures and role changes, so one that began before a kick or a lost permission is checked again and refused. Object files are content-addressed within one community scope, so identical bytes are shared while attachment IDs and authorization remain separate. Include the object directory with the MongoDB database and keys in backups. The worker does not garbage-collect orphaned objects or restore missing files.

When a PNG, JPEG or WebP is uploaded, the worker reads its width and height from the header, without decoding it. Pages give them to a gateway that asks:

- `message_page` with `"dimensions"` in `with` adds `width` and `height` to each attachment whose dimensions are known, also in `updated`. No other answer has them, because older gateways and clients refuse a field that they do not know. `ping` has `"attachmentDimensions": 1`.
- They are the sides of the picture as it is shown. The header names them, and an EXIF orientation from 5 to 8 swaps them in a PNG or JPEG. Chromium does not turn a WebP, so its orientation is ignored. Without a valid orientation the picture counts as not turned. A side can have 16,384 pixels and a picture 40 million, as in the [thumbnail service](../media/README.md). A picture that is larger or cannot be read is stored without dimensions, and its upload is not refused for that. Uploads from before this version have none either.
- `attachment_dimensions` has one row for each picture, because the rows of `attachments` can hold whole files. MongoDB creates it with the first picture, so an upgrade needs no preparation. The row goes when a deletion withdraws the file. A worker from before dimensions can run beside this one. It leaves the row, which `--verify` notes. Its own `--verify` calls the collection damage and its `--backup` refuses, so use this version for both.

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

`renew` replaces a bearer digest with the client's next one, by the [renewal rules](../../docs/host-membership-increment.md#session-renewal). It first runs the same transaction as `auth`. Both answer with `sign_in`, an ID that the gateway may send as `session` in every command except `renew`, `resume` and `join`. The rules are in [`grants.rs`](src/worker/grants.rs), and sign-ins with their replaced digests are [stored](../../docs/host-membership-increment.md#what-the-host-stores) in `sign_ins`. Without that collection they live in the worker's memory and end with it. Each member has at most ten. `renew` answers `reused` when it has ended a sign-in that two parties used, and `revoke` adds `"ended":true` when there was a sign-in to end. Both answer `unavailable` or `unknown` while that is not stored for certain. The worker then refuses the sign-in and stores its end later.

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

The `community_settings` collection holds what a community shows of itself. Each
scope has one exact row with `_id` containing `origin` and `community`, a
`name`, a nullable `description`, a nullable HTTPS `icon` and a nonnegative
`revision`. The worker rejects a missing, cross-scoped or extra-field row and
wrong types instead of inventing defaults. The public `settings` command returns only
the name and versioned branding fields. Existing databases require an operator
backfill after verifying the scope and chosen values in a backup.

### Changing the settings

`GET /v1/communities/{id}/settings` returns `revision`, `name`, `description` and
`direct` (whether people can join without an invite). `PUT` takes the same four
fields, a `request_id`, and in `from` the name, description and `direct` that
were read. The current owner may use both, and so may a member with
`ADMINISTRATOR` or `MANAGE_GUILD`. They can also open and close the community,
which in Discord would be a matter of invites: listing a server publicly there
needs `ADMINISTRATOR`.

Before this command, `MANAGE_GUILD` (bit 5) did nothing. List the roles that
have it, or `ADMINISTRATOR`, before you upgrade. `everyone` means every member:

```js
db.role_config.find().forEach(({ _id, roles }) => roles
  .filter(role => (BigInt(role.permissions) & (1n << 5n | 1n << 3n)) !== 0n)
  .forEach(role => print(_id.community, role.id, role.name)));
```

- **Conflicts.** A save names the revision and the values that were read. If
  somebody else saved in the meantime, the answer is 409 and nothing changes.
  The same happens after an operator changed a value in the database, also
  without raising the revision. One revision covers the name, the description
  and the join policy, which is stored in `policies`.
- **Retries.** Each save that changes something writes one `settings_changed`
  audit row with the member, the time and all three values `before` and `after`.
  The same request from the same membership finds that row and gets the first
  answer again. The same `request_id` for anything else is a conflict.
- **Joining.** Every join writes the `policies` row. A join that began under the
  old policy meets the change there and is decided again under the new one.
- **Lost rights.** The save takes the shared write fence, so it cannot commit
  after a transfer, departure, timeout or role change that took the right away.
- **Text.** A name has at most 100 and a description at most 160 UTF-16 code
  units, without spaces at the ends. Both need a visible character. Control,
  direction and invisible characters and line separators are refused, because a
  client signs a member out when it cannot show the name. `--init` and the
  worker use one function, and the gateway and the client share its
  [test vectors](../../packages/protocol/community-text-vectors.json).
- **Limit.** Ten saves in ten seconds for each member, because each one makes
  every connected client read again. The answer is 429 with the wait.
- **Stored by an operator.** A value that clients refuse does not close the
  community. The worker shows the name without the refused characters and leaves
  out a bad description or icon, such as an address with capitals in the host
  name. `--check` fails then and says so, and the next save through the settings
  replaces the bad values.

The gateway tells connected members to reload after a save, and when the answer
to one was lost. If a save commits only after the gateway has stopped waiting for
it, they can miss it until their next read, at most a minute later. Their
sessions and calls continue. Audit rows are never deleted. `icon` in this row is an operator's old address. The picture that members can change has a row of its own.

### The community's picture

`icon_set` replaces or removes the picture, for whoever may change the settings.
`icon_get` returns it and needs no session: like the name, it is shown before
someone joins. No gateway route uses either yet.

| Command | Fields | Answer |
| --- | --- | --- |
| `icon_set` | `session`, `request_id`, `from` (the hash that the member saw, or null), `source` (the SHA-256 of the upload) and `image` (`type`, `width`, `height` and `data` in base64), both null to remove it | `icon` (the hash that this request set, or null), `changed`, `retry` |
| `icon_get` | none | `icon`: null, or `hash`, `type`, `width`, `height` and `data` |

- **Content.** At most 1,100,000 bytes and 512 by 512 pixels, as the
  [thumbnail service](../media/README.md) writes them: PNG, or baseline JPEG. The worker
  compares the first bytes with the type and the sides and takes the hash
  itself. It never decodes a picture, so a gateway must send only what that
  service made. The hash is the first 32 characters of the SHA-256.
- **Conflicts and retries.** If the current picture is not `from`, the answer is
  a conflict. A change writes one `icon_changed` audit row, which answers the
  same request again. `source` and not `image` decides whether it is the same. A
  picture and a name that are saved at once do not conflict.
- **Limit and lost rights** are as for the settings, with ten changes in ten
  seconds counted on their own.
- **Only the current picture** is stored. The one before is gone at once, and the
  audit log keeps both hashes, never a picture.
- **A damaged row** does not close the community. `settings` gives null for one
  that cannot be read, and the next change replaces it. If only the content is
  damaged, `icon_get` answers `unavailable`: remove the picture and set it again.
- **An older worker beside a newer one,** or after a rollback, leaves the picture
  alone, and so does a transfer of the ownership. Once a picture was set, its
  `--verify` reports an unknown collection and event, and its `--backup` refuses
  to run. A newer worker needs no `--upgrade`.

### The banner

`banner_set` and `banner_get` are for the wide picture above the channels. They have
the fields, answers, limits and rules of the picture above, with `banner` in place of
`icon`, and ten changes in ten seconds of their own. Three things differ:

- `banner_get` needs a session, and a member who is timed out may use it too.
- `settings` does not name it. `banner: true` in `directory` and `discord_guild` adds its
  hash or null, and so does `guild`, the community's ID in Discord's form, in
  `editable_settings`. Older gateways do not ask, and get what they always got.
- The audit row is `banner_changed` and the change in the audit log `banner_hash`.

`ping` names it as `communityBanner`. The gateway's route is in
[the document on expressions](../../docs/expressions.md#the-banner).

### Custom emoji

Members with the right to do so add, rename and remove the community's own emoji.
The rules are Discord's for [emoji](https://docs.discord.com/developers/resources/emoji).
The gateway has [routes](../../docs/expressions.md) for them. Messages and reactions cannot
contain such an emoji. `ping` names them as `customEmoji`.

| Command | Fields besides `session` | Answer |
| --- | --- | --- |
| `emoji_add` | `request_id`, `name`, `data` (the file in base64) | `emoji` (its ID), `changed`, `retry` |
| `emoji_rename` | `request_id`, `emoji`, `from` (the name that the member saw), `name` | the same |
| `emoji_remove` | `request_id`, `emoji` | the same |
| `emojis` | optional `guild` | `emojis`, the oldest first, each with `id`, `name`, `animated` and, for whoever may add or change emoji, `creator` |
| `emoji_get` | `emoji` | `type` and `data` |

- **Rights.** `CREATE_GUILD_EXPRESSIONS` (bit 43) adds emoji and changes one's
  own. `MANAGE_GUILD_EXPRESSIONS` (bit 30) changes and removes all, but adds none.
  Only the owner and administrators can do either until a role has the permission.
  The owner, or whoever may manage roles and holds it, gives it to one. Every member can list the emoji and fetch their pictures.
- **Names** have 2 to 32 characters: A to Z, a to z, digits and underscores. As in Discord, two
  emoji can have the same name.
- **Pictures** are PNG, JPEG, WebP or GIF of at most 256 KiB. The worker reads the
  type from the bytes. It never decodes a picture. Unlike Discord, it does not make
  a large one smaller, so more than 512 by 512 pixels are `invalid`. The picture of
  an emoji never changes. A GIF must be complete, with its last byte. A JPEG
  that names more pictures in the same file (`MPF`, as in HDR photos) is `invalid`.
- **At most 50 still and 50 animated emoji.** The next one is a `conflict`. A GIF is
  animated if it has more than one frame. An animated WebP or PNG counts too.
- **IDs** hold the time in the layout of Discord's IDs and random bits.
- **Conflicts and retries.** A name other than `from` is a conflict. A change writes
  one `emoji_changed` audit row, which answers the same request again, and one entry
  in the audit log. The current name again changes nothing and writes nothing.
- **Limit and lost rights** are as for the settings, with ten changes in ten seconds
  counted on their own.
- **Emoji stay** when the member who added them leaves, is kicked or is banned. They
  are that member's own again after joining again.
- **For Discord's API,** `emojis` takes the community's ID in Discord's form as
  `guild`, and answers `not_found` if it is another one. Then `user` is who added
  an emoji, as in `discord_messages`, and stands in place of `creator` under the
  same rule. `me` is the member who asks, or null without one of the rights, and
  `canAdd` says whether they may add emoji. A gateway must ask that before it
  works on an uploaded picture. `role_settings` also takes `guild`, and then adds
  `discordId`, `icon` and `emoji` to each role. `ping` names both as `expressions`.
- **A damaged picture** makes only its own `emoji_get` answer `unavailable`, and the
  emoji can be removed. A row that cannot be read does so for all these commands. An
  emoji that was changed or deleted in the database is a problem for `--verify`.
- **An older worker beside a newer one,** or after a rollback, leaves the emoji alone.
  Once one was added, its `--verify` reports an unknown collection, event and
  actions, and its `--backup` refuses to run. A newer worker needs no `--upgrade`.

### Stickers

The same members keep up to five stickers. The rules are Discord's for
[stickers](https://docs.discord.com/developers/resources/sticker) without boosts.
The gateway has [routes](../../docs/expressions.md#stickers) for them. `ping` names them as `stickers`.

| Command | Fields besides `session` | Answer |
| --- | --- | --- |
| `sticker_add` | `request_id`, `words`, `data` (the file in base64) | `sticker` (its ID), `changed`, `retry` |
| `sticker_update` | `request_id`, `sticker`, `from` (the words that the member saw), `words` | the same |
| `sticker_remove` | `request_id`, `sticker` | the same |
| `stickers` | `guild`, the community's ID in Discord's form | `stickers`, the oldest first, each with `id`, its words and perhaps `user`, and `canAdd` and `me`, all as in `emojis` with `guild` |
| `sticker_get` | `sticker` | `type` and `data` |

- **Words** are `name` (2 to 30 characters), `tags` (1 to 200) and `description` (null, or
  2 to 100), each one line without marks that turn text around.
- **Pictures** are still PNG or JPEG of at most 512 KiB and 320 by 320 pixels, as the
  thumbnail service makes them. The worker reads the type, the sides and whether it
  moves from the bytes, and never decodes one.
- **Rights, IDs, conflicts, retries, limits, damaged rows and who has left** are as for
  custom emoji. The sixth sticker is a `conflict`. Changes write a `sticker_changed`
  audit row, and have ten places in ten seconds of their own.
- **An older worker beside a newer one** leaves them alone, with the same results of its
  `--verify` and `--backup` as for emoji. A newer worker needs no `--upgrade`.

### Changing channels

The owner, and a member with `ADMINISTRATOR` or `MANAGE_CHANNELS`, can change
single channels and categories. They need to see the channel too: a hidden one
answers 404, as one that does not exist.

| Request below `/v1/communities/{id}/channel-settings` | What it does |
| --- | --- |
| `GET /{channel}` | The stored values of one channel |
| `POST` with `name`, `type`, `parent` and, for a forum, `forum` | Creates it as the last one in the category `parent`, or without one for null. The host chooses the ID. With `private: true`, which also needs `MANAGE_ROLES`, only its maker, the owner and administrators see it |
| `PATCH /{channel}` with `changes` | Changes any of `name`, `topic`, `slowmode`, `guidelines`, `tags` and `type`. The type can only change between text and announcement |
| `POST /{channel}/move` with `from` and `to` | Puts it below `after` in the category `parent`. Null for `after` is the first place |
| `POST /{channel}/delete` with `name` | Deletes it. `general` cannot be deleted |

- **Conflicts.** Each change says what the member saw: `{"from": …, "to": …}` for
  a value, the old place for a move, the name for a deletion. It is refused with
  409 only if exactly that has changed since. Two people can therefore work on
  different channels, or on different values of one, at the same time.
- **Permissions stay.** A channel that leaves its category takes a copy of the
  category's overwrites with it, unless the new category has the same ones. The
  channels of a deleted category stay, without a category. So neither a move nor
  a deletion shows a private channel to anyone.
- **Deleting.** The messages stay in the database, but nobody can reach them, and
  the ID is never used again. Calls in a deleted voice channel end, and no others.
- **Announcements.** Turning an announcement channel into a text channel also needs
  `MANAGE_MESSAGES` there, because everyone could post in it afterwards.
- **Hidden categories.** A category that a member may not view is listed if they see
  a channel in it. They cannot change it or put anything into it.
- **Size.** At most 200 channels and categories, and 2,000 overwrites in all of them
  together, because the owner reads them in one answer. A change beyond that gets
  429 without a wait, for example the deletion of a category with many overwrites and channels.
- **Retries and limit.** Each request has a `request_id`. Its audit row,
  `channel_changed`, holds the member, the time and the channel before and after,
  and answers the same request again. For a deleted category it also lists the
  channels that were in it (`released`). Ten changes in ten seconds for each
  member. A repeated request and one that changes nothing do not count, and they
  neither end calls nor tell anyone to read again. If the worker itself had to
  repeat a change because MongoDB's answer was lost, it answers `unknown`. The
  gateway then ends every call and tells everyone, and the member's next try
  learns that the change was saved.

`PUT /v1/communities/{id}/channels` still replaces the whole list and is for the
owner only.

### Changing who can use a channel

This needs `MANAGE_ROLES` as well as `MANAGE_CHANNELS`, or `ADMINISTRATOR`, or
the owner. A hidden channel answers 404 here too.

| Request below `/v1/communities/{id}/channel-permissions` | What it does |
| --- | --- |
| `GET /{channel}` | The rules for roles and members that apply, whether they come from the category (`synced`), what each role may do in the community, and what the reader may do here (`own`) |
| `PATCH /{channel}` with `changes` | Changes up to 50 rules. Each names a role or member by `type` and `id`, and the bits `from` and `to`. No bits at all is no rule |
| `POST /{channel}/sync` with `from` | Drops the channel's own rules and uses those of its category again. `from` lists every rule that gets lost |

- **Only what you have.** A member can change a permission only if they have it
  in that channel themselves, whether they allow it, deny it or remove a rule.
- **Not for a channel.** `ADMINISTRATOR`, `MANAGE_CHANNELS` and `MANAGE_ROLES`
  count for the whole community, so no rule can get them. An older rule that has
  them can stay or go.
- **Synchronized channels.** The first change of a synchronized channel copies the
  category's rules into it. After that the category no longer decides about it.
- **Conflicts, retries and limit** work as for the other channel changes, and
  share their audit event and their limit. A rule that someone else changed in
  the meantime gives 409, and then nothing of the request is saved.
- **Calls.** A call ends only in the voice channels whose rules changed.

### Changing roles

The worker has four commands for the owner and for members who hold
`MANAGE_ROLES` or `ADMINISTRATOR` in the whole community. The gateway has no
routes for them yet.

| Command | What it does |
| --- | --- |
| `role_settings` | All roles, highest first, which of them the reader may change (`editable`) and which permissions (`own`) |
| `role_create` | Creates a role just above `everyone`. The host chooses the ID |
| `role_update` with `from` and `to` | Changes any of `name`, `color`, `hoist` and `permissions` |
| `role_delete` | Deletes a role with all its assignments and channel rules |

- **Rank.** Only the owner can change a role at or above their own highest one.
  `everyone` cannot be renamed or deleted.
- **Only what you have.** A member can set or clear a permission only if they have
  it in the whole community and this version enforces it. Other stored bits stay.
- **Deleting a role lifts its denials too,** in every channel, for the members who
  had it. As in Discord, this needs no permission in those channels.
- **Retries and limit.** The audit row `role_changed` answers the same request
  again, with the role as it was then. Unlike for channels, a request that
  changes nothing also writes one and counts towards the ten changes in ten seconds.
- **Calls.** `voice` names every voice channel if a role was deleted or its
  permissions changed. It can name hidden ones, so it is not for the client.

### The icon of a role

A role can have one icon: a picture or one Unicode emoji, never both, as in
Discord. `role_icon_set` sets, replaces or removes it, and `role_icon_get`
returns it. `ping` has `"roleIcons": 1`. The gateway has [routes](../../docs/expressions.md#role-icons) for both.

| Command | Fields | Answer |
| --- | --- | --- |
| `role_icon_set` | `session`, `request_id`, `role`, `from` (the hash or the emoji that the member saw, or null), and either `source` (the SHA-256 of the upload) with `image` (`type` and `data` in base64), or `emoji`. The others are null, and all three to remove the icon | `icon` (a hash) and `emoji`, as this request set them, at least one of them null, `changed`, `retry` |
| `role_icon_get` | `session`, `role` | `icon`: null, or `hash`, `type` and `data`, or `emoji` |

- **Who.** Setting an icon needs what `role_update` needs for a name, so nobody
  can give `everyone` one. Every member can read it, also during a timeout,
  because the directory names every role to every member.
- **Content.** At most 256 KiB and 512 by 512 pixels, PNG or baseline JPEG, the
  two types that the thumbnail service writes. The worker reads the type and the sides from the first
  bytes, compares the type and takes the hash itself. It never decodes a
  picture, so a gateway must send only what the
  [thumbnail service](../media/README.md) made. That service can write more than
  256 KiB for a small upload, such as a detailed picture with transparency. The
  worker refuses such a result as `invalid`. An emoji is one that reactions
  accept, in the same stored spelling.
- **In the lists.** With `roleIcons: true`, each role in `directory` also has
  `icon` (the hash) and `emoji`, and in `discord_guild` `icon` and
  `unicode_emoji`. Older gateways do not ask, and get what they always got.
- **Notice.** `changed` is true if the request changed the icon, also in the
  answer to an exact retry. The gateway then has to send the catalog notice, as
  for the community's picture.
- **Conflicts, retries, the limit, lost rights and damaged rows** are as for the
  community's picture. The audit row is `role_icon_changed`, and ten changes in
  ten seconds count for all roles together. The audit log has Discord's keys
  `icon_hash` and `unicode_emoji`.
- **Deleting a role** deletes its icon in the same transaction, with
  `role_delete` and with `replace_roles`.
- **An older worker beside a newer one,** or after a rollback, leaves the icon of
  a role that it deletes. Once an icon was set, its `--verify` reports an unknown
  collection and event, and its `--backup` refuses to run. A newer worker needs
  no `--upgrade`.

Message parity fields (`messageId`, `bucket`) and nonce parity fields are an
explicit operator backfill for existing databases. Derive `messageId` from the
canonical message sequence and `bucket` from `createdAt` in UTC. Verify every
message and nonce reference before enabling a future ScyllaDB dual-write. The
worker accepts legacy rows during the transition, but new writes include both
fields and malformed parity fields fail closed.

This increment stores a bounded ordered channel set in the durable role aggregate with categories, text and announcement records. Member history and post commands can route to durable text and announcement channels. Posting in either needs `VIEW_CHANNEL`, `READ_MESSAGE_HISTORY` and `SEND_MESSAGES` in that channel. An announcement channel also needs `MANAGE_MESSAGES`, so on existing hosts only the owner and administrators can post there until a role or a channel overwrite grants it, unless a role already has that bit (13). **As in Discord, `MANAGE_MESSAGES` also lets a member delete the messages of others.** Before this version it did not. So look at who has it before the upgrade, also through a role that was only meant for announcements. Allowing it with an overwrite in the announcement channel, instead of in a role, keeps both rights to the one channel. Both kinds share the nonce, burst and slowmode rules, and the directory reports each member's answer as `canSend`. The legacy `general` route remains available. It supports up to 200 channel records, 256 distinct members including retained departures, 4,096 live grants, and the latest 50 messages in order. Channel replacement is owner-only and revisioned. Removing a channel writes a scoped tombstone in `channel_tombstones` in the same transaction, and a removed identifier cannot be reused. Tombstones retain only the identifier and removal revision, so they do not disclose channel metadata to members. Existing deployments must create the empty `channel_tombstones` collection before upgrading, because readiness fails closed when the collection is absent. Operators must backfill tombstones for historical channel IDs that are absent from the active catalog before enabling reuse fencing. It permits ten fresh posts per member in ten seconds. Identical retries return the original message; changed content under the same nonce conflicts. Keep a consistent backup of all collections. Only expired proof rows are garbage-collected. There is no automatic history pruning or backup repair in this port.

A post can name an earlier message of the same channel in `replyTo`. The author can change the text with `message_edit` and remove the message with `message_delete`, as long as they can read the channel, even if they may no longer post there. `MANAGE_MESSAGES`, `ADMINISTRATOR` and the owner can delete the messages of others, whatever their rank, and nobody can edit them. These are Discord's rules. Each edit and deletion carries a nonce, and an exact retry returns the current state without writing.

A deleted message keeps its `_id`, `deletedAt` and original `createdAt`, so its sequence and Discord-shaped ID stay the same. Text, author, reply and file references leave the row in the same transaction, the content hashes leave the author's nonce receipts, and its files are withdrawn unless another message of the author still shows them. Nobody can read a withdrawn file, and its bytes in MongoDB, name, type and upload receipt are erased.

`discord_messages` reads up to 50 rows, newest first, using a channel Snowflake and an optional `before` Snowflake. It checks the same text and announcement history permissions as `message_page`. Message Snowflakes derive from the stored creation time, sequence and a channel-specific 22-bit offset. A collision across channels remains possible when both the millisecond and the low bits match. Pages resolve cursors within their channel and use sequence order across clock jumps and low-bit wraparound. Each row says whether the message is pinned. With `mentions: true`, `mentions`, `mention_roles` and `mention_everyone` say whom it mentions, as `message_page` does: the members as user objects like the author, the roles with their IDs in `discord_guild`. Without it these fields are empty. The gateway asks if `ping` has `"discordMentions": 1`. All 50 rows fit within 900 KiB without mentions and, with Discord IDs of 17 digits or more, 3 MiB with them, and the gateway takes up to 5 MiB.

With `after`, it reads the messages that come right after that one. They too come newest first, and with `before` as well only those between the two. `bots: true` adds `"bot": true` to authors and mentioned people who are or were [bots](#bots). `discord_post` posts a text by the same IDs. Both are described in [the contract for bots](../../docs/bots.md#commands), and a worker that has them says `"bots": 1` in `ping`. `allowed_mentions` of `discord_post` limits whom the text and the reply mention, in the form and with the rules of [Discord's field](https://docs.discord.com/developers/resources/message#allowed-mentions-object). It gives no right, and what contradicts itself is `invalid`. `null` inside it is the same as a missing field. Automatic moderation still counts every name in the text. A later edit mentions whom the text names and notifies nobody. A worker that has the field says `"allowedMentions": 1` in `ping`.

An older tombstone supplies `deletedAt` in place of `createdAt`. During a rolling upgrade, a delete by an older worker can therefore change a reply's parent Snowflake. Its original `before` cursor still works when the sequence is unambiguous. An older worker can report `unavailable` when directly addressing a tombstone written by the new worker.

What stays after a deletion:

- The author's nonce receipts name the author, the nonce and the sequence, without a hash. A moderator's deletion also writes one `message_deleted` audit row with the actor, the author and the sequence.
- For a file in object storage: the object itself, and an `attachments` row with author, channel, size, SHA-256 and upload time, so that a later clean-up can find the object. Nothing removes such objects yet. A file that was stored in MongoDB leaves only its ID. For new uploads the ID says nothing about the file. For one that was uploaded without `scoped` before this version, it is the SHA-256 of the bytes, so whoever has the same file can recognize it.
- Everything in older backups.

 A reply whose parent was deleted is returned with `parentDeleted`, and a new reply to it is refused with `not_found`.

Two collections belong to this. MongoDB creates them with the first edit or deletion, so an upgrade needs no preparation:

- `message_changes` has one row for each edit, deletion and change of reactions or pins, numbered per channel, without content or author. `message_page` returns a marker of the last change, and with that marker in `since` also what became of every message that changed after it. A client that was away learns of edits and deletions in pages it scrolled back to. The marker has a random part, so after a restore a change with the same number does not pass for the one the client knew. After more than 100 changes (1,000 with reactions or pins), more than 100 changed messages, more than 256 KiB of them or an unknown marker, the answer says `reset`, and the client starts again from the newest page. A restore that also undid posts is noticed only if the client knew a change that is gone. Sessions end with the worker, so stop it for a restore. The rows are never pruned.
- `message_limits` has one row per member and channel. It allows ten edits and deletions in ten seconds and remembers when deleted posts were written, so that deleting a message does not end slowmode or free a place in the burst limit. Edits and deletions neither wait for slowmode nor start it. A refused one says how long to wait, as for posts.

Deleted rows are never removed, so pages and the channel directory skip them through an index. Two more indexes keep the cost of a deletion apart from how much its author has written. The worker runs without all three, only slower. `--init` creates them. On an existing database, run this in `mongosh`, connected to the `intercord` database. Older workers can keep running meanwhile. Do it at a quiet time: each build reads the whole collection, which slows everything else down while it lasts.

```js
db.messages.createIndex({ "_id.origin": 1, "_id.community": 1, "_id.channel": 1, "_id.seq": -1 }, { partialFilterExpression: { author: { $exists: true } } })
db.messages.createIndex({ "_id.origin": 1, "_id.community": 1, "_id.channel": 1, "attachments.id": 1 }, { partialFilterExpression: { attachments: { $exists: true } } })
db.nonces.createIndex({ "_id.origin": 1, "_id.community": 1, "_id.channel": 1, "_id.author": 1, "seq": 1 })
```

The worker starts to use the first one at the next readiness check after its build has ended, without a restart. An index that is still being built counts as missing, also a required one. Without them, reading a channel behind a million deleted messages took about a second and the channel list 1.5 seconds, and deleting a message of someone with a million receipts 1.4 seconds, each while everyone else waits. With them, a page took 13 ms, the channel list 22 ms and a deletion under 20 ms, as with 100,000 rows.

`message_window` is a page away from the newest message, for the same readers and with the same `since` and `with` as `message_page`. `ping` has `"messageWindow": 1`, and the gateway advertises `memberMessageWindow.version` 1.

- `from: {"around": "msg-7"}` returns that message and as many on each side, up to `limit` (1 to 50) in all. Where one side is too short, the other fills the page. `nextBefore` and `nextAfter` are the first and last message sent if there are more on that side, or else null.
- `from: {"after": 7}` returns the messages that follow number 7, oldest first, and `nextAfter` only. The number may belong to a deleted message. Read on towards older messages with `before` in `message_page`.
- A message that was deleted, is only in another channel or never existed is `not_found` each time. A hidden channel is `denied`, whatever the message.
- To find the page it reads at most twice `limit` and one message of the channel, through the index that skips deleted ones. Without that index it also reads the deleted ones in between. The parents of replies and the changes come on top, as in `message_page`. An answer that is too large loses the messages furthest from the one that was asked for, and the cursors follow.

The older `history` and `history_page` commands keep their exact answers for older gateways. They leave out deleted messages and do not mention replies or edits. **Replace every worker of a community before anyone replies, edits or deletes.** After the first of these, a worker from before this version answers `unavailable` for every page of messages in that channel that would show a reply, an edited or a deleted message. Its channel list still works, but can name a deleted message as the newest. For the same reason, do not go back to one later. The same holds for a file: an upload without `scoped` that this version stored has an ID of its own, and an older worker that gets the same request again answers `unavailable`. A post repeated by an older gateway after an edit is answered with the text it sent.

Members react to messages with `react`, which says whether their own reaction with one emoji should be there. Repeating it changes nothing, so it carries no nonce. The permission rules follow Discord's [reaction endpoints](https://docs.discord.com/developers/resources/message#create-reaction) and [timeout permissions](https://docs.discord.com/developers/topics/permissions#permissions-for-timed-out-members).

- Everyone who can read the channel may join a reaction and take back their own. Being the first with an emoji on a message needs `ADD_REACTIONS` (64). `--init` gives it to `@everyone`, as Discord does. **On an existing community, only the owner and administrators can start a reaction until the owner gives `ADD_REACTIONS` to a role.**
- A message has at most 20 different emoji. The 21st is refused with `conflict`.
- With `MANAGE_MESSAGES`, `reactions_remove` takes away one member's reaction, one emoji or all of them, whatever the member's rank. A new request uses the reaction allowance and stores a nonce receipt even when nothing was removed. An actual removal also writes one `reactions_removed` audit row. Repeating a receipt does not remove newer reactions.
- Only Unicode emoji are accepted, from the table of the `emojis` crate. Different spellings of one emoji are stored as one. An emoji from a newer worker is shown by an older one, but the older one refuses to add it.

`message_page` includes reactions only with `"reactions"` in `with`, because an older gateway refuses a page with a field that it does not know. `reactors` names the members who used one emoji, 100 at a time, also those who have left. MongoDB creates the two collections on their first write, so an upgrade needs no preparation.

- `message_reactions` has one row for each member who reacted to a message and one row with the counts, which change together. Deleting the message deletes them in the same transaction. **A worker from before reactions leaves these rows behind when it deletes a message.** Nobody can read them, and they stay until someone removes them by hand.
- `reaction_limits` has one row per member. Twenty writes are allowed at once and then two a second, in all channels together and apart from posts and edits.

### Message pins

Members pin messages of text and announcement channels with `pin`, which says whether the message should be pinned, and read the list with `pins`. The rules are Discord's for [pinning](https://docs.discord.com/developers/resources/message#pin-message). `ping` has `"messagePins": 1`. The gateway advertises `memberPins.version` 1 when the worker supports pins.

The member routes use a bearer and start at `/v1/communities/{community}/channels/{channel}`.

| Request | Success |
| --- | --- |
| `GET /pins[?before={pinnedAt}]` | 200 with `{pins, more}`, with `{pinnedAt, by, message}` in each entry. Use the last entry's UTC timestamp with three fractional digits as the next cursor. |
| `PUT /pins/{message}` | 204 with an empty response. The request has no body or query. |
| `DELETE /pins/{message}` | 204 with an empty response. The request has no body or query. |

Malformed cursors, write queries and write bodies return 400. A missing or expired session returns 401. A hidden or missing channel or insufficient permission returns 403. A missing message on a write to a readable channel, an invalid route ID or an older worker returns 404. The 250-pin limit returns 409, rate limits return 429 with the usual member retry response, and untrusted or unavailable worker answers return 503.

On `GET /messages`, `with` takes a comma-separated list of distinct values, `pins` and `reactions`, in either order. The existing one-value form still works. The page has `canPin` when pins were requested and adds `pinned: true` to pinned rows in both `messages` and `updated`. Pin and unpin use the existing channel message `update` notice, after the socket rechecks read access.

Discord's [Get Channel Pins](https://docs.discord.com/developers/resources/message#get-channel-pins) uses `/messages/pins`, `limit` and a response with `items` and `has_more`. [Pin Message and Unpin Message](https://docs.discord.com/developers/resources/message#pin-message) use that path with a message snowflake and send a [Channel Pins Update](https://docs.discord.com/developers/events/gateway-events#channel-pins-update). Intercord uses host-local IDs, fixed pages of up to 50, and omits the system message and audit-log reason. Intercord's read-only `/api/v10` says `pinned` of each message in a channel's history, but it has no list of pins, so its pin routes return 404.

- `pin` needs [`PIN_MESSAGES`](https://docs.discord.com/developers/topics/permissions) (bit 51) and the right to read the channel and its history, and nothing else. `MANAGE_MESSAGES` [does not give it](https://docs.discord.com/developers/change-log). **Only the owner and administrators can pin until the owner gives it to a role.** The answer is `changed`. Pinning shares the allowance of edits and deletions.
- A channel has at most [250 pins](https://docs.discord.com/developers/topics/opcodes-and-status-codes). The next one is refused with `conflict`.
- **Repeats carry no nonce.** Repeating a request changes nothing while the message is as it asks. But a late repeat that arrives after someone else has unpinned the message pins it again, as in Discord.
- `pins` answers up to 50 `pins`, the last pinned first, each with `pinnedAt`, `by` and the `message` as in a page of messages, and `more`. `before` takes the last `pinnedAt`. The answer has the size limit of `message_page` below. Each page reads the rows of all pins in the channel and at most 51 messages, unless an older worker left rows.
- `message_page` with `"pins"` in `with` says `"pinned": true` of each pinned message, also in `updated`, and in `canPin` whether the member may pin there. The answers to a post or an edit never say what is pinned.
- An edited message stays pinned. A deleted one loses its pin in the same transaction, without an entry in the audit log. The pins of a deleted channel stay with its messages, and nobody can read either.
- `message_pins` has one row for each pinned message. MongoDB creates it with the first pin, so an upgrade needs no preparation. A worker from before pins can run beside this one. It leaves the row when it deletes a pinned message. Its `--verify` calls the collection and the new log entries damage, and its `--backup` refuses, so use this version for both. After a rollback, it shows pins in the audit log as entries of an unknown kind.
- Forum posts and threads cannot be pinned this way.

### Mentions

A text in a text or announcement channel names a member as `<@123>` with their Discord ID, a role as `<@&123>` with its `discordId` from `directory`, which names it if asked with `roleIds: true`, and all members as `@everyone`, as in [Discord](https://docs.discord.com/developers/resources/message). The worker works out who that is when it stores a text. `ping` has `"messageMentions": 1`. The gateway passes them on in message pages to clients that ask with `with=mentions`, and in the Discord-shaped history.

- Whoever may post may mention a member. `@everyone` and roles need [`MENTION_EVERYONE`](https://docs.discord.com/developers/topics/permissions) (bit 17) in the channel. Without it the text is posted as it is and mentions nobody. No role has Discord's "mentionable" switch yet.
- `--init` gives this right to `@everyone`. Discord does not say in words what a new server starts with, but the `@everyone` role in its [example of a server](https://docs.discord.com/developers/resources/guild#get-guild) has it (`49794752`). **In a community from before mentions only the owner and administrators have it** until the owner gives it to a role.
- `post` takes `mentionAuthor: true` beside `replyTo` to mention the author of that message, except oneself. Without it a reply mentions nobody. It is not part of the request's hash: a retry with another value gets the first result.
- An edit works the mentions out again with the rights of that moment, [as in Discord](https://docs.discord.com/developers/resources/message#edit-message). Whoever may no longer post in the channel can name neither `@everyone` nor a role that way. What it adds is kept apart as `added` and notifies nobody. The mention of a reply stays.
- `@here`, the ID of the `@everyone` role and everything in `code` or a block of it mention nobody. Nor do people who left and accounts that never joined.
- `message_page` with `"mentions"` in `with` adds `"mentions": {"everyone", "members", "roles"}` to each message that mentions somebody, also in `updated`, with member and role IDs of this host. It leaves out members who have left and roles that were deleted. A reply still names the author of a message that was deleted since. After an edit by an older worker it shows only the mention of the reply.
- **Members who cannot read the channel are stored and shown like others,** and the answer to a post or an edit never names anybody, so the writer learns nothing about their rights. Whoever reads the rows must check the rights of that moment, that the message is still there, and that its `editedAt` is the `edited` of the row.
- **Counting** (`"mentionCounts": 1` in `ping`): `read_state` and `mark_read` with `mentions: true` add `"mentions"`, 0 to 100, to each position: how many messages after it mention the member. Only `targets` count, never `added`, for the roles and channels that the member has now, without their own messages. 100 means 100 or more. After an edit by an older worker only the mention of the reply counts. Before the first mark (`revision` 0) nothing counts. After it, a channel that was never opened counts from its beginning and is listed, with `"message": null`, only if that gives a number. Without `mentions` the answer is the one from before.
- **Counting is limited, so that it holds up nobody else.** One answer looks at no more than 2,000 rows of mentions in all channels together, also those of deleted messages and of the member's own. Each channel gets the same share, and what some leave goes to those with more. Once that is used up, a channel where counting stopped early can show too small a number, or none, but never too large a one. With 200 channels that all have many mentions, each shows 10. The number is right again when the member has read some of them.
- The numbers are counted after the marks are saved, in a transaction of their own, for at most a second or half of the time that is left. MongoDB ends a query that takes longer. Then the answer has no `mentions` in any position, and a client keeps the numbers that it had.
- Large communities need the index of the upgrade step `message-mentions`. Without it the numbers are the same, but counting also reads the mentions of everybody else after the member's position, so it may not finish in time.
- **Mentions from before somebody joined can count,** because the time of joining is not stored. A new member, or one who comes back, marks every channel that they see on the first visit. A channel that they get to see later counts from its beginning.
- `message_mentions` has one row for each message that mentions somebody. `@everyone` is one entry, however many members there are. A text without a mention costs no query, an edit reads one row, and a deletion removes it.
- A worker from before mentions can run beside this one. What it posts mentions nobody, and it leaves the row as it was when it edits or deletes a message, which `--verify` notes. The next edit by a worker of this version puts it right. Its own `--verify` calls the collection damage and its `--backup` refuses, so use this version for both.
- Forum posts and threads cannot mention anybody yet.

### Polls

A member who may post in a text or announcement channel and has [`SEND_POLLS`](https://docs.discord.com/developers/topics/permissions) (bit 49) starts a poll with `poll_create`. The limits and rules are those of [Discord's polls](https://docs.discord.com/developers/resources/poll). `ping` has `"messagePolls": 1`.

- `--init` gives `SEND_POLLS` to `@everyone`. **On an existing community, only the owner and administrators can start a poll until a role has "Create Polls":** the owner or whoever may manage roles ticks it for `@everyone` or another role in the role settings, or allows it in single channels.
- `poll_create` takes `question` (one line of up to 300 characters, with something to see and no marks that turn text around), 1 to 10 `answers`, each with `text` of up to 55 characters and an optional Unicode `emoji`, `multiple`, whether a member may choose several, and `hours`, from 1 to 768 (32 days). Discord uses 24 hours and one choice when a request does not say. The answer is that of `post`, with the poll in the message.
- A poll is a message with the question as its text. So slowmode, the limits, the search and unread marks treat it like one, and automatic moderation checks the question and each answer. A question mentions nobody. The same `nonce` with the same poll returns it as it is now. With anything else, also a post of the same text, it is refused with `conflict`.
- `poll_vote` takes the member's whole choice in `answers`, the numbers from 1. An empty list takes the vote back. Whoever can read the channel may vote, but not during a timeout. Several answers in a poll with one choice, or an answer that it does not have, are `invalid`. Voting shares the allowance of reactions.
- `poll_end` ends it early. Only its author may do that, moderators and the owner of the community cannot. Otherwise the worker's clock ends it at `endsAt`, and nothing is written then. A vote after the end is refused with `conflict`.
- Both answer `changed` and the `poll`. Repeating a request changes nothing, also after the end, so neither has a nonce.
- `message_page` with `"polls"` in `with` adds `poll` to a message: `question`, `answers` with `id`, `text`, `emoji`, `count` and `me`, `multiple`, `endsAt`, `ended` and `voters`. `canPoll` says whether the member may start one there. A vote or the end reaches clients as an `update` of the message. The other lists of messages, such as `pins` and `search`, show the question alone.
- `message_edit` refuses a poll with `invalid`. A deletion removes the poll and its votes in the same transaction. Votes of members who left, were kicked or banned stay counted, and nobody can ask who voted for what.
- `polls` has one row per poll with its counts, and `poll_votes` one per member who voted. They change together. A row with counts that cannot be right makes the page `unavailable` for whoever asks for polls. MongoDB creates both collections with the first poll and vote, so an upgrade needs no preparation.
- A worker from before polls can run beside this one and shows the question as an ordinary message. It lets the author edit that text, but the poll keeps its question. It leaves both rows when it deletes a poll, which `--verify` notes. Its own `--verify` calls the collections damage and its `--backup` refuses, so use this version for both.
- Forum posts and threads cannot have polls yet.

### Stickers in messages

A member who may post in a text or announcement channel sends one to three different [stickers](#stickers) with `stickers`, a list of IDs, in `post`. `ping` has `"messageStickers": 1`.

- The worker looks for them in the transaction of the post, and a removal moves the same counter, so a sticker that is being removed is either sent or `invalid`. The answer has `stickers`, each with `id` and `name`.
- **A message without a text** is stored with the names as its text, such as `:Retro cat: :Dog:`. Whoever asks for stickers gets an empty `content` with them, and everybody else the names. So the limits, slowmode, the word index and unread marks treat it like any message. A text that is exactly these names counts as none too.
- A name mentions nobody and automatic moderation does not check it. It checks a text beside the stickers.
- The same `nonce` with the same content and stickers returns the message, also after a sticker was renamed or removed. With others it is a `conflict`.
- `"stickers"` in `with` of `message_page` and `message_window`, and `stickers: true` in `pins`, `search`, `message_edit` and `discord_messages` ask for them. `discord_messages` names them `sticker_items`, as Discord does. An edit without it cannot leave such a message without a text.
- `message_stickers` has one row for each message with stickers. The names in it never change. A deletion removes the row in the same transaction. A row that cannot be read makes a page `unavailable` for whoever asks for stickers. MongoDB creates the collection with the first one, so an upgrade needs no preparation.
- A worker from before stickers can run beside this one and shows the names. It lets the author edit the text, and the stickers stay. It leaves the row when it deletes the message, which `--verify` notes. Its own `--verify` calls the collection damage and its `--backup` refuses, so use this version for both.
- Forum posts, threads and webhooks cannot have stickers.

### Link cards

A message with a link can have a card with the title, a description and the name of the site, as in Discord. This process never opens a link. The gateway asks it which one to fetch, has the [link preview fetcher](../unfurl/README.md) do that, and brings back what the site said.

- `embed_wanted` names the link of one's own message, and `embed_set` stores its card. Both need the author's sign-in, the right to post in the channel and `EMBED_LINKS` (bit 14) at that moment. The link is always the one in the stored message, so nobody can have another one fetched or shown.
- It is the first `https` link to a site by its name. A link in `<…>`, in code or in a spoiler has no card, and neither has Discord's own address. [The shared cases](../../packages/protocol/link-vectors.json) say what counts. The name of a [sticker](#stickers-in-messages) that stands in for a text is no link.
- `embed_set` can bring the site's picture, as the [thumbnail service](../media/README.md) made it: a PNG or JPEG with at most 128 pixels on a side and 70 KiB. Discord shows it with 80 pixels, and a PNG of that size takes 66 KB without any compression. A page says only its hash and its sides. `embed_picture` gives the bytes to whoever can read the message at that moment, as long as it has this card.
- An edit that changes the link and a deletion remove the card in the same transaction. A card that arrives at that moment is refused, because all three move the same counter.
- `message_page` and `message_window` take `embeds` in `with` and then show `embeds` in the shape of Discord's. A new card is an update of its message in `message_changes`. It is no edit, and nothing becomes unread.
- `message_embeds` has one row for each card. MongoDB creates it with the first one. An older worker beside this one leaves the row of a message that it edits or deletes. Such a card is not shown, and `--verify` notes those of deleted messages. The `--verify` of a worker from before link cards calls the collection damage, and its `--backup` refuses, so use this version for both.
- Ping reports `linkPreviews: 1`.

### Message reply limits

The complete reply of `message_page` or `message_window` is at most 1,047,552 JSON bytes (1,023 KiB),
including the authors, the change list and every reaction. That leaves 1 KiB
below the gateway's port limit for framing and the HTTP cursor. A short page
continues from the oldest message it returned. The `updated` array still has
its own 256 KiB limit and asks the client to reset if it exceeds that limit.
Each `reactors` reply is at most 4,836 bytes with 100 member IDs. A reaction
write reply is at most 8,761 bytes, counting 20 entries, 19 digits for each count
and a conservative six JSON bytes for each of the 64 bytes allowed per emoji.

The `directory` command returns the owner, roles, channels and active members as one viewer may see them, in sections with digests. See [the member directory](../../docs/member-directory.md). It reads no messages apart from the newest ID of each visible channel, and it needs no collection or index of its own. The older `channels` command lists active members only: authors who left come with the history page that shows them.

`discord_guild` returns the signed-in member's visible Discord-shaped guild snapshot and its digest in one transaction. If the full reply exceeds 5 MiB, every channel sends only the `@everyone` overwrite, the caller's role overwrites and their own member overwrite, which preserves their effective permissions. `intercord_overwrites` is then `own` instead of `all`, so that a client does not work out the rights of others from it. If that reply still exceeds 5 MiB, the worker returns `unavailable` for the request.

Durable member timeouts are stored per target in `member_timeouts`, with a strictly validated row containing only the scoped `_id`, positive int64 `generation`, `until` (Unix milliseconds), nonnegative int64 `revision` and a 1-128 character `[A-Za-z0-9_-]` `requestId`. A timeout applies for 1-2,419,200 seconds (28 days) to one active member at the exact generation observed by the caller. Only the current owner at the exact owner generation, or a member whose `@everyone` role or assigned roles at their exact active generation include `ADMINISTRATOR` or `MODERATE_MEMBERS`, may observe or apply timeouts; role names never grant authority. Applying a timeout, and changing or ending one that is running, also follows the rank rule shared with `kick`: nobody can act on themselves or on the current owner, the owner can act on anyone else, and every other actor needs a highest assigned role strictly above the target's. Members without assigned roles have position zero, and `ADMINISTRATOR` does not bypass the hierarchy. As in Discord, nobody can time out a member who has `ADMINISTRATOR`, not even the owner: take the role away first, or kick them. If `@everyone` has `ADMINISTRATOR`, nobody can be timed out. The rule is checked inside the transaction from the current roles. Every retained timeout row is parsed strictly, including expired and older-generation rows, so malformed state fails closed.

The `apply_timeout` command validates those bounds and authorization in one transaction, fences concurrent membership and ownership changes with the shared `chat_counters` departure fence, writes the timeout row and one `timeout_applied` audit receipt, then returns the exact generation, `until`, `revision` and `retry` flag. The request ID is scoped by origin and community. A repeat with the exact same actor generation, target, target generation, duration and reason returns the original receipt with `retry: true` and writes nothing; any changed reuse of the request ID conflicts. The exact repeat still returns its receipt after a role change, as long as the actor keeps the permission to moderate. The `timeouts` command returns all active member generations and the unexpired timeouts of active members, sorted by member. Every moderator gets the same list, including members they cannot act on. The list does not say which members those are, and every refusal is a plain `denied`. The [member directory](../../docs/member-directory.md) tells a client the owner, the rank of every role and, for members who may act on others, which roles are administrators, so that a moderation screen can explain why a member cannot be changed. Each timeout is reported under the member's current generation, which is the one to use when changing it.

An unexpired timeout applies to the member until its original `until`, including every generation started by a later rejoin. As in Discord, it has no effect while the member is the current owner or has `ADMINISTRATOR`. It keeps running and stays listed, and it applies again if the member loses the role before `until`. Meanwhile nobody can extend it, but anyone who may act on the member by rank can shorten or remove it. Discord refuses that too. A member with a running timeout can neither consent to receive ownership nor receive it, administrator or not. The stored `generation` only records which one it was applied to. For everyone else, an unexpired timeout leaves the membership and every session alone and [limits what the member may do](#during-a-timeout). It is read from durable state in the transaction of every command, so it applies to every worker and session at once. The gateway ends the running calls and publishes a catalog invalidation after an accepted apply, so connected clients read their rights again. Applying a timeout again replaces `until` and advances `revision`, also across generations. Timeout rows are not deleted on expiry or generation replacement, an expired row never applies again, and expiry never deletes membership or changes its generation. Existing deployments must create the empty `member_timeouts` collection before upgrading because readiness fails closed when it is absent. Older workers ignored a timeout from an earlier generation, so a member could rejoin and receive ownership while a timeout was still running. An owner with such a row is exempt from it.

The `remove_timeout` command ends a running timeout at once. It needs the same permission and rank as `apply_timeout`, takes the target, its current generation and a request ID, and also works on an administrator. The row stays with `until` set to the current time and the next `revision`. One `timeout_removed` audit receipt records it. When no timeout is running for that generation, the answer is `conflict`. An exact repeat returns the original receipt with `retry: true` and leaves a newer timeout alone. The member's session on another worker works again at once. No session has to be started again.

#### During a timeout

As in Discord, a timed-out member keeps only [`VIEW_CHANNEL` and `READ_MESSAGE_HISTORY`](https://docs.discord.com/developers/topics/permissions). They can also sign in, take back their own messages, which [needs no permission](https://docs.discord.com/developers/resources/message#delete-message) in Discord, and leave.

| Works | Answers `denied` |
| --- | --- |
| `join`, `resume`, `revoke`, `auth`, `renew`, `leave` | |
| `channels`, `directory`, `ownership` | every settings, channel, role, permission, invite, webhook, bot, ban and moderation command, also those that only read |
| `history`, `history_page`, `message_page`, `message_window`, `discord_messages`, `search`, `attachment_get` | `post`, `discord_post`, `message_edit`, `attachment_upload`, `voice_admit` |
| `message_delete` for one's own message | `message_delete` for the message of somebody else |
| `channel_read` | `channel_read` with `post`, which asks for the right to post |
| `reactors` and `react` to remove one's own | `react` to add one and `reactions_remove` |
| `pins` | `pin`, also to unpin |
| `emojis`, `emoji_get` | `emoji_add`, `emoji_rename`, `emoji_remove` |
| `stickers`, `sticker_get` | `sticker_add`, `sticker_update`, `sticker_remove` |
| `banner_get` | `banner_set` |
| `events`, `event_members` | `event_create`, `event_update`, `event_interest` |
| `onboarding`, `onboarding_mine` | `onboarding_set`, `onboarding_answer` |
| `forum_list`, `forum_thread`, `forum_thread_page` | `forum_post`, `forum_reply`, `forum_update`, and `forum_list` for the archive |
| | `consent_ownership`, `transfer_ownership` and every command that does not say `DURING_TIMEOUT` |

The commands that work read the roles through `Context::roles`, which leaves only those two permissions, so no other right of a role reaches them. `directory` then has `timedOutUntil` in its head, for that member only. A worker from before this rule signs a timed-out member out instead, which refuses more and never less. Stored timeouts need no upgrade.

`apply_timeout`, `remove_timeout` and `kick` take an optional `reason`, as Discord's audit log does: one line of 1 to 512 characters without control characters, direction marks or line separators, and with at least one visible character. It is stored in the audit receipt, as one more field, and in the entry of the [audit log](#audit-log). It is part of the exact repeat. The answers of these commands do not repeat it. The gateway and the worker check the same rule against [`moderation-reasons.json`](../storage/fixtures/moderation-reasons.json). An older worker cannot read a receipt with a reason and answers `unavailable` to a repeat of that request.

When upgrading from a version without the rank rule, update every worker of a community, because older workers do not check it. Moderators whose permission comes only from `@everyone` can no longer time anyone out, and a moderator can no longer change or end a timeout on someone of equal or higher rank.

The `kick` command removes one active member at the exact generation observed by the caller. The actor must be the current owner at the exact owner generation, or hold `ADMINISTRATOR` or `KICK_MEMBERS` at their exact active generation. The rank rule described for timeouts applies too, without the exemption for administrators. An absent target is denied. An inactive target or another generation conflicts.

A kick shares the departure transaction with `leave`. It strips role assignments, member overwrites and pending ownership consent, advances the generation, retains the canonical Discord binding and records the departure as `kicked`. It also writes one `member_kicked` audit receipt with a request ID scoped by origin and community. While the actor keeps general kick authority, an exact repeat returns the original receipt with `retry: true` and writes nothing, even after the target rejoins. Changed reuse of the request ID conflicts. Matching local grants are retired after the commit, other workers reject stale grants from durable state, and the gateway publishes a catalog invalidation. A kick is not a [ban](#bans), so the member may rejoin when the admission policy allows it. A kick does not touch the timeout row, so a member kicked while timed out can rejoin, but the new session is refused until the timeout expires or a moderator ends it. The desktop client reads the target's generation from the member directory.

### The word index

`message_search` has one row per live message in a text or announcement channel, with the author, the time and the different words of the text. The words are sorted, so the row does not hold the text itself, but whoever can read the database can read them. The transaction that posts, edits or deletes a message also writes, replaces or deletes its row.

- **Words** are runs of letters and digits. Case, accents and the width of letters make no difference, and only the first 40 characters count. Chinese, Japanese, Thai, Lao, Burmese and Khmer are written without spaces, so there each pair of neighbouring characters counts as a word. A single such character is a word only where it stands alone, so **a search for one Chinese or Japanese character finds only messages where it stands alone.** For example, `2026年` does not match `今日は2026年に…` because the query has a lone 年 and the message indexes 年に. Mentions leave no word.
- **A community from before the index works without it.** The worker keeps the rows of everything written from now on. Older messages and the index over the rows come with `--upgrade`. Until then `--check` and `--verify` recommend it and still pass. Only after that does `ping` say `messageSearch`. `Store::search_complete` decides it.
- **An older worker beside a newer one** does not know the rows. What it posts is missing, what it edits keeps the old words, and **what it deletes leaves its words behind until the next `--upgrade`.** So stop it, and then run `--upgrade` again. `--check` does not notice such rows, `--verify` does.

### Searching messages

`search` finds messages by up to ten different words, by author, or by both. All must match. `channel` limits it to one text or announcement channel. The answer has up to 25 messages, newest first, in the form of `message_page` with their channel.

- **Only what the member may read now.** Their readable channels are found in the search's transaction, and only those go into the query. MongoDB then walks one exact range of the index for each channel, so it reads no key of a hidden one. A hidden channel changes no byte of an answer, and asking for one is refused like asking for a channel that does not exist. The next page checks the rights again.
- **The message itself decides.** The index says only where to look. Each message found is read and its words are worked out again, so words that an older worker left of a changed or deleted text match nothing and count nowhere.
- **`total` and `atLeast`.** `total` counts from this page on. One request looks at no more than 2,000 rows of its rarest word and loads at most 400,000 characters of message text, in batches of 100 messages. It stops when the longest possible batch would no longer fit. If there may be more, `atLeast` is `true`, and `total` is only what it saw.
- **`next`** goes into `before` for the next page, until it is `null`. A page can be short or empty and still have a next one. It is only a place in time and gives nobody a right.
- The search asks for its index by name. If the index or the upgrade is missing, it answers `unavailable` and does not read everything.

The review measured these page times on MongoDB 8.0.40 with an optimized
worker before the text budget. Each run had 2,000 messages of 2,000 characters.

| Text and query | Median | Worst |
| --- | ---: | ---: |
| Latin, ten words | 776 ms | 813 ms |
| Chinese, ten words | 2,107 ms | 2,236 ms |
| Chinese, author only | 2,073 ms | 2,351 ms |

### Upgrading an existing community

`intercord-mongo --upgrade` makes the one-time changes that a new version needs in existing rows. Stop the gateway and every worker of the community, also those on other machines, and check that they have ended. Then take a backup, run the command with the worker's configuration, and start the new version:

```sh
intercord-mongo --upgrade && intercord-mongo --check
```

Without a finished step that is required, `--check` and the worker print one line that names this command, and exit with code 3. The gateway logs the line once and tries again every minute. The command itself says what stopped it. It is safe to interrupt and to repeat. Run it once for each community made before this version. `--init` leaves nothing to upgrade.

**If an old worker was still running,** stop it and run `--upgrade` again. It may have stored or posted files that the first run no longer saw. Only their uploaders can read those until then, and `--check` does not notice.

**If the command was killed,** just run it again. MongoDB can keep the changes of the killed run locked for a while, so the new run may print nothing for about 90 seconds before it goes on. Let it finish.

**How long it takes.** It goes through every message and every stored file. In small steps for long messages in Chinese, Japanese or Thai, because each pair of characters is a word there. In a test with 100,000 files in 90,000 messages it took between one and a half and four and a half minutes. It shows no progress meanwhile.

It works through a list of steps in order, and `upgrades` holds one row for each finished step. A step also creates the collections that it introduces. Once it has finished, a missing collection is an error again, because an incomplete restore looks the same. The worker does without a step that is not `required`, and without its collection. There are nine steps now, and a file repair:

- **`attach-files`.** Uploading needs `ATTACH_FILES` (bit 15), which existing roles lack. The step adds it to every role and channel overwrite that grants `SEND_MESSAGES`, so the same people can upload as before. An overwrite that already denies the bit keeps denying it. The change raises the role revision by one, and is recorded in `upgrades` in the same transaction. Later runs do not grant it again, so an owner can take it away for good.
- **State of stored files.** Files in a message become `attached` and all others `pending`. Every run repeats this part for files that lack the right state. **After a rollback, run the command again before you return to this version**, also if it had finished before. Files that an older worker stored or posted meanwhile are otherwise readable only by their uploaders, and `--check` does not notice, because looking for them would read every file's row.
- **`message-search`**, not required. It creates the [word index](#the-word-index) and adds the messages that it lacks. Every run repeats this, corrects rows that do not fit their message and removes those without one. If there is something to correct, the step counts as open until the run has finished, so a run that stops halfway does not look complete. **If only this step is missing, the gateway and the current workers may keep running.** Posts, edits and deletions meanwhile are kept.

- **`text-threads`.** Creates `thread_sources` and the two optional `forum_threads` list indexes. Both have the prefix `(_id.origin, _id.community, channel, archived, pinned DESC)`, then `activityOrder DESC` or `createdOrder DESC`, then `_id.thread DESC`. `--init` creates the same entries. Existing communities can serve threads immediately and read more rows per list until the indexes are installed.
- **`message-mentions`**, not required. It creates `message_mentions` with its index. Mentions work without it, but a large community needs it to count them. Messages from before mention nobody.
- **`thread-members`**, not required. It creates `thread_members` with its index on the thread. Private threads work without it, but showing or changing the members of one then reads the members of all of them.
- **`stored-sign-ins`**, not required. It creates `sign_ins` with its two indexes. Without it a restart of the worker signs everybody out, as in earlier versions. Everyone signs in once more after the gateway's next start, and stays signed in from then on. `--check` recommends the step while it is missing. Older versions leave the collection alone. But as long as it has rows, their `--verify` reports a collection that they do not know, and their `--backup` refuses. After going back, [delete the rows](#sign-everybody-out) or wait 16 minutes before you use these.
- **`thread-auto-archive`**, not required. From then on, new threads in text and announcement channels [close by themselves](#threads-that-close-by-themselves), and it creates the index that finds the open ones among them. Threads from before stay as they are. **Older versions cannot read these new threads.** After going back, such a thread and the list of open threads in its channel are `unavailable`, and `--verify` and `--backup` of the older version report the rows as problems. Everything else works, and nothing is lost when you return to this version. Without the step nothing changes. A community made by `--init` starts with it.
- **`embed-links`**, not required. A card below a message with a link needs `EMBED_LINKS` (bit 14) of its author, which existing roles lack. The step adds it in the same way as `attach-files`: once, wherever `SEND_MESSAGES` is granted, and not where an overwrite denies it. Without the step everything else works, and only the owner and administrators get cards. It grants no thread permissions, because the owner of a community that started with them may have taken them away.
- **`stages`**, not required. From then on, members can create [stage channels](#stage-channels). Raising a hand there needs `REQUEST_TO_SPEAK` (bit 32), which existing roles lack. The step adds it in the same way as `attach-files`: once, wherever `CONNECT` (bit 20) is granted, and not where an overwrite denies it. Without the step everything else works, and there are no stages. **After it, no version from before stages runs in this community any more, also if nobody ever creates a stage.** An older worker calls a community with a stage damaged, so it must not start at all. The only way back is a backup from before the step. A community made by `--init` of this version starts with the step, and no older version can run it either.

Apart from `stages`, an older worker ignores the new permission, the state and the `upgrades` collection, so this upgrade itself does not stand in the way of going back. New threads that close by themselves, replies, edits, deletions and bans [do](#running-the-private-port) once somebody has used them. While it runs, any member who can read the channel can read an unposted file whose ID they know, as before.

**Versions that do not match.** Each row in `upgrades` names the oldest worker that may still run after its step, as `oldestWorker`. A worker checks every row of its community, also of steps that it does not know. If one needs a newer worker, it exits with code 4, says so in one line, and `--upgrade` refuses too. Then run the newer version, or restore a backup from before that upgrade. Versions from before `upgrades` cannot check this.

### Sign everybody out

A restart signs nobody out. To end every sign-in of a community at once, for example if somebody may have stolen some, run this in the MongoDB shell as a user who may write, with the community's own values. The gateway can keep running:

```js
db.sign_ins.deleteMany({ "_id.origin": "https://community.example", "_id.community": "the ID" })
```

Everyone then signs in again, also you. Calls that are running end within a minute.

## Bans

A ban is about the person, not one membership. The `bans` collection holds one row per banned member key, with the Discord ID that their sign-in proved, who banned them, when, and an optional reason. Sign-in and joining read it before the join policy and before any invite, by member key and by Discord ID, inside the admission transaction. A banned person is refused however they come back with the same Discord account, also if their member key changes, and their attempt does not spend an invite. A second Discord account is another person to the host and is not refused. Someone who never signed in with a proof that has a Discord ID is recognised by their member key only.

`ban` needs `BAN_MEMBERS` or `ADMINISTRATOR` and follows the rank rule of `kick`: by rank an administrator can be banned, the owner and oneself never. It takes a member and a request ID, but no generation, so it also works for someone who left. An active member departs in the same transaction, as in a kick. Their sessions end at once and the gateway ends voice seats. `unban` and `bans` need the same permission and no rank. Lifting a ban gives nothing back: the person joins again, without roles, and a timeout that is still running applies. `bans` lists 100 rows at a time by member key; `after` asks for the next page. Each ban and removal leaves one receipt (`member_banned`, `member_unbanned`), and an exact repeat returns it. Banning someone who is banned, or lifting a ban that does not exist, answers `conflict`.

The refusal is `banned`, and only a verified sign-in proof that was not used before gets it. The gateway answers 403 with `{"error":"Forbidden","code":"banned"}`; every other refusal has no `code`. An older gateway answers 503 instead.

`--init` creates the collection and its index. An existing database needs no preparation: without the collection nobody is banned, and the first ban creates it. Until it has the index, each sign-in reads every ban of the database, which only matters with many. A ban does not delete messages.

Update every worker of a community, because older ones do not check bans and let a banned person join again. The others then answer `conflict` to a second ban and `unavailable` to `unban`. Kick the person first. After that the ban holds again and can be lifted.

The worker takes a missing row for no ban, so a restore that loses `bans` would let everyone back in. `--check` compares the collection with the receipts and fails if somebody was banned, was not unbanned since, and has no ban. It also fails on a damaged ban or receipt. Restore `bans` and `audit` from the same backup, then run it again. A running worker does not repeat this comparison.

## Read state

`read_states` has one row per member: the last read message sequence of each channel, at most 200. `read_state` returns it and `mark_read` changes it, both for the signed-in member only. [The read state document](../../docs/read-state.md) has the rules. The worker runs without this collection, which means that nobody has read anything, and MongoDB creates it with the first mark or departure. Operators have nothing to do. A worker from before this version ignores the collection, so old and new workers can run together.

A mark writes only this row and never `chat_counters`, so it cannot conflict with a post. Leaving, kicks and bans replace the row with an empty one for the next generation. A mark that races them conflicts with that write and then finds an ended membership. An older worker does not empty the row when a member leaves, but its generation keeps a later membership from seeing it. Positions of a deleted channel are dropped with the member's next changing mark, and are never returned before that.

## Names and pictures

`member_profiles` holds the user name, display name and picture ID that a member's own sign-in told the community. `resume` and `join` take them as `profile`, in the same transaction as the membership check, and `directory` returns them when the gateway asks with `profiles`. The gateway sends either field only if ping reports `profiles: 1`. An author in `discord_messages` has them too: without a stored user name `username` is the member key, and without the others `global_name` and `avatar` are null. Whoever has left shows none of them. All three fields are optional text from outside. The Discord ID stays the only identity. No gateway sends a profile yet.

Without `profile` the row stays as it was, and an empty one removes it. Leaving, kicks and bans delete it. A changed row also writes the `departures` fence, so that a departure cannot miss it. The worker runs without this collection, and MongoDB creates it with the first row. Operators have nothing to do. An older worker ignores the collection and does not delete a row when a member leaves. Its generation keeps a later membership from showing it, and the next start of this worker deletes it, without holding up the start. Backups hold the rows as they were when they were made.

## Public and private forum projection

The forum slice projects configured forum channels, public and private threads, starter posts, replies, pagination and moderator lifecycle controls; it does not implement direct messages, message editing, deletion or automatic pruning. A forum channel must have validated guidelines and one to twenty uniquely named tags; pinned, locked and archived are moderator-controlled booleans. The directory reports `canPost` and `canModerate` explicitly, with moderation matching owner, `ADMINISTRATOR` and `MODERATE_MEMBERS` authority.

Threads carry a required `visibility` of `public` or `private`, and posting or listing without one defaults to public. Public lists exclude private threads. Private lists return only the caller's own private threads to non-moderators and every private thread to moderators; for a private thread, detail, reply and update routes allow only its author or a moderator, subject to the existing channel checks. Missing threads and inaccessible private threads return `not_found` without revealing whether the thread exists. Lists exclude archived threads by default. An explicit `archived=true` list filter is moderator-only, and pagination cursors bind the channel, tag, sort, archived and visibility filters so a cursor cannot cross into another view. Posting, replying and updates validate nonce, title, tags, content, thread state and moderator authority. Each mutation writes its forum row, nonce receipt, audit event and outbox event in one transaction; exact retries return the original receipt without advancing the scope counter, while changed reuse of a nonce conflicts. Stored threads, messages and receipts are parsed strictly, including starter linkage, message ordering and millisecond timestamps, and malformed state fails closed. Legacy `forum_threads` rows without `visibility` remain readable as public, receipts written before visibility replay exact public retries with `visibility: public`, and `vfc1` cursors issued before the flags byte remain accepted for open public lists.

`forum_thread_page` returns the starter and up to 50 replies strictly older than the optional positive `before`, or the newest ones without it, in ascending order. `nextBefore` is the first of them if older replies exist, otherwise null. It checks the thread, its visibility and the channel for every page, so a position alone gives no access. The gateway signs it into a cursor for one member and thread. Ping reports `forumPagination: 1`. `forum_thread` still returns the first 200 messages for older clients. Both read a range of whole `_id` values in `forum_messages`, which the automatic `_id` index serves, so neither needs another index. Filters on `_id.thread` or `_id.seq` would scan the collection.

The numbers in `thread-` and `fmsg-` IDs have the layout of Discord's IDs: the milliseconds since 2015, shifted left by 22 bits, and random low bits. The first message of a thread has the number after its thread. The worker reads and moves `chat_counters.next` in the same transaction, so each number is higher than every earlier one in the community, also with several workers. If the clock is behind the last number, the next one takes the millisecond after it until the clock has caught up. Threads and replies from before keep their small numbers and sort before all new ones, and an older worker beside a new one continues from the last number. New numbers do not fit exactly in a JavaScript number, so clients get them only as text or inside a cursor.

New posts and replies are limited per member and forum channel, with one shared allowance for both: ten writes in ten seconds, then the channel's slowmode since that member's last post or reply. The owner, administrators and members with `BYPASS_SLOWMODE` (bit 52) in that channel skip slowmode, as in text channels, but not the burst limit. As in Discord since 23 February 2026, `MANAGE_MESSAGES`, `MANAGE_CHANNELS` and `MANAGE_THREADS` do not skip it. The worker answers `rate_limited` and stores nothing. The reply also has `retryAfterMs`, the wait until the same write would pass, and `slowmode`, true if slowmode ends last. Text channels answer the same way. A row stamped ahead of the clock never makes the wait longer than its limit, so the wait can then be too short, and the next refusal names the rest. Exact retries return their receipt first, so they are never limited or counted, and pin, lock and archive updates do not count either. The check reads the member's `forum_post_created` and `forum_reply_created` audit rows inside the write transaction, so a restart, a new session or a rejoin does not reset it, and concurrent writes conflict on the scope counter and check again. Audit rows hold the real time of the write. A message, its thread and its outbox event may be stamped later, because they never go before the thread's last activity. Keep forum audit rows for at least the longest slowmode (six hours).

Worker ping advertises `textThreads: { version: 1, private: 1, rights: 1, messages: 1 }`. `messages` means that `message_page` and `message_window` take `threads` in `with` and then show the `thread` of each message that started one, as it is at that moment. Starting one adds an update of the message to `message_changes`. `rights` means that `directory` takes `threadRights: true` and then says [what the member may do with threads](../../docs/member-directory.md) in each text and announcement channel. The forum commands also serve public threads under text and announcement channels, and [private ones](#private-threads-in-text-channels) under text channels. A `forum_post` can name a live local message as `source: "msg-7"`. Announcement threads require it. Answers include `thread.sourceId` only for a sourced thread. Each thread has its own starter, and the source may later be deleted. Starting takes `CREATE_PUBLIC_THREADS` and `SEND_MESSAGES_IN_THREADS`, replying takes `SEND_MESSAGES_IN_THREADS`, and both require parent history access. New communities grant bits 35 and 38 to `@everyone`. For an existing community, grant those bits in the role or in the parent channel overwrite, using the existing role or overwrite commands. `--upgrade` leaves existing grants as they are. The author or a member with `MANAGE_THREADS` can archive. An author without `MANAGE_THREADS` shares the parent channel’s ten-changes-in-ten-seconds allowance with message edits and deletions. This includes updates that leave the state as it was. Changing a lock or editing a locked thread takes `MANAGE_THREADS`. An accepted reply to an unlocked archived thread reopens it. Each parent allows up to 1,000 open public threads.

### Threads that close by themselves

As in Discord, a thread in a text or announcement channel closes after some time without activity: 60, 1,440, 4,320 or 10,080 minutes. `forum_post` takes them as `auto_archive`, one day without it, and `forum_update` changes them, for the author and `MANAGE_THREADS`. Every answer about such a thread has `thread.autoArchive`. Activity is a new thread, a reply, opening a closed thread and another duration. Reading, a lock, a repeated request and one that changes nothing are none. Forums have their own rules, and there this does not exist.

Nothing is written when a thread closes. Its row keeps the time at which it closes, `archivesAt`, and lists, answers and limits compare that with the worker's clock. So `archived: false` in the row means that nobody has closed it, and a closed thread shows `archived: true` in every answer, needs a free place to open again, and stays closed when somebody locks it or changes its duration. The answer to a repeated request is the first one, also if the thread has closed since. A client that keeps a list open asks for it again. The audit log only names what people did.

This begins with the upgrade step [`thread-auto-archive`](#upgrading-an-existing-community), and `ping` then has `textThreads.autoArchive: 1`. Before it, new threads have no duration and a request with one is `invalid`. Threads from before the step stay open until somebody closes them or gives them a duration. A backup holds the times as they are, so after a late restore more threads are closed. `--verify` compares duration and time with the last message or update.

Text threads use a `forum_threads.source` field containing a positive message sequence or BSON null for an independent thread. `thread_sources` has the same scoped `_id` as the source message and a `thread` ID. This permanent link is included in backup and restore, and `--verify` checks both ends against the thread and the live message or its tombstone. An earlier worker returns `unavailable` when directly asked for a text thread or when a channel changed into a forum and its list includes text-thread rows. Use the new binary for backup and verification after writing text threads.

### Private threads in text channels

`forum_post` with `visibility: "private"` in a text channel starts one. It takes `CREATE_PRIVATE_THREADS` (bit 36) and `SEND_MESSAGES_IN_THREADS`, and has no `source`. `--init` grants bit 36 to `@everyone`, as Discord does; `--upgrade` leaves existing grants as they are. Only its members and whoever has `MANAGE_THREADS` see it. Everybody else gets `not_found`, exactly as for a thread that does not exist, and so does a member who cannot read the parent channel at that moment. `forum_list` with `visibility: "private"` holds every thread that the member is in, in pages, or all of the channel with `MANAGE_THREADS`.

| Command | Who may | Answer |
| --- | --- | --- |
| `thread_member` with `thread`, `member`, `generation`, `request_id` and `present: true` | Members with `SEND_MESSAGES_IN_THREADS` while the thread is `invitable`, otherwise its author; always `MANAGE_THREADS` | `changed`. `not_found` if the person is no member or cannot read the channel, `conflict` if they left the community and came back since that `generation`, `too_many` beyond 100 members |
| the same with `present: false` | The author and `MANAGE_THREADS`; everybody for themselves | `changed` |
| `thread_leave` with `thread` and `request_id` | Everybody in it, also timed out or in a locked thread | `changed` |
| `thread_members` with `thread` | Whoever sees the thread | `members`, each with `id` and `addedAt`, in the order in which they came, `canAdd` and `canRemove` |

A `request_id` names one request of the community's members, as for other changes: the same request again gets the first answer and changes nothing, and any other use of the ID is a `conflict`. After leaving, a repeated request is `not_found`, because the thread no longer exists for that member. `generation` is required. Members who are no moderators do not see it in the directory, so a gateway asks `directory` with `generations: true` and never passes the number on. Ours gives it to clients sealed.

`forum_post` takes `invitable` (true by default) and `forum_update` changes it, which needs `MANAGE_THREADS`. Every answer about such a thread has `thread.invitable`. In a locked thread only `MANAGE_THREADS` changes the members. Without that right, such requests share the allowance of ten message edits in ten seconds. As in Discord, a mention in a private thread invites: members, and with `MENTION_EVERYONE` the members of a role if all of them fit. It adds nobody whom the writer could not add by hand, and `@everyone` adds nobody.

A row of `thread_members` counts only for the membership of the community that it names. So leaving, a kick and a ban end all of them at once, and whoever comes back is in no thread, also not in those that they started. The rows of a departed member are removed in parts afterwards: once a minute the worker looks whether somebody has left, and it finishes what an earlier round, another worker or an older version has left. Until then `--verify` has a note about them, and backups hold them. Each time somebody comes in, is removed or leaves, an `audit` row in the same transaction says who did it, to whom, when and how. `--verify` replays those rows and names every member who is missing or should not be there. A restore refuses a backup with such a problem.

What somebody with `MANAGE_THREADS` does in a private thread that they did not start is in the audit log: closing, locking, `invitable`, and adding or removing members, also themselves or with a mention. These entries have the action 111, the thread as `target`, and the change `member` with `new` for somebody who came in and `old` for somebody who went. Only those who see the thread at that moment get them, from `VIEW_AUDIT_LOG` as for all others. The query leaves them out for everybody else before it counts a page, so neither a short page nor `next` tells that there are any. They are stored in `private_audit_log`, which has the form of `audit_log`, because an older worker shows every entry of that one. Every entry of either collection also removes up to 20 expired ones from both. Once the channel is deleted, its threads are gone for everybody, and so are these entries, also for the owner; the deletion of the channel stays in the log, with who did it.

Each author can have 100 open private threads in a channel while they are in them. They do not count towards the 1,000 public ones, because that would tell others about them. An older worker still counts them there, and it answers `unavailable` for a private thread and never shows it.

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
- **Leaving, kicks and bans** end the invites that the member made, so nobody lets themselves back in. Any other valid invite still lets them join again, as in Discord, except while they are banned. A timeout keeps applying.
- **Roles.** An invite keeps working when its creator loses the permission. Revoke it if it should not.
- **By hand.** Invites that an operator added to the collection appear in the list without a creator and can be revoked. `remaining` must be an `Int32` and `expires` a `Long`. `mongosh` writes other numbers by default, and such a row admits nobody and is not listed. The same goes for an invite that a member made, if someone raises its `remaining` above `maxUses`: the list and a join accept the same rows.
- **Rollback.** An older worker does not end a member's invites when it kicks them, and cannot read the invites that members made.
- **Backups.** A restored backup brings back invites that were revoked or used up since. Revoke all of them after a restore.

Creating and revoking each write one `audit` row, `invite_created` and `invite_revoked`.

## Incoming webhooks

A webhook lets a program that is no member post in one text or announcement channel. The worker makes, lists, changes and deletes webhooks. **Nothing posts with them yet,** and the gateway has no route for them. The rules are those of [Discord's webhooks](https://docs.discord.com/developers/resources/webhook).

| Command | Fields besides `session` | Answer |
| --- | --- | --- |
| `webhooks` | `channel` | `webhooks`, oldest first, each with `id`, `channel`, `name`, `creator` and `createdAt` |
| `webhook_create` | `channel`, `name`, `request_id` | `webhook` (the ID) and `token` |
| `webhook_update` | `webhook`, `changes`, `request_id` | `webhook` |
| `webhook_renew` | `webhook`, `request_id` | `webhook` and a new `token`. The old one ends at once |
| `webhook_delete` | `webhook`, `request_id` | `webhook` |

`changes` has `name`, `channel` or both, each with the value that the member saw in `from` and the wanted one in `to`. If the webhook has another value by now, the answer is `conflict`. Each answer to a change also says `changed` and `retry`.

- **Rights.** Every command needs `MANAGE_WEBHOOKS` (bit 29) and `VIEW_CHANNEL` in the channel, and a move needs both in both channels. The owner and administrators have them. Who manages no channel's webhooks gets `denied`. Everyone else gets `denied` for a channel where they may not, whether it is hidden or gone, and `not_found` for a webhook in it. A timed-out member gets `denied`.
- **Upgrades.** An upgrade changes no role, but a stored role or a rule of a channel or category may already hold bit 29, because the worker has always accepted any number. Check both before the upgrade.
- **The token** is 256 bits from the system's random source, as 43 characters. The worker shows it once and stores only its SHA-256 digest, so neither the list nor a copy of the database can show it.
- **Repeats.** An exact repeat with the same `request_id` changes nothing and has `"token": null`. If the first answer was lost, renew the token with a new `request_id`.
- **Limits.** A name has 1 to 80 characters and, as in Discord, contains neither `discord` nor `clyde`. A channel has at most 15 webhooks, and the next one gets `too_many`. A member can make ten changes to webhooks in ten seconds.
- **Leaving, kicks and bans** do not end the webhooks that the member made. As in Discord, a webhook belongs to its channel, and what depends on it should not stop when somebody leaves. But its maker may still know the token. The list names them, so renew the tokens of their webhooks if they should not post any more.
- **Channels.** The deletion of a channel deletes its webhooks in the same transaction, also through `replace_channels`. A channel that becomes another kind keeps its webhooks and their tokens. They can still be listed, renamed, renewed, deleted and moved away with the same rights, but no other webhook gets in.
- **Storage.** `webhooks` has one row for each. MongoDB creates it with the first webhook, so an upgrade needs no preparation. Making, changing, renewing and deleting each write one `audit` row, `webhook_changed`, and one entry in the [audit log](#audit-log).
- **Rollback.** A worker from before webhooks can run beside this one. It leaves the rows when it deletes a channel. That channel's ID is never used again, so nobody can manage or use them. Its `--verify` calls the collection, the `audit` rows and the new log entries damage, and its `--backup` refuses, so use this version for both.
- **Backups.** A restored backup brings back webhooks that were deleted since, and earlier tokens. Renew or delete them after a restore.

## Bots

A bot is a member that is a program. It has a name, can have roles, and can be kicked, banned and timed out like a person. Only the owner makes, lists and removes bots. Discord allows that to everyone with `MANAGE_GUILD`, but here nobody else should create a way in yet. The gateway lets a bot sign in, but has no route for these commands yet.

| Command | Fields besides `session` | Answer |
| --- | --- | --- |
| `bots` | None | `bots`, oldest first, each with `bot` (the member ID), `id` (the one on Discord's routes), `name`, `permissions`, `channels`, `creator` and `createdAt` |
| `bot_create` | `name`, `permissions`, `channels`, `request_id` | `bot`, `id` and `token` |
| `bot_renew` | `bot`, `request_id` | `bot`, `id` and a new `token`. The old one ends at once |
| `bot_delete` | `bot`, `request_id` | `bot` and `id` |

Each answer to a change also says `changed` and `retry`.

- **What it may do at most** is fixed when it is made. `permissions` is a decimal number with `VIEW_CHANNEL`, and nothing beyond that, `READ_MESSAGE_HISTORY` and `SEND_MESSAGES`. `channels` has 1 to 10 text channels. A channel that is missing or of another kind gets `not_found`.
- **The token** is `icb1.`, the bot's ID, a full stop and 256 bits from the system's random source as 43 characters. The worker shows it once and stores only its SHA-256 digest. An exact repeat with the same `request_id` changes nothing and has `"token": null`. If the first answer was lost, renew the token with a new `request_id`.
- **What the token opens** is in [the contract for bots](../../docs/bots.md): four commands, and for each of them the worker looks at the token and at the limits of the bot in the transaction of the command.
- **Limits.** A name has 1 to 32 characters and contains neither `discord` nor `clyde`. A community has at most 5 bots at once, and they count as members. Like a person who left, a removed bot keeps its place among the 256. Past either limit the answer is `too_many`. The owner can make ten changes to bots in ten seconds.
- **The end.** A removal, a kick and a ban each end the membership and the token in one transaction. A removed bot never comes back: a new one is another member with another ID.
- **Storage.** `bots` has one row for each bot that there ever was, and `bot_tokens` one for each token that works. MongoDB creates both with the first bot, so an upgrade needs no preparation. Making one, renewing its token and removing it each write one `audit` row, `bot_changed`, and one entry in the [audit log](#audit-log).
- **Backups hold no token.** After `--restore` no bot can sign in, whatever its token was: the restored community could otherwise accept a token that was replaced since, or that of a bot that was removed since. `--verify` says how many have none. Renew the tokens of the bots that you want to keep and remove the others. Copies that MongoDB's own tools make do hold the digests. Delete the rows of `bot_tokens` after you restore one.
- **Rollback.** A worker from before bots can run beside this one. It knows no token, so no bot gets in through it, and it shows a bot like any other member. If it kicks or bans a bot, the token's row stays and lets nobody in. Its `--verify` calls the collections, the `audit` rows and the new log entries damage, and its `--backup` refuses, so use this version for both.

## What a removed member learns

A command from a sign-in whose membership a moderator ended answers `unauthorized` with `because`: `banned` while a ban holds, otherwise `kicked`. It is read in the command's transaction, from the ban and from the `audit` row of that departure, so every worker knows it. The answer never has the moderator or their reason. Discord keeps the reason [in the audit log](https://docs.discord.com/developers/resources/guild#remove-guild-member) too. An unknown bearer, a member who left and a sign-in of another Discord account get plain `unauthorized`. Kicks and bans leave the ended sign-ins in memory until they expire, at most 15 minutes, only to say this: every command still asks the database.

## Deadlines and lost answers

`--init` gives `CONNECT`, `SPEAK` and `STREAM` to `@everyone`, as Discord does. `STREAM` is for camera and screen. **In a community from before that, only the owner and administrators can join voice channels** until a role has them. No upgrade changes it. A community without voice channels, or on a host without voice, notices nothing.

`voice_admit` and `voice_review` know four kinds of `seat`: `listen` and `publish` for voice, and `send` and `watch` for a camera or screen. The rights are the same for both pictures, so the worker does not learn which one it is. Worker ping says `voicePictures: 1` for this, and that `directory` takes `streamRights: true`. Each voice channel then has `canStream`: whether `send` would be admitted there.

### Stage channels

A channel of the type `stage` exists only after the [upgrade step](#upgrading-an-existing-community) `stages`, and `ping` then has `stageChannels: 1`. Its type never changes, in either direction. `channels` leaves stages out, because clients of that list refuse a type that they do not know, and `replace_channels` refuses a list that adds, removes or retypes one. `directory` lists them with `canConnect`, `canRequestToSpeak` and `canModerateStage`.

It has four seats of its own, and `publish`, `send` and `watch` are refused there, also for the owner. Each needs `VIEW_CHANNEL` and `CONNECT`:

| `seat` | Also needs | Meaning |
| --- | --- | --- |
| `listen` | nothing | Be in the audience |
| `ask` | `REQUEST_TO_SPEAK` | Raise a hand |
| `speak` | nothing here | Speak after an accepted invitation. **The worker does not know of invitations.** The gateway must |
| `moderate` | `MUTE_MEMBERS` in this channel | Speak by right, and invite, dismiss and move others |

An admission in a stage has `"stage": true` beside the usual fields. `voice_review` takes the same names, so a seat that speaks by `moderate` ends when that right is gone. `stage_state` checks one of these rights for a request with Discord's numbers of the guild, the channel and, if it is about somebody else, the user. It answers with the host's own IDs and both membership generations. Nothing about a stage is stored except the channel: no hand, no invitation and no speaker.

The private `voice_review` command accepts up to 64 live seats from one community and returns one Boolean per seat in request order. Each batch checks current membership generations, timeouts and permissions in a snapshot. Like `voice_admit`, it is refused while this worker has an unresolved authority commit.

The private `channel_readers` command takes a channel and up to 256 `sessions`, as bearer digests or sign-in IDs, and returns one Boolean per session in request order: whether `channel_read` would accept it. An unknown or ended session, a departed member and a removed channel are `false`. All of them are decided in one snapshot with the same few reads, whatever their number. No route passes its answer to a member. With `messages: {"from": "msg-5", "to": "msg-9"}` it adds `mentions`, one number per session: how many of these messages mention that member, 0 to 100, and 0 where `allowed` is `false`. It does not look at what the member has read. Of more than 1,000 messages with a mention only the newest 1,000 count.

The gateway gives a command five seconds, including its time in the queue. It allows two more for the worker's answer before it gives up the worker, which starts again. Members stay signed in, and calls end. One command is with the worker at a time and at most 32 wait; more are refused at once. A worker that reports `deadlines: 1` in its ping receives the time that is left, as `{"within_ms":4200,"command":{...}}`.

The worker answers by that deadline, even if MongoDB does not. It keeps running, so nobody is signed out. Retries of a transaction stop at the same deadline. There are three outcomes without a result, which clients all see as 503:

| Outcome | Meaning |
| --- | --- |
| not sent | The worker never received the command. |
| `unavailable` | The worker gave up before the commit. Nothing was changed, and nothing will be. The one exception is a sign-in: its proof is spent, so it needs a new one. |
| `unknown` | The commit was under way, or its answer was lost. Repeat the exact request to learn the result. |

If the answer to a commit is lost, the transaction may run again and meet its own change. The worker then never answers with a refusal such as `conflict` or `denied`, only with success or `unknown`.

A command past its deadline may still wait for the server, but it can no longer commit. While four such commands wait, new ones answer `unavailable`. Signing out still works then.

After an `unknown` answer, that commit may stay open for a while. If it belongs to a kick, a timeout, a departure, an ownership transfer or a change of roles or channels, it may take a right away. The gateway then ends every running call and tells the live connections to check their rights again. The worker gives and renews no seat until that commit has ended, or for 60 seconds if it never learns the result. After that time MongoDB gives up a transaction by default (`transactionLifetimeLimitSeconds`). Any other command, such as a post, blocks no seat, and running calls go on.

### Audit log

The gateway's route and the meaning of each field are in [the audit log document](../../docs/audit-log.md).

`audit_log` holds what moderators did, for people to read. Each of these writes one entry in its own transaction: kicks, bans, lifted bans, timeouts that are set, changed or removed, channels and their order and permissions, roles and their order, roles of members, settings, the community's picture and banner, role icons, custom emoji, stickers, invites that are made or revoked, webhooks that are made, changed, renewed or deleted, bots that are made, renewed or removed, a deletion of someone else's message, messages that are pinned or unpinned, a thread that is pinned, locked or archived, rules of automatic moderation, scheduled events, the questions for new members, and a new owner. Refused, repeated and unchanged requests write none. What members do for themselves is not logged, and neither is taking away someone's reactions, because Discord's log has no entry for it. A test runs every command and fails for one that writes and is neither logged nor named there. The receipts in `audit` are separate and stay as they are. The log starts with this version: older actions, and those of an older worker beside a new one, have no entry. After a rollback, a worker from before [#430](https://github.com/ebaaay/intercord/pull/430) answers `unavailable` for the log while entries with the newer kinds of changes, such as those about channels or roles, are on the page.

The `audit_log` command needs `VIEW_AUDIT_LOG` or `ADMINISTRATOR`, or the owner. As in Discord, whoever has it sees every entry, also about private channels. Only entries about [private threads](#private-threads-in-text-channels) are for those who see the thread. It takes a `limit` of 1 to 50 and optionally `actor`, `action` (Discord's number) and `before`, and answers `entries`, newest first, and `next`. An entry has `id`, `action`, `actor` (null if the host acted by itself) and, where they apply, `target`, `channel`, `reason`, `count`, `changes` and `cut`, which says that some changes did not fit. A change has a `key`, named as in Discord where Discord has one, and `old`, `new` or both, each a text, a whole number or a boolean. `about` names the role or member that a channel's rule is for, or the role that a member got (`$add`) or lost (`$remove`). `replace_roles` and `replace_channels` write one entry without a target, of the action 31 or 11, and each of its changes has the `id` of the role, channel or member it belongs to. An ID holds the time in the layout of Discord's IDs and random bits, so it does not tell how many entries there are. Send `next` as `before` for the next page; null means the end. With a filter, one answer looks at 500 entries at most and can be empty although `next` is set. An answer stays below 512 KiB. A damaged entry answers `unavailable`.

Entries are kept for 45 days, as in Discord. Reading leaves older ones out, and each new entry removes up to 20 of them. In a community where nothing more is logged they stay in the database, unseen. The worker runs without this collection, and MongoDB creates it with the first entry.

## Automatic moderation

A community can have up to six rules about words (`trigger_type` 1) and one about mentions (5), with [Discord's names and numbers](https://docs.discord.com/developers/resources/auto-moderation). The worker checks them in the transaction that stores a text: `post`, `message_edit`, `forum_post` (title and text) and `forum_reply`. The names of files are not checked, because Discord's rules speak of the content of messages.

A refused text is stored nowhere. The answer is `blocked`, with the rule's own text as `message` if it has one, and never says which word it was. The audit log gets one entry (143) with the author as `target`, the channel and the rule's name as `reason`. Refused texts share the author's limit of ten edits and deletions in ten seconds per channel, and more answer `rate_limited`. A repeat of a refused request is a new attempt. A repeat of an accepted one answers as before, whatever the rules say now.

The owner and members with `ADMINISTRATOR` or `MANAGE_GUILD` are exempt from every rule, as in Discord. A forum's threads count as the forum. If the stored rules cannot be read, the worker stores no text from anybody, the owner included, and answers `unavailable`. No command can repair that: `--verify` names the collection, and the operator restores the row from a backup.

`automod_rules` answers `revision` and `rules`, and 0 and `[]` before the first save. `automod_save` takes the whole new list, the `revision` that was read and a `request_id`. Both need `MANAGE_GUILD` or `ADMINISTRATOR`, or the owner. A save from an older revision answers `conflict`. An exact repeat answers `retry: true` with the revision that it made, and the same ID for anything else is a `conflict`. A member can save ten times in ten seconds.

| Field of a rule | Value |
| --- | --- |
| `id` | Chosen by the client, 1 to 128 letters, digits, `_` and `-`, different for each rule |
| `name` | One line of up to 100 characters. The audit log shows it |
| `enabled` | Boolean |
| `keyword_filter`, `allow_list` | Up to 100 words or phrases each, of up to 60 characters. A rule about words has at least one in `keyword_filter`. For mentions both are empty |
| `mention_total_limit` | 1 to 50, only for mentions |
| `exempt_roles`, `exempt_channels` | Up to 20 and 50 IDs. An unknown one exempts nobody, and `everyone` is refused |
| `custom_message` | Optional line of up to 150 characters for the author of a refused text |

`*` at the start or end of a word opens that side. A word needs a letter or a sign besides it. Without `*` it must stand alone, with spaces or signs around it, or anything in scripts without spaces. Case, accents, the width of letters, invisible characters and longer spaces do not matter, but `ñ` is not `n`. Thai tone marks, the Hindi virama and the marks of Russian `й` and `ё` count as accents, so a rule can also match another word there, which `allow_list` can let through. Not found are look-alike letters of other alphabets, letters in black squares or circles, small capitals, `đ` for `d`, `ß` for `ss`, `ñ` for `n`, and letters with something between them. An allowed word covers a blocked one inside it and must have the accents of the text. A mention rule refuses a text with more different members and roles than its limit. **Mentions in `code` or a block of it do not count,** because they mention nobody. The same mentions outside of code do, also with an ID that nobody has. Regular expressions and Discord's other triggers and actions are not supported.

Each rule that is made, changed or deleted has an entry in the [audit log](#audit-log) (140, 141, 142). Another order of rules or words is no change and is not saved. MongoDB creates the collection with the first save, so neither `--init` nor `--upgrade` is needed. `--verify` finds rules that are lost or older than the last save. An older worker runs beside this one and ignores the rules, so it still accepts every text. Its `--verify` calls the new rows unknown. An older gateway answers 503 for `blocked`.

## Scheduled events

The worker keeps scheduled events, with [Discord's rules](https://docs.discord.com/developers/resources/guild-scheduled-event). The gateway does not offer them yet. An event is in a voice channel or at another place, which is a line of text. It starts, ends and is cancelled only when an organizer says so, and nobody is reminded yet.

| Command | Answer |
| --- | --- |
| `event_create` with `details` and `request_id` | `event`, the new ID, `revision` 1 and `retry` |
| `event_update` with `event`, the `revision` that was read, the whole new `status` and `details`, and `request_id` | `event`, the new `revision` and `retry` |
| `events` | `events`, the next one first. Each has the fields of `details`, `id`, `revision`, `status`, `creator`, `interested` (how many members) and `me` (whether the reader is one) |
| `event_interest` with `event` and `interested` | `changed` |
| `event_members` with `event` and optionally `after`, the last member of the page before | Up to 100 `members` in the order of their IDs, and `more` |

| Field of `details` | Value |
| --- | --- |
| `name` | One line of up to 100 characters |
| `description` | Up to 1,000 characters, which can have several lines, or null |
| `start` | Unix milliseconds. When it is set or moved, it must be in the future and at most 1,826 days away |
| `end` | Later than `start`, or null. A new end must be in the future |
| `channel` | A voice channel, or null |
| `location` | One line of up to 100 characters, or null. An event has either this or `channel`, and with this it needs an `end` |

- **Status.** A new event is `scheduled`. It becomes `active` or `cancelled`, and an active one becomes `completed`. Any other step is `invalid`, and so is another start for an active event.
- **Rights.** [`CREATE_EVENTS`](https://docs.discord.com/developers/topics/permissions) (bit 44) makes events and changes one's own. `MANAGE_EVENTS` (bit 33) changes everybody's and makes none. The owner and administrators can do both. For an event in a voice channel the right counts in that channel, together with `VIEW_CHANNEL` and `CONNECT`. Moving an event needs the right at both places. **Only the owner and administrators can make events until the owner gives the right to a role.**
- **Who sees it.** Everybody sees an event at another place. An event in a channel is there only for members who see the channel. For others, every command answers `not_found`, as for an event or a channel that does not exist.
- **Limits.** A community has at most 100 events that are scheduled or active, and the next one is refused with `too_many`. A member can make ten changes in ten seconds. Interest shares the allowance of reactions.
- **Repeats.** An exact repeat of `event_create` or `event_update` answers `retry: true` with the revision that it made, also after the event has ended. The same `request_id` for anything else is a `conflict`, and so is an older `revision`. `event_interest` needs no such ID, because repeating it changes nothing.
- **Reminders.** Each change by an organizer raises `revision` by one. Interest does not. A reminder must keep the event's ID, `revision` and `start`. Before it is shown, compare it with the event of now. The same revision means that nothing changed. With another revision, the reminder is outdated if `start` differs, and otherwise it goes on with the new revision. If the event is gone, it was cancelled or completed, or its channel was deleted, and the reminder is outdated too.
- **The end.** A cancelled or completed event loses its row, with the interest in it, and nobody can change it any more. Its receipts in `audit` stay.
- **A deleted channel** takes its events along in the same transaction, without an entry of their own in the audit log. Discord does not document what it does here.
- **Another type.** `replace_channels` answers `invalid` if it takes the type `voice` from a channel with an event in it. Move, end or cancel the event first.
- **A member who goes**, by choice, kick or ban, is no longer interested in anything. Their events stay. If they come back, those are theirs again, as far as they have the right.
- **Audit log.** Each new event has an entry of the kind 100 and each change one of the kind 101, also a start, an end and a cancellation.
- **Other versions.** MongoDB creates the collection with the first event, so neither `--init` nor `--upgrade` is needed. A worker from before events can run beside this one. It leaves the events of a channel that it deletes and the interest of a member who goes. This one shows neither, and it removes the interest when the member joins again. If the member joins again through the older one, the interest is back. The older one can also change the type of a voice channel with events. Nobody sees them then, but they count towards the 100, until the channel is a voice channel again or is deleted. `--verify` notes all three. The `--verify` of the older one calls the new rows damage, and its `--backup` refuses, so use this version for both.

## Onboarding

The worker keeps the questions for new members and what each of them answered. [The format of the gateway](../../docs/onboarding.md) says what the fields mean. An answer decides only what the member's channel list shows, and no command here gives a right.

| Command | Answer |
| --- | --- |
| `onboarding` with `guild`, the community's ID in Discord's form | `onboarding`, as far as the reader may see it |
| `onboarding_set` with `guild`, `request_id` and any of Discord's fields and `revision` | `onboarding`, `changed` and `retry` |
| `onboarding_mine` with `guild` | `responses`, the member's own answers and the channels to show |
| `onboarding_answer` with `guild`, both revisions that were read and everything as it should be | `responses` |

- **Rights.** `onboarding_set` needs `MANAGE_GUILD` and `MANAGE_ROLES` together. The other three are for every member, about themselves or without what they do not see, and they also work during a timeout.
- **Too few channels** to be switched on is `below_requirements`. It is counted among the channels that the editor sees, so the refusal does not tell of others.
- **Repeats.** An exact repeat of `onboarding_set` answers `retry: true` with what is stored now. The same `request_id` for anything else is a `conflict`, and so is an older `revision`. An `onboarding_answer` with what is already stored changes nothing. One with an older revision is a `conflict`, and so is every one while the questions are not in use.
- **Limits.** A member can change the questions ten times in ten seconds. Answers share the allowance of reactions.
- **Joining** while the questions are switched on makes a row that waits for answers, in the transaction of the admission. If the questions cannot be read, people can still join.
- **The end.** Leaving, a kick and a ban delete the answers in the same transaction. Answers are not in the audit log and have no receipts.
- **Other versions.** MongoDB creates both collections with their first row, so neither `--init` nor `--upgrade` is needed. A worker from before can run beside this one. People who join through it are not asked and see every channel. It leaves the answers of a member who goes. They count for nothing, `--verify` notes them, and they go when the member joins again through this one. The `--verify` of the older one calls the new rows damage, and its `--backup` refuses, so use this version for both.

## Changing the worker

Each feature has its own file in [`src/worker`](src/worker). The commands of the larger features are in a `*_commands.rs` file next to the rules and queries. A feature describes itself in one `FEATURE` constant, which lists its commands and collections. A new feature file needs its `mod` line and its entry in `FEATURES`, both in [`mod.rs`](src/worker/mod.rs).

- **Command.** Add a struct with `#[serde(deny_unknown_fields)]`, name it with `request!` together with an example, implement `MemberCommand` and list it in the feature's `commands`. Set `NEEDS_SETTLED` to `true` only if the answer stays valid after the check, as a voice seat does. A timed-out member may use the command only if `DURING_TIMEOUT` is `true`, and then it must read the roles through `Context::roles`. Set `MAY_TAKE_RIGHTS` to `false` if the command cannot take a right away from anybody. Tests take every command from that list and check that it refuses unknown, repeated and missing fields and callers without access.
- **Access.** `MemberCommand` does not compile without a policy. [Dispatch](src/worker/dispatch.rs) checks the session and then the policy inside the command's transaction, and only then calls the handler. The handler reaches the database through the context that it receives and gets what the policy read as its last argument. Use a policy from [`access.rs`](src/worker/access.rs) or write one next to the feature. `AnyMember` checks no permission, so a test names the commands that use it.
- **Queries.** Read by whole key where you can. For all rows of the community use `rows::of_community`, never a filter on `_id.origin` and `_id.community` alone: no index serves that filter, so it reads every other community too. A row whose key was edited by hand into another field order lies outside the range. Lists ignore it, as reads by key do. They no longer stop with an error. A test runs each command beside 150 other communities and counts the rows it reads. It fails until a new command has a line in [`neighbours.rs`](tests/port/neighbours.rs).
- **Fence.** A command that writes must also write a row that role changes, kicks and timeouts write, usually with `departure_fence`. Without it, a member can lose a right between the check and the commit and the write still goes through. The access tests cannot see a missing fence. Test it by holding the command while another worker takes the right away, as [`invites.rs`](tests/port/invites.rs) does.
- **Effects outside the database.** A transaction that has to start over runs its handler again. Set `ctx.after` to end sessions once the transaction has committed.
- **Collection or index.** Add it to the feature's `collections` and describe it below. Startup, `--check`, each ping and `--init` read all of these lists, and the test fixture runs `--init`. Existing databases need a new required entry before the upgrade, so document the command that creates it. `--check` still passes without an optional index, and prints the command that creates it on stderr. If an index over the same fields has other options, MongoDB would refuse that command, so it prints one before it that drops the old index. Without the one on the authors of `messages`, each post reads the messages of every community.
- **Upgrade step.** When existing communities need new rows or collections, add a `Step` at the end of `STEPS` in [`upgrade.rs`](src/worker/upgrade.rs) and make `--init` create the same result. A step names the collections it introduces, the work that every run may repeat and the work that must happen once. The worker then refuses a community until `--upgrade` has finished the step, unless `required` is `false`. Choose that when nothing is wrong without it. If earlier workers would refuse, misread or overwrite what the step leads to, add one to `WORKER` in the same file and give the step that number as `oldest_worker`. Otherwise 1 is enough, because every row counts. Rows in `upgrades` may gain fields, but `oldestWorker` must keep its name and meaning.
- **Test with a real server.** Add an ignored test to the feature's file in [`tests/port`](tests/port), with shared helpers in [`support.rs`](tests/port/support.rs). The integration workflow finds it by itself. The workflow fails when a test from the base branch is gone, unless [`removed.txt`](tests/port/removed.txt) names it.

## Private data contract

Use a complete, validated database on a replica set. `--init` creates one. The adapter does not issue invites or certify a restore. Only [`--upgrade`](#upgrading-an-existing-community) migrates rows. Keys below are embedded BSON `_id` values, in the listed order, with the normal unique index and simple collation. Use only canonical writers. An invite digest is 32 bytes of generic BSON binary.

| Collection | Key, in order | Other fields |
| --- | --- | --- |
| policies | origin, community | Boolean direct; nonnegative int32 or int64 joins; only until the owner joins, `owner_invite` with a 32-byte generic binary digest and int64 expires (Unix milliseconds) |
| ownership | origin, community | Pairwise member, positive generation and nonnegative revision |
| read_states | origin, community, member | Generation, revision, start and count of the current write window, and for each channel the last read sequence, the revision at which it last moved, whether that was "mark unread", and `unreadAt`, the last mark-unread revision. A missing `unreadAt` is read as zero. |
| ownership_consents | origin, community, member | Positive target generation and nonnegative ownership revision; single-use |
| community_settings | origin, community | Name, nullable validated description and HTTPS icon, nonnegative revision, which also counts changes of `direct` in policies |
| community_banners | origin, community | As `community_icons` |
| community_emoji | origin, community, emoji (int64: milliseconds since 2015 in the upper bits, 22 random bits) | `name`, boolean `animated`, pairwise `creator`, lowercase SHA-256 hex and `data` as generic BSON binary (at most 262,144 bytes). MongoDB creates the collection with the first one |
| community_icons | origin, community | Lowercase SHA-256 hex, `type` (`image/png` or `image/jpeg`), int32 width and height (1 to 512), `data` as generic BSON binary (at most 1,100,000 bytes) and BSON datetime changedAt. No row means no picture. MongoDB creates the collection with the first one |
| community_stickers | origin, community, sticker (int64, made like the ID of an emoji) | `name`, `tags`, nullable `description`, pairwise `creator`, lowercase SHA-256 hex and `data` as generic BSON binary (at most 524,288 bytes). MongoDB creates the collection with the first one |
| role_config | origin, community | Nonnegative int64 revision; roles, assignments and channels arrays. A role has id, name, int32 position, nullable color, hoist and permissions as a decimal string. An assignment has member, int64 generation and roleIds. A channel has id, name, type, nullable parentId, int32 position, nullable topic, int64 slowmode, permissionsMode, overwrites and, for a forum, forum. An overwrite has type, id, nullable int64 generation, and allow and deny as decimal strings |
| role_icons | origin, community, role | BSON datetime changedAt and either `emoji`, or lowercase SHA-256 hex, `type` (`image/png` or `image/jpeg`) and `data` as generic BSON binary (at most 262,144 bytes). No row means no icon. MongoDB creates the collection with the first one |
| members | origin, community, member | Boolean active; nonnegative int64 generation; receipt only while active; optional canonical positive uint64 decimal string `discord_id` |
| member_profiles | origin, community, member | Positive int64 generation; optional `username`, `global_name` and `avatar`, as a sign-in told them; deleted when the membership ends |
| member_timeouts | origin, community, member | Pairwise member; positive int64 generation and until (Unix ms), nonnegative int64 revision, validated requestId; retained after expiry and generation replacement |
| channel_tombstones | origin, community, channel | Nonnegative removal revision; retained to fence identifier reuse |
| invites | origin, community, digest | Boolean revoked; int32 remaining (0 to 1000); int64 expires (Unix milliseconds). Rows from the invite commands also have id, inviter, maxUses (int32) and BSON datetime createdAt |
| bans | origin, community, member | Pairwise actor, int64 createdAt (Unix ms), optional discord_id and reason; unique per Discord ID in a community; deleted when the ban is lifted |
| audit | member (full member key), generation (int64), scoped transfer revision, scoped transfer, timeout, timeout removal, kick, ban, unban, invite, settings, picture, banner, role icon, emoji, sticker, channel, role or webhook request, or scoped forum event key | event: joined, left, kicked, banned, invite_created, invite_revoked, ownership_transferred, ownership_transfer_receipt, timeout_applied, timeout_removed, member_kicked, member_banned, member_unbanned, settings_changed, automod_changed, scheduled_event_changed (with action, intent, actor, actorGeneration, createdAt, target, int64 revision, status and nullable `place`, the voice channel), banner_changed and icon_changed (with action, intent, actor, actorGeneration, createdAt, and the SHA-256 or null `before` and `after`), role_icon_changed (the same with role, where an emoji can stand in place of a SHA-256), emoji_changed (the same with int64 `emoji` and the names or null `before` and `after`), sticker_changed (the same with int64 `sticker` and the words or null), channel_changed, role_changed, webhook_changed (with action, intent, actor, actorGeneration, target, createdAt, and the channel and name or null as `before` and `after`), forum_post_created, forum_reply_created, forum_thread_updated or message_deleted (with actor, actorGeneration, channel, seq, the author as target and createdAt), thread_member_changed (with action, actor, actorGeneration, channel, thread, member, generation, createdAt, `order` unless nothing changed, and `intent` if it was a request; the key has the request, or `order` and the member), or reactions_removed (with actor, actorGeneration, channel, seq, createdAt and, unless it removed all, emoji and target; the key also has the actor and the request nonce); forum events include actor, actorGeneration, channel, thread and event-specific starterId, visibility, messageId or lifecycle booleans, and autoArchive with, for an update, archivesAt |
| audit_log | origin, community, entry (int64: milliseconds since 2015 in the upper bits, 22 random bits) | int32 action, nullable pairwise actor, BSON datetime createdAt; optional target, channel, reason, int64 count, changes (1 to 25, each with key, optional id and about, and old, new or both: string of up to 256 characters, int64 or boolean) and `cut: true`. At most 8 KiB. Removed after 45 days |
| automod_rules | origin, community | Positive int64 revision, one for each save, and rules, see [Automatic moderation](#automatic-moderation). `trigger_type` and `mention_total_limit` are int32. Made by the first save and never deleted |
| onboarding | origin, community | Positive int64 revision and `setup`: `enabled`, `defaults` (channels) and `questions`, each with int64 `id`, `kind`, `title`, `single`, `required`, `joining` and its `options` (int64 `id`, `title`, nullable `description`, `emoji` as null, an int64 of a custom one or the Unicode text, and `channels`). Made by the first save. Its receipts are in `audit` as onboarding_changed, with int64 revision and the SHA-256 of `setup` |
| onboarding_answers | origin, community, member | int64 generation, int64 revision (zero until the member has answered) and `wishes`: `options` (int64), `added` and `removed` (channels) and `all`. Deleted with the membership |
| scheduled_events | origin, community, event | Positive int64 revision, `status` (`scheduled` or `active`), pairwise creator, `details` with the fields of the [command](#scheduled-events) (start and end as int64 Unix milliseconds), and `interested`, the IDs of the interested members, sorted and different. Made by the first event and deleted when the event ends or its channel goes |
| proofs | origin, community, proof (lowercase SHA-256 hex) | BSON datetime expires, TTL index with expireAfterSeconds 0 |
| sign_ins | origin, community, member | Not in backups. `sign_ins`, an array of 1 to 10, each with `id` (lowercase SHA-256 hex), positive int64 `generation`, BSON datetimes `ends` (seven days after the proof) and `expires`, `bearers` and the `discord_id` if the proof had one. Each of the `bearers` has a `digest`, and a replaced one also `by`, the digest that replaced it, and the BSON datetime `replaced`. `keys`, the sorted list of all IDs and digests, with an optional index on origin, community and keys. BSON datetime `expires`, the latest of them, with an optional TTL index with expireAfterSeconds 0. Without that index old rows stay and let nobody in |
| chat_counters | origin, community | int64 next, initially 0, the highest number given out: a forum write moves it to its time-based number, everything else by one; optional int64 departures fence |
| message_search | origin, community, channel, seq (int64) | BSON datetime `at`, the message's createdAt, and `tokens`: `@` with the author, then the different words, sorted. Optional index on origin, community, tokens, channel, `at` descending and seq descending, which `--upgrade` creates. Made from `messages` alone, so it can be made anew |
| messages | origin, community, channel, seq (int64) | author, content, BSON datetime createdAt, logical `messageId` decimal string and UTC `bucket` (legacy rows derive these from seq); optional attachments, replyTo (an earlier seq, int64) and BSON datetime editedAt, not before createdAt. A deleted message retains BSON datetime deletedAt and, on new tombstones, its original createdAt |
| nonces | origin, community, channel, author, nonce | For a post: seq (int64), hash (SHA-256 hex of the content, or of content, files and parent), logical `messageId` and `bucket` for adapter parity. For an edit, a deletion or a removal of reactions: seq, `kind` (`edit`, `delete` or `reactions`) and, except for a deletion, hash. The hash goes when the message is deleted |
| message_changes | origin, community, channel, change (int64 from 1, without gaps) | seq (int64) of the message, kind (`update`, also for reactions, pins and polls, or `delete`), ObjectId mark, BSON datetime createdAt; never pruned |
| message_limits | origin, community, channel, member | changes and posts, each at most ten BSON datetimes |
| message_mentions | origin, community, channel, seq (int64) | pairwise `author`; `targets`, sorted and different: `everyone`, member IDs, or `role:` and a role ID; optional `added` in the same form, for what an edit added; optional `reply`, the target that the reply mentions; BSON datetime `edited`, the message's editedAt, if an edit wrote the row. No row without targets. Optional index on origin, community, targets, channel and seq |
| message_embeds | origin, community, channel, seq (int64) | `url`, the link of the message when it was fetched; `title` (at most 256 characters), `description` (512) and `site` (100), of which there is at least one; BSON datetime createdAt; optional `image` with lowercase SHA-256 hex, `type` (`image/png` or `image/jpeg`), int32 width and height (1 to 128) and `data` as generic BSON binary (at most 71,680 bytes). MongoDB creates the collection with the first one |
| message_pins | origin, community, channel, seq (int64) | pairwise `by`, BSON datetime `at`, later than that of every pin already in the channel |
| message_stickers | origin, community, channel, seq (int64) | items: 1 to 3, each with int64 `id` and `name`. If the message has no text, its content is these names |
| polls | origin, community, channel, seq (int64) | question, answers (1 to 10, each with int32 `id` from 1, `text` and optional `emoji`), boolean `multiple`, BSON datetime `endsAt`, optional BSON datetime `endedAt` before it, int64 `counts` for each answer, int64 `voters`. The message has the question as its content |
| poll_votes | origin, community, channel, seq (int64), member | answers, one or more different int32 ids in ascending order, BSON datetime `at`. No row without answers |
| message_reactions | origin, community, channel, seq (int64), member | emojis, 1 to 20 entries that each name another emoji. A member's row has `emoji` and BSON datetime `at`, oldest first. The row with an empty member has `emoji` and int64 `count`, the number of members' rows that name it, in the order of first use. No row without entries |
| reaction_limits | origin, community, member | BSON datetime until, when the whole allowance for reactions, votes and interest in events is back |
| forum_threads | origin, community, thread | channel, required visibility (`public` or `private`; legacy rows without it read as public), validated title, author, unique tags (at most 20), starterSeq, pinned/locked/archived booleans, createdOrder/activityOrder, BSON datetime createdAt/activityAt, nonnegative revision; a thread of a text channel can have int64 autoArchive (minutes) with BSON datetime archivesAt |
| forum_messages | origin, community, thread, seq (int64) | pairwise author, validated content, BSON datetime createdAt and starter boolean; the starter must match the thread author and createdAt |
| forum_nonces | origin, community, operation, target, author, nonce | lowercase SHA-256 request hash and canonical JSON response receipt; exact retries only |
| outbox | origin, community, event, thread, plus message or revision where applicable | type, ordering, actor/actorGeneration, channel/thread, BSON datetime createdAt and event details; written in the same transaction as the matching audit row |
| attachments | origin, community, attachment (`att-` plus lowercase SHA-256 hex) | channel, nonce, author, validated filename and content type, positive size, lowercase SHA-256 hex, either base64 data or `storage: object-v1`, BSON datetime createdAt, revoked boolean and `state`: `pending` until a message uses the file, then `attached`. Rows from older workers lack it and count as pending. A withdrawn file lacks nonce, filename, content type, data and `state`, and without object storage has only revoked |
| private_audit_log | origin, community, entry | As in audit_log, always with the channel, and the thread as target. Kept as long. MongoDB creates the collection with the first entry |
| thread_members | origin, community, member, channel, thread | Positive int64 generation of the membership, pairwise `by` (who added them), BSON datetime addedAt. Deleted when the member leaves the thread, and some time after they leave the community. Optional index on origin, community, thread and member |
| thread_sources | origin, community, channel, seq | thread ID for the source message |
| webhooks | origin, community, webhook (`webhook-` and 32 hexadecimal digits) | channel, name of 1 to 80 characters, digest (32-byte generic binary, the SHA-256 of the token), pairwise creator, BSON datetime createdAt |
| upgrades | origin, community, upgrade (the name of a step, now `attach-files`, `message-search`, `text-threads`, `message-mentions`, `thread-members` and `thread-auto-archive`) | int32 oldestWorker and BSON datetime appliedAt; later versions may add fields. Written once by `--upgrade` or `--init`. Every start requires `attach-files` |
| attachment_dimensions | origin, community, attachment | int32 `width` and `height` of a picture, 1 to 16,384 each and at most 40,000,000 pixels. A picture without a row has no known dimensions |
| attachment_nonces | origin, community, member, nonce | request hash and the attachment ID; exact retries only. The ID is a hash of the scope, member, nonce and request. Uploads from before this rule without `scoped` keep an ID made from their bytes |

An active receipt contains the previous int64 generation and either `direct: true` or the digest. Retain inactive rows after departure so the canonical mapping remains reserved. A restore must never roll generations back. The adapter alone cannot distinguish a missing member after an incomplete restore from a first join.

The `audit` collection must have a plain index with keys `{ "_id.origin": 1, "_id.community": 1, "channel": 1, "actor": 1, "event": 1, "createdAt": -1 }`. It bounds the forum write limits to at most ten entries for the burst check and the newest entry of each event for slowmode. Without it both queries scan the whole `audit` collection, including rows of other communities in the same database, inside the write transaction. That can outlast the gateway's five-second limit and hold up the worker's other requests. Readiness therefore fails closed if the index is missing, or exists only with its keys in another order or as a partial, sparse, hidden, unique, collated or TTL index.

The `members` collection must have a unique partial index with keys `{ "_id.origin": 1, "_id.community": 1, "discord_id": 1 }`, `unique: true`, and `partialFilterExpression: { "discord_id": { "$type": "string" } }`. The partial filter permits legacy rows without the field while enforcing one canonical Discord ID per scope across active and inactive rows. Readiness fails closed if this index is missing, has its keys in another order or has extra options. Existing databases must create the index only after verifying there are no conflicting canonical mappings; do not invent mappings during backfill. An index over the same three fields that has another key order or other options must also be dropped, because the check fails for as long as it exists: find its name with `db.members.getIndexes()`, run `db.members.dropIndex("<name>")` and then create the right one. Legacy rows without `discord_id` remain readable and are bound transactionally on their first verified resume or admission. A malformed stored value, more than one scoped owner, a member with a different stored ID, or an ID already owned by another scoped member returns a fail-closed error and never authorizes access. Every canonical grant rechecks the mapping and scoped ownership in the same transaction as each authorized operation, so direct database removal or reassignment invalidates existing canonical sessions; legacy grants retain the pre-canonical semantics and do not require a mapping.
