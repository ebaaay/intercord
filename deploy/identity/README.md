# Run the sign-in service

This installs the [Intercord ID service](../../services/identity/discord-identity.md) as a systemd unit on Debian 13 or Ubuntu 24.04. The people who run communities do not need it. One sign-in service serves several communities, and it is the only part that ever sees a Discord token.

The service listens on a Unix socket, `/run/intercord-id/web.sock`, which only the web server on the same machine can reach. **Do not open it to the internet before a web server with limits is in front of it.** One client with 64 idle connections can block it.

You need:

- a name for the service, such as `id.example`, that is not the name of a community,
- a [Discord application](https://discord.com/developers/applications) with **Public Client** on and exactly one redirect, `https://id.example/oauth/discord/callback`. Do not use its secret,
- Node 24 or newer from [nodejs.org](https://nodejs.org/en/download), because Debian 13 ships an older one, and `openssl`,
- a checkout of this repository.

## Install

Run everything as root. The script copies the service's own source, its one locked dependency and the given Node into `/opt/intercord-id`. A later update of the system's Node does not change it.

```sh
deploy/identity/intercord-id.sh install /usr/local/bin/node
```

Copy [settings.example.json](settings.example.json) and fill it in. None of these values is secret.

| Field | Meaning |
| --- | --- |
| `issuer` | The address of this service. It can never change, because every member ID depends on it. |
| `clientId` | The Application ID of your Discord application |
| `destinations` | 1 to 16 communities that the service may sign people in to. The people who run them give you the next four values |
| `origin` | The address of the community's host |
| `domain` | The name that people type to add the community. Usually the same name as in `origin` |
| `communityId` | The ID of the community, from `INTERCORD_COMMUNITY_ID` on its host |
| `name` | Shown to people before they agree to sign in |

Then make the keys:

```sh
deploy/identity/intercord-id.sh create-keys settings.json
systemctl enable --now intercord-id
```

`create-keys` prints only public values and refuses to run twice.

| File in `/etc/intercord-id` | Meaning |
| --- | --- |
| `keys/` | The settings and every private key. Only the service's user can read it. **Back it up now**, somewhere private. Without `member-key`, every member gets a new ID and nobody gets back into their communities. |
| `public/signing-public-key` | 32 bytes for each community's gateway, as its `INTERCORD_ID_PUBLIC_KEY_FILE` |
| `public/cert.pem` | The certificate that the web server on this machine must expect. It is valid for ten years. |

## Look after it

| Task | Command |
| --- | --- |
| Add or change a community | Edit your copy of the settings, then `deploy/identity/intercord-id.sh update-settings settings.json` and `systemctl restart intercord-id`. The keys stay. |
| Update | Update the checkout, then `deploy/identity/intercord-id.sh install` with the path of Node. It restarts a running service and says whether it works. |
| Go back to the last version that worked | `deploy/identity/intercord-id.sh rollback` |
| See messages | `journalctl -u intercord-id`. What the lines mean is in the [startup contract](../../services/identity/discord-identity.md#private-startup-contract). |

A restart ends sign-ins in progress. People start them again. On a stop, the service first ends the Discord tokens that it still holds, which takes two seconds at most. The unit allows 15, so do not lower `TimeoutStopSec`.

After a failure the unit starts the service again five seconds later. It never gives up, so look at the journal if `systemctl status intercord-id` shows restarts.

The unit does not let the service reach the address where cloud providers hand out credentials of the machine. In an unprivileged container that rule has no effect, so a firewall outside has to do it. If your DNS server is not in your home or office network, you can block all private addresses too, with `systemctl edit intercord-id`:

```ini
[Service]
IPAddressDeny=10.0.0.0/8 172.16.0.0/12 192.168.0.0/16 fc00::/7 fe80::/10
IPAddressAllow=localhost
```

## Back up and restore the keys

`tar` keeps the owner and the rights, which the service checks. `cp -r` does not.

```sh
(umask 077; tar -C /etc -cf intercord-id-keys.tar intercord-id)
```

On a new machine, install the service first, which makes its user. Then:

```sh
tar -C /etc -xpf intercord-id-keys.tar
chown -R intercord-id:intercord-id /etc/intercord-id/keys
systemctl enable --now intercord-id
```

## Remove it

```sh
deploy/identity/intercord-id.sh remove
```

This removes the program and the unit. The keys stay in `/etc/intercord-id`, and installing again continues with them. Only this second command deletes them, and it needs the exact address:

```sh
deploy/identity/intercord-id.sh delete-keys https://id.example
```

It also deletes your settings from `systemctl edit` and the service's user. There is no way back from that without a backup.
