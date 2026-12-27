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
apt install --no-install-recommends build-essential ca-certificates curl elixir erlang-dev git nginx openssl rustup
systemctl disable --now nginx
```

The second line turns off the server that comes with the package. Leave it out if you use that one for other sites.

Download the archives for Linux x64, or arm64, and unpack them:

| Program | From | Which |
| --- | --- | --- |
| `mongod` | [MongoDB Community Server](https://www.mongodb.com/try/download/community) | 8.0 for Debian 12, because there is none for 13 yet |
| `mongosh` | [MongoDB Shell](https://www.mongodb.com/try/download/shell) | Copy `bin/mongosh` to `/usr/local/bin` |
| `node`, only for your own sign-in service | [nodejs.org](https://nodejs.org/en/download) | 24 or newer |

## 2. Build

As a normal user, not as root:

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

It needs a [Discord application](../deploy/identity/README.md) and its own name, and it refuses to share a name with a community. As root, in the folder `intercord`:

```sh
deploy/identity/intercord-id.sh install /path/to/node
cp deploy/identity/settings.example.json /root/sign-in.json
```

Fill in `/root/sign-in.json`. Your community has no ID yet, so leave the `communityId` of the example for now. Then:

```sh
deploy/identity/intercord-id.sh create-keys /root/sign-in.json
```

Do not start it yet. Its public key is now in `/etc/intercord-id/public/signing-public-key`.

## 4. Set up the community

As root. The last argument of `setup` is the file with the public key of the sign-in service.

```sh
deploy/host/intercord-host.sh install /home/you/intercord-build /path/to/mongod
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
deploy/host/intercord-host.sh mongo --init --name "Retro Games" --join open
systemctl enable --now intercord-db intercord-host
```

`--init` shows the owner invite once. Whoever uses it first owns the community, so keep it to yourself. Until then, nobody else can join.

## 5. Open it

Get a certificate for each name, for example with `apt install certbot` and:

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

If the machine cannot be reached from the internet, no certificate is needed. Use this instead, then follow the page of the [tunnel](../deploy/tunnel/README.md):

```sh
deploy/web/intercord-web.sh behind CF-Connecting-IP sign-in=id.example community=community.example
systemctl enable --now intercord-web
```

The tunnel leads to `http://127.0.0.1:418`. You can check the web server before it is open:

```sh
curl -H 'Host: community.example' -H 'X-Forwarded-Proto: https' http://127.0.0.1:418/.well-known/communities
```

## 6. Join as the owner

In Discord with the Intercord plugin, add the server `community.example`, sign in and enter the owner invite. Then write the first message.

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

<!-- Upgrading the database (`intercord-mongo --upgrade`) goes here. -->

<!-- Backup and restore go here, with the timer. -->

**There is no backup command yet.** Until there is one, stop the host and copy its data and keys to a private place, as root:

```sh
systemctl stop intercord-host intercord-db
(umask 077; tar -cf /root/community.tar /var/lib/intercord-host /etc/intercord-host)
systemctl start intercord-db intercord-host
```

If you run the sign-in service, [back up its keys](../deploy/identity/README.md#back-up-and-restore-the-keys) too. Without its `member-key`, nobody gets back into any community.

### In a container

The units also run in an unprivileged LXC container, such as one from Proxmox with the option `nesting`. Check two things there:

- **The firewall outside has to limit the network.** On a normal machine, the units themselves keep the database and the gateway from reaching anything outside. In such a container the kernel ignores that rule. Allow outgoing DNS, ports 80 and 443, and 7844 for a tunnel, and nothing to your own network.
- **The container must not weaken the units.** Images from linuxcontainers.org contain `/etc/systemd/system-generators/lxc`, which switches off parts of the sandbox of every service. Delete that file and restart the container. Proxmox's own templates do not have it.

## Remove it

Each script has a command `remove` that takes away the programs and keeps your data and keys. Deleting those is always a second command that asks for the exact address.
