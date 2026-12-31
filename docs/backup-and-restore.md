# Back up and restore a community

For a community that was installed with [`deploy/host`](../deploy/host/README.md). Run the commands as root in the folder of the checkout, unless a step says otherwise. Instead of `BACKUP`, write the path that `backup` printed, such as `/var/backups/intercord-host/intercord-…`. It must begin with `/`. The [page of the storage worker](../services/storage-mongo/README.md#back-up-a-community) has the details, every exit code, and what to do in a database that you share with other communities.

## What to keep

| What | In a backup? |
| --- | --- |
| Members, roles, channels, invites, bans, messages, private threads and uploaded files | Yes, as they were at one moment |
| Files of deleted messages | No |
| The key and the database password of the host | No, and you do not need them. A restore on a new machine makes new ones |
| The short names of the community in its address, and the address of the sign-in service | No. Keep a copy of `/etc/intercord-host/host.env`. It holds no secret |
| Changes in `/etc/intercord-host/db.env` or made with `systemctl edit` | No. Write them down |
| The keys of the sign-in service | No. Whoever runs it [saves them](../deploy/identity/README.md#back-up-and-restore-the-keys). **Without its `member-key`, nobody gets back into any community** |

**A backup is not encrypted.** Whoever can read it can read every private message and file.

## Save

```sh
deploy/host/intercord-host.sh backup
```

The community stays in use. Do this every day, and before every update. Nothing does it for you yet. Every backup needs the space for all files again, and nothing deletes old ones.

If the answer has a line that begins with `PROBLEM`, the backup was made, but something was already missing or damaged. Keep the older backups and [find the cause](../services/storage-mongo/README.md#check-a-communitys-data) while the community still runs. `No backup was made` means what it says.

## Keep a copy on another machine

A backup on the same disk is lost with it. On the other machine, as a normal user:

```sh
mkdir -p -m 700 ~/backups
scp -r root@community.example:BACKUP ~/backups/
```

Use a disk that is encrypted and that only you can read. Check the copy there. This needs no database, only the program from [a build](self-hosting.md#2-build):

```sh
~/intercord-build/intercord-mongo --check-backup ~/backups/intercord-*
```

With two backups there, name the newer one first and then the older one. It then also finds what the community lost in between. With more, name them yourself.

`No problems found.` is the answer that you want. Delete older backups only after that, and keep more than one: a loss that nobody has noticed yet is in the newest one too.

## Restore on a new machine

If the old machine still runs, stop `intercord-host` there first. It must never run again beside the new one.

1. Do [steps 1 and 2](self-hosting.md#1-get-the-programs) of the guide. Then install the programs and make a place for the backup:

   ```sh
   deploy/host/intercord-host.sh install /home/you/intercord-build /root/programs/mongodb-linux-x86_64-debian12-8.0.40/bin/mongod
   install -d -m 700 -o intercord-host -g intercord-host /var/backups/intercord-host
   ```

2. Bring the backup there, from the machine that has the copy:

   ```sh
   scp -r ~/backups/intercord-* root@community.example:/var/backups/intercord-host/
   ```

3. Set up the host for this community. Do not use `setup` or `mongo --init`, which make a new one. The last two arguments are the public key of the sign-in service and the short name, `INTERCORD_COMMUNITY_SLUG` in the old `host.env`. Old short names can follow, separated by commas.

   ```sh
   chown -R intercord-host:intercord-host /var/backups/intercord-host
   deploy/host/intercord-host.sh setup-from BACKUP https://id.example /path/to/signing-public-key community
   ```

4. Restore, then check the result. Go on only if each command succeeds. If `--check` asks for `--upgrade`, run `mongo --upgrade` in the same way before `--verify`.

   ```sh
   deploy/host/intercord-host.sh mongo --restore BACKUP
   deploy/host/intercord-host.sh mongo --check
   deploy/host/intercord-host.sh mongo --verify
   ```

5. Start it. The last line answers when the community is back:

   ```sh
   systemctl enable --now intercord-db intercord-host
   curl -f --retry 30 --retry-delay 1 --retry-all-errors --unix-socket /run/intercord-gateway/web.sock http://localhost/health
   ```

6. [Open it](self-hosting.md#5-open-it) and let the name lead to the new machine. The sign-in service needs no change, because the address and the ID are the same. Then see [what is different](#what-is-different-afterwards).

## Restore on the same machine

This goes back to an older state, or replaces a database that is damaged. If the community still works, save it first.

```sh
systemctl stop intercord-host
deploy/host/intercord-host.sh set-aside
```

`set-aside` moves the database and the files to `/var/lib/intercord-host.old-` and the time, and starts an empty database with the same keys. So nothing is deleted, and there must be room for both. If that folder is a disk of its own, it stops and says what to do. It needs `mongosh`. Then do steps 4 and 5 above. The backup has every file that it needs, so copy none from the old folder.

Keep the old folder until the community works again. If you ran `set-aside` more than once, for example because it was interrupted, there are several, and only one may hold the data. Keep all of them. They hold all messages, so delete them then, with `rm -r` and their exact names.

## If a restore stops

The community stays closed until a restore has finished, so nobody sees half of it. Correct the cause that it names. Then begin again:

```sh
deploy/host/intercord-host.sh set-aside
deploy/host/intercord-host.sh mongo --restore BACKUP
```

If `/var/lib/intercord-host` is a disk of its own, `set-aside` refuses. Use `deploy/host/intercord-host.sh mongo --remove-unfinished-restore BACKUP` in its place, which removes only what the stopped restore wrote.

Go on after the first command of step 4. The new `.old-` folder has only what the stopped restore wrote. Keep the older one too.

## If the backup has problems

`--restore` first makes the checks of `--check-backup`. If it finds a problem, it names it and restores nothing. Use another copy or an earlier backup.

If there is none, `--restore` may name a code. It does that only if things are missing that the community can do without, such as attachment files, and never if the check notices a hole through which somebody could get rights back, or if the backup itself is damaged. It cannot notice every loss. [The list](../services/storage-mongo/README.md#accept-the-problems-of-a-backup) says what that is. Read the lines with `PROBLEM`. What they name is lost for good. If you accept that, run the same command with the code in place of `CODE`:

```sh
deploy/host/intercord-host.sh mongo --restore BACKUP --accept-problems CODE
```

`--verify` then names the same problems again and ends with an error. That is right as long as there are no others. Look through the members, bans and roles as soon as the community is open.

## What is different afterwards

Everything is as it was at the time of the backup.

| What | Afterwards |
| --- | --- |
| Sign-ins | Everyone signs in again. Nobody needs a new invite |
| Messages, files, reactions and members since the backup | Gone. New members have to join again |
| Messages that were deleted or edited since | They are back, with their old text. Delete them again |
| People who were kicked or banned since | They are members again. Repeat it |
| Bans and timeouts that were lifted since | They apply again |
| Invites | Those from then work again, also if they were revoked or used up since. Newer ones are gone |
| Owner, roles, channels, permissions and settings | As they were then. Check who owns the community and who has which role |

There is no way to repeat a ban before the community is open. So write down first whom it concerns, and do it as soon as you have signed in. Then look through the roles and the invites, and tell your members what is lost.

## How long it takes

Measured on a hosted machine with four cores and the settings of the installer, with 200,000 short messages and 72 MB of files: 5 seconds to save, as long to check a copy, and 26 seconds to restore. While the machine was busy with other work, all three took more than twice as long. Longer messages take longer, because every word is indexed.

Files are read three times during a restore, at about 85 MB a second on a small machine. So expect about a minute for each GB. That is calculated, not measured. Most of the time goes into preparing a new machine: the programs, the build and the copy of the backup.
