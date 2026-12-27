# Host a community yourself

This guide goes from an empty Debian 13 machine to the first message. Ubuntu 24.04 works too, but its Elixir is too old, so [install that yourself](https://elixir-lang.org/install.html). Each part has its own page with the details.

| Part | Who needs it | What it does |
| --- | --- | --- |
| [Community host](../deploy/host/README.md) | Everyone who hosts a community | Keeps members, messages and files, and decides who may do what |
| [Web server](../deploy/web/README.md) | Everyone who hosts something | Takes requests from the internet, with limits |
| [Sign-in service](../deploy/identity/README.md) | Only whoever runs sign-in for communities | Checks Discord accounts. It never gives a Discord token to a community |
| [Tunnel](../deploy/tunnel/README.md) | Only if the machine cannot be reached directly | Brings requests in through Cloudflare, which can then read them |

A community trusts exactly one sign-in service. The people who run that service must add the community to their list first.

You need:

- a machine with 2 cores and 3 GB of memory,
- a name such as `community.example` that points to it, with ports 80 and 443 open. Without those, use a [tunnel](#behind-a-tunnel),
- the address and the public key of the sign-in service. If you want to run your own, you need a second name such as `id.example`.

## 1. Get the programs

As root:

```sh
apt update
apt install --no-install-recommends build-essential ca-certificates curl elixir erlang-dev git nginx openssl rustup xz-utils
systemctl disable --now nginx
systemctl disable --now epmd.socket epmd.service
```

The `systemctl` line for `nginx` turns off the server that comes with the package. Leave it out if you use that one for other sites. The last one turns off `epmd`, which comes with Erlang and would listen to the whole network. Nothing here needs it.

Then get the programs that Debian does not have. These are the versions for x64 that this guide was tested with. MongoDB is the one for Debian 12, because there is none for 13 yet. Leave out `node` if you do not run a sign-in service, and `cloudflared` if you do not need a [tunnel](#behind-a-tunnel).

```sh
mkdir -p /root/programs
cd /root/programs
curl -fLO https://fastdl.mongodb.org/linux/mongodb-linux-x86_64-debian12-8.0.40.tgz
curl -fLO https://downloads.mongodb.com/compass/mongosh-2.5.10-linux-x64.tgz
curl -fLO https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.xz
curl -fLO https://github.com/cloudflare/cloudflared/releases/download/2026.12.2/cloudflared-linux-amd64
```

Root runs these programs, so check first that they are the real ones. Each line must end with `OK`. If one says `FAILED`, delete that file and do not use it.

```sh
sha256sum --ignore-missing --check <<'END'
ef0b888cf863835418f76fc11f167963ef238c7fa28594e3322b406b7d4b8bd1  mongodb-linux-x86_64-debian12-8.0.40.tgz
b9c003d80dbf20d2bb2ad097abe7997a5e2a6a349af96b8510c741570116fc79  mongosh-2.5.10-linux-x64.tgz
e18f625c59096773a08eabc889e41a9b44a265478ca3ad36441b66f8216dde17  node-v24.24.0-linux-x64.tar.xz
758796d8fdea3c095a6899865e50a7a80b99d12d63a6e0e881ac14dcb1da51c2  cloudflared-linux-amd64
END
```

Now unpack them:

```sh
tar --no-same-owner -xzf mongodb-linux-x86_64-debian12-8.0.40.tgz
tar --no-same-owner -xzf mongosh-2.5.10-linux-x64.tgz
tar --no-same-owner -xJf node-v24.24.0-linux-x64.tar.xz
install -m 755 mongosh-2.5.10-linux-x64/bin/mongosh /usr/local/bin/mongosh
chmod 755 cloudflared-linux-amd64
```

For arm64 or a newer version, get the checksum from the publisher: [MongoDB](https://www.mongodb.com/try/download/community) 8.0 has a file with `.sha256` after the name of the archive, [Node](https://nodejs.org/en/download) 24 or newer has `SHASUMS256.txt` in the same folder, and GitHub shows it next to each file of [mongosh](https://github.com/mongodb-js/mongosh/releases) and [cloudflared](https://github.com/cloudflare/cloudflared/releases).

## 2. Build

As a normal user, not as root. If the machine has none yet, create one with `adduser you` and log in as `you`:

```sh
git clone https://github.com/ebaaay/intercord.git
cd intercord
rustup toolchain install 1.96.0 --profile minimal
rustup default 1.96.0
mix local.hex --force
mix local.rebar --force
deploy/host/build.sh ~/intercord-build
```

You can build on another machine with the same system and copy the folder.

## 3. Your own sign-in service

Skip this if somebody else runs it for you.

It needs a [Discord application](../deploy/identity/README.md) and its own name, and it refuses to share a name with a community. As root, in the folder of the checkout, for example `cd /home/you/intercord`:

```sh
deploy/identity/intercord-id.sh install /root/programs/node-v24.24.0-linux-x64/bin/node
cp deploy/identity/settings.example.json /root/sign-in.json
```

Change these values in `/root/sign-in.json`:

| Field | Value |
| --- | --- |
| `issuer` | the address of your sign-in service, such as `https://id.example`, without a slash at the end |
| `clientId` | the Application ID of your Discord application |
| `origin` | the address of your community, such as `https://community.example` |
| `domain` | the same without `https://` |
| `name` | the name that people see when they sign in |

Your community has no ID yet, so leave the `communityId` of the example for now. Then:

```sh
deploy/identity/intercord-id.sh create-keys /root/sign-in.json
```

Do not start it yet. Its public key is now in `/etc/intercord-id/public/signing-public-key`.

## 4. Set up the community

As root, in the folder of the checkout. The last argument of `setup` is the file with the public key of the sign-in service. If you run that service yourself, it is `/etc/intercord-id/public/signing-public-key`.

```sh
deploy/host/intercord-host.sh install /home/you/intercord-build /root/programs/mongodb-linux-x86_64-debian12-8.0.40/bin/mongod
deploy/host/intercord-host.sh setup https://community.example https://id.example /path/to/signing-public-key
grep COMMUNITY_ID /etc/intercord-host/host.env
```

The last line shows the ID of your community. The sign-in service needs it, together with your address and the name of your community. None of the three is secret. Never send any other file from `/etc/intercord-host`.

- **Somebody else runs the sign-in service:** send them the three values.
- **You run it:** put the ID into `/root/sign-in.json` as `communityId`, then

  ```sh
  deploy/identity/intercord-id.sh update-settings /root/sign-in.json
  systemctl enable --now intercord-id
  ```

Now create the community and start it:

```sh
deploy/host/intercord-host.sh mongo --init --name "My community" --join open
systemctl enable --now intercord-db intercord-host
```

`--init` needs a real terminal, so do not run it from a script. It shows the owner invite once. Whoever uses it first owns the community, so keep it to yourself. Until then, nobody else can join.

## 5. Open it

Behind a [tunnel](#behind-a-tunnel) you need no certificate, so go on there. Otherwise get a certificate for each name, for example with `apt install certbot` and:

```sh
certbot certonly --standalone -d community.example
```

Then start the web server. Leave out `sign-in=…` if you do not run that part.

```sh
deploy/web/intercord-web.sh public sign-in=id.example community=community.example
systemctl enable --now intercord-web
```

[Its page](../deploy/web/README.md#directly-on-the-internet) has the small script that certbot needs to renew the certificates.

Check it from another machine. The answer names your address and the ID of your community:

```sh
curl https://community.example/.well-known/communities
```

### Behind a tunnel

If the machine cannot be reached from the internet, no certificate is needed. Use this instead, then follow the page of the [tunnel](../deploy/tunnel/README.md). Where it says `./cloudflared`, use `/root/programs/cloudflared-linux-amd64`:

```sh
deploy/web/intercord-web.sh behind CF-Connecting-IP sign-in=id.example community=community.example
systemctl enable --now intercord-web
```

The tunnel leads to `http://127.0.0.1:418`. You can check the web server before it is open:

```sh
curl -H 'Host: community.example' -H 'X-Forwarded-Proto: https' http://127.0.0.1:418/.well-known/communities
```

## 6. Join as the owner

Member sign-in needs a build of the plugin that knows the address of your sign-in service. The project has not chosen a public one yet, so an ordinary build cannot sign in. Make such a build on a computer with git and Node.js 24. It needs a fresh git clone, because a downloaded ZIP does not work. The new folder must be an absolute path outside the clone and must not exist yet, but the folder above it must:

```sh
git clone https://github.com/ebaaay/intercord.git
cd intercord
npm ci --ignore-scripts
npm run build:test-client -- https://id.example /home/you/intercord-client
```

In Vesktop, open its settings, set the custom Vencord location to the new folder, restart Vesktop and switch on **Intercord** under Plugins. [The plugin's page](../apps/vencord/README.md#member-sign-in) says more about this build. Then add the server `community.example`, sign in and enter the owner invite. You have two minutes for the browser and two more to enter the invite. Then write the first message.

## Why the parts trust each other

Any user of a machine can take a free port and wait there for what was meant for a service. So nothing here relies on such a port:

| From | To | Why nobody else can take that place |
| --- | --- | --- |
| Tunnel or another web server | nginx on `127.0.0.1:418` | Only root gives out ports below 1024. The tunnel also checks that the listener is this nginx |
| nginx | Sign-in service, `/run/intercord-id/web.sock` | Only the service can write to that folder, and only nginx may enter it. nginx also checks the certificate |
| nginx | Gateway, `/run/intercord-gateway/web.sock` | Only the gateway can write to that folder, and only nginx may enter it |
| Storage worker | MongoDB, `/run/intercord-host/` | The folder is closed for everybody else. MongoDB's port 27018 is not used by anything |
| Gateway | Previews, `/run/intercord-media.sock` and `/run/intercord-unfurl.sock` | systemd creates them in `/run`, where only root can write |
| Gateway | Voice service, `/run/intercord-sfu/control.sock` | Only the voice service can write to that folder |

Between two starts of a service its folder is gone, and only root can create a new one in `/run`.

## Look after it

| Task | How |
| --- | --- |
| See whether everything runs | `systemctl status 'intercord-*'` |
| See messages of the services | `journalctl -u 'intercord-*'`. They hold no messages of members, no addresses and no passwords |
| Update or go back to the version before | The page of each part. For the web server and the tunnel, run their setup command again |
| Security updates of the system | As usual. Restart `intercord-web` after an update of nginx |

Always run the services as these units. A sign-in service that was started by hand with `nohup` ends when you close the terminal: it treats that as a normal stop, so that it can still end the Discord tokens it holds.

**An update of the community host can need [an upgrade of the database](../deploy/host/README.md#upgrade-the-database).** `install` does not do that by itself. It says that the new version does not work, and the messages of `intercord-host` say that the community needs an upgrade.

<!-- Backup and restore go here, with the timer. -->

**There is no backup command yet.** Until there is one, stop the host and copy its data and keys to a private place, as root:

```sh
systemctl stop intercord-host intercord-db
(umask 077; tar -cf /root/community.tar /var/lib/intercord-host /etc/intercord-host)
systemctl start intercord-db intercord-host
```

This file holds every message and every key of the community.

To restore it, on this machine or a new one, do steps 1 and 2. If there is still a community on the machine that you want to replace, stop it and move `/etc/intercord-host` and `/var/lib/intercord-host` away first. Then install the host, but **do not run `setup` or `mongo --init`**, because the backup brings its own keys and data:

```sh
deploy/host/intercord-host.sh install /home/you/intercord-build /root/programs/mongodb-linux-x86_64-debian12-8.0.40/bin/mongod
tar -C / -xpf /root/community.tar
systemctl enable --now intercord-db intercord-host
curl -f --retry 30 --retry-delay 1 --retry-all-errors --unix-socket /run/intercord-gateway/web.sock http://localhost/health
```

The last line waits up to half a minute and answers when the community is back. On a new machine, continue with [step 5](#5-open-it). On the same one, run `systemctl restart intercord-web`. Everything that happened after the backup is gone, and people have to sign in again.

If you run the sign-in service, [back up its keys](../deploy/identity/README.md#back-up-and-restore-the-keys) too. Without its `member-key`, nobody gets back into any community.

### In a container

The units also run in an unprivileged LXC container, such as one from Proxmox with the option `nesting`. Check two things there:

- **The firewall outside has to limit the network.** On a normal machine, the units themselves keep the database and the gateway from reaching anything outside. In such a container the kernel ignores that rule. Allow outgoing DNS, ports 80 and 443, and 7844 for a tunnel, and nothing to your own network.
- **The container must not weaken the units.** Images from linuxcontainers.org contain `/etc/systemd/system-generators/lxc`, which switches off parts of the sandbox of every service. Delete that file and restart the container. Proxmox's own templates do not have it.

## Remove it

Each script has a command `remove` that takes away the programs and keeps your data and keys. Deleting those is always a second command that asks for the exact address.
