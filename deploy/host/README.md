# Run a community

This runs one Intercord community on Debian 13 or Ubuntu 24.04: MongoDB, the storage worker and the gateway, as two systemd units, and a small [thumbnail service](../../services/media/README.md) that runs only while it is needed. To sign people in, the community also needs a sign-in service that lists it. The people who run that service give you its address and its public key.

The gateway listens on a Unix socket that only the web server on the same machine can reach. **Do not open it to the internet before a web server with limits is in front of it.**

You need:

- a name for the community, such as `community.example`,
- a checkout of this repository, Elixir 1.18 with OTP 27, and Rust 1.96 to build it. You can build on another machine with the same system,
- `mongod` 8.0 from the [MongoDB Community Server](https://www.mongodb.com/try/download/community) archive for your system. There is none for Debian 13 yet, and the one for Debian 12 works. A packaged MongoDB that already runs is neither used nor changed,
- [mongosh](https://www.mongodb.com/try/download/shell), for the setup step only,
- `curl` and `openssl`.

## Install

Build as a normal user:

```sh
deploy/host/build.sh ~/intercord-build
```

Install and set up as root. `sign-in.pub` is the 32-byte public key of the sign-in service. If you got it as text, `base64 -d` makes the file.

```sh
deploy/host/intercord-host.sh install /home/you/intercord-build /path/to/mongod
deploy/host/intercord-host.sh setup https://community.example https://id.example sign-in.pub community
deploy/host/intercord-host.sh mongo --init --name "Retro Games" --join open
systemctl enable --now intercord-db intercord-host
deploy/host/intercord-host.sh daily-backups on
```

The last line is recommended, not required. [Below](#back-up-and-restore) is what it does.

`setup` makes every key and password itself, starts the database and chooses the ID of the community. The optional final argument is the lowercase address slug, from 1 to 64 ASCII letters, numbers or hyphens. It defaults to `community`. A fifth argument is a comma-separated list of up to five old slugs to retain.

To rename a running host, set `INTERCORD_COMMUNITY_SLUG` to the new name and put the previous name in `INTERCORD_COMMUNITY_OLD_SLUGS` in `/etc/intercord-host/host.env`, then restart `intercord-host`. Both names resolve to the same community ID. An update leaves this file untouched, so it cannot change the address by itself.

`mongo` runs [`intercord-mongo`](../../services/storage-mongo/README.md#create-a-community) with the settings of this host. `--init` shows the owner invite once. Whoever uses it first owns the community. `mongo --owner-invite` makes a new one, and `mongo --check` checks the database.

Give the ID to the people who run the sign-in service: it is `INTERCORD_COMMUNITY_ID` in `/etc/intercord-host/host.env`.

## What is where

| Path | Content |
| --- | --- |
| `/var/lib/intercord-host` | The database and the uploaded files |
| `/etc/intercord-host` | Settings, keys and passwords |
| `/opt/intercord-host` | The programs, this version and the one before |
| `/usr/local/lib/intercord/intercord-media` | A link to the thumbnail service of this version |
| `/usr/local/lib/intercord/intercord-unfurl` | A link to the link preview fetcher of this version |
| `/etc/intercord-unfurl` | The DNS server of link previews, only after you turned them on |
| `/var/backups/intercord-host` | Backups |
| `/var/lib/intercord-media` | A folder without data, all that the thumbnail service sees of the disk |

The database and the gateway run as the same system user, `intercord-host`. The worker accepts only a database socket that no other user can open, so a MongoDB that runs as `mongodb` does not work with it.

Any user of a machine can take a free port and wait there for what was meant for a service. So the gateway has no port, and the worker reaches the database only through the socket. MongoDB cannot run without a port, but nothing here connects to it, and the unit lets nobody else connect either. In an unprivileged container that rule has no effect, so a user of the container could fill the connections of the database. Give nobody else an account there. If somebody else has taken it, the database does not start.

**Pictures.** The thumbnail service makes a small, safe copy of a picture that somebody uploads for the community, and thumbnails of picture attachments. `install` sets it up and `intercord-host` starts its socket, so you have nothing to do for it. It has no network and sees neither the database nor the keys. Only the system group `intercord` can use it, and the installer gives that group to the gateway alone. A user who is in it already keeps that right. Do not delete the group: the host does not start without it, and `install` makes it again. If it is missing or fails, the host works on, but takes no new picture for the community and makes no thumbnails. See `systemctl status intercord-media.socket`. If you once installed it by hand, `install` replaces it, and going back to a version without it takes it away.

**Link previews** are off. With them, a message with a link gets a card with the title, a description, the name and a small picture of the site, as in Discord. Turn them on with a public DNS server that you trust:

```sh
deploy/host/intercord-host.sh link-previews on 192.0.2.53
```

**From then on this machine contacts every site that a member links to, also in private channels, and each of these sites sees the IP address of this machine.** The DNS server learns their names. Leave previews off if nobody should know that address, for example because the community is behind a tunnel. The computers of the members never contact a site for a card, and the sites are not told who posted or read the link. But each of them learns that and when its link was posted, and a link that was made for one person gives that person away. `link-previews off` stops it at once, and the app no longer shows the cards. The database keeps them. Members need the permission "Embed Links". A community from before this version gets it with [`mongo --upgrade`](#upgrade-the-database). Until then only the owner and administrators get cards.

The [fetcher](../../services/unfurl/README.md) starts anew for each link, under a user of its own, and cannot reach private addresses. Devices in your network with public IPv6 addresses are not private: [add your prefix](../../services/unfurl/README.md#install) to what it may not reach. In an unprivileged container neither that rule nor the rest of the sandbox's address filter has an effect: only the checks in the program itself keep it away from the addresses of this machine and its network. So do not turn previews on there. `link-previews on` says this too, and turns them on.

**Memory.** The thumbnail service may use 512 MB for some seconds, one picture at a time. `intercord-db` may use 1 GB, with 0.25 GB of it as MongoDB's cache. With 256 members, the most that one community takes today, 100,000 messages, eight people reading and four uploading at once, MongoDB used 240 MB. For much more, raise both together: change the cache in `/etc/intercord-host/db.env` and the limit (`MemoryMax`) with `systemctl edit intercord-db`. A database that goes over its limit is ended and starts again by itself, and the gateway reconnects.

**Voice calls** need two more services on this machine, the [relay and the voice service](../../docs/voice-turn.md). They are off until you [switch them on](../../docs/voice-turn.md#switch-voice-on), which makes the address of this machine public. Installing the voice service adds the system user `intercord-host` to the group `intercord-voice`.

## Look after it

| Task | Command |
| --- | --- |
| Update | Update the checkout, build into a new folder, then `deploy/host/intercord-host.sh install` again. It restarts a running host and says whether it works. If it does not, the new version may need [an upgrade of the database](#upgrade-the-database). |
| Go back to the last version that worked | `deploy/host/intercord-host.sh rollback`. This changes the programs, not the data. After an update that also upgraded the database, restore a backup instead. A version from before the thumbnail service runs without it. Use the script of the newer checkout. An older script leaves the units of the thumbnail service behind, which does no harm. Once you go forward with an older script, no picture can be uploaded until you run `install` of the newer checkout again. |
| See whether everything runs, and when the last good backup was made | `deploy/host/intercord-host.sh status`. It ends with an error if something needs a look |
| See messages | `journalctl -u intercord-host -u intercord-db` |
| Ask for its health | `curl --unix-socket /run/intercord-gateway/web.sock http://localhost/health` |

### Upgrade the database

Some versions need a one-time change in the database. `install` does not make it, because you need a backup first. It then ends with "This version does not work", and `journalctl -u intercord-host` says "This community needs an upgrade". Nobody can use the community until you have done this, as root:

```sh
systemctl stop intercord-host intercord-db
(umask 077; tar -cf /root/before-upgrade.tar /var/lib/intercord-host /etc/intercord-host)
systemctl start intercord-db
deploy/host/intercord-host.sh mongo --upgrade
deploy/host/intercord-host.sh mongo --check
systemctl start intercord-host
```

If `--upgrade` says that MongoDB is not available, the database is still starting. Wait a few seconds and run it again. Go on only when it and `--check` succeed. It is safe to repeat, and [can take some minutes](../../services/storage-mongo/README.md#upgrading-an-existing-community) with many files.

`mongo --check` can also pass and still recommend `--upgrade`, for example for the search in older messages, or so that members stay signed in when the host restarts. Then the same steps can wait for a quiet moment.

To stay on the old version instead, run `rollback` before `--upgrade`. If you went back later, run `--upgrade` again when you return to the new version.

### Back up and restore

`deploy/host/intercord-host.sh backup` saves the community into `/var/backups/intercord-host` while it runs. `daily-backups on` does that every night with `intercord-backup.timer`, and keeps the newest 7 without problems. `daily-backups on 14 'Sun 05:00'` keeps another number and uses another time, and `daily-backups off` stops it. The choice lies in `/etc/intercord-host/backup.env` and outlives updates. A version from before daily backups makes none, and says so when you go back to it.

Each backup takes the space for all files again. None is made if less than 1 GB would stay free, so a full disk of backups does not stop the database. [The guide](../../docs/backup-and-restore.md) says where to keep copies, how to check them, and how to restore one on this or a new machine.

## Remove it

```sh
deploy/host/intercord-host.sh remove
```

This removes the programs and units. The empty group `intercord` stays, because other Intercord services can use it. The community stays, and installing again continues with it. Only this second command deletes the messages, members, files, keys, what `set-aside` kept and your settings from `systemctl edit`, and it needs the exact address. It leaves the backups in `/var/backups/intercord-host`:

```sh
deploy/host/intercord-host.sh delete-data https://community.example
```

There is no way back from that without a backup.
