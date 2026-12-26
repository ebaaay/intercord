# TURN relay for voice

Voice traffic reaches the SFU only through a TURN relay on the same host. This page is for the operator who runs that relay. It covers coturn, the private link behind it and the credentials that the gateway issues.

**Voice does not work yet.** No gateway route hands out these credentials, and the SFU and the client audio are separate, unfinished parts of the [voice contract](voice-chat.md). Do not open the ports below before a release says that voice is ready.

```
 member ── 3478 or 5349 ──> coturn ── private link ──> SFU
                            public address   10.213.77.1    10.213.77.2, no other network
```

- **The network forces the relay, not the client.** The SFU has one private address in its own network namespace, with no route to anywhere else. The firewall lets only the user that coturn runs as send UDP to it.
- **Coturn relays to one address.** Every other peer is refused: other members, loopback, this host and the internet.
- **A credential is for one seat.** It ends with the voice lease, which lasts one minute, and never lasts longer than five minutes.

## Ports

| Port | Protocol | Open to the internet | Used for |
| --- | --- | --- | --- |
| 3478 | UDP | Yes | Normal calls |
| 3478 | TCP | Yes | Networks that block UDP |
| 5349 | TCP | Yes, if you use a certificate | `turns:` URLs, TURN inside TLS |
| 50000–50399 | UDP | **No** | Relay side, only on the private link |

A firewall that drops incoming traffic by default must also accept UDP that arrives on the `icturn0` interface. Behind a NAT, forward the first three ports. Coturn needs no `external-ip` setting, because the relay address is private on purpose.

## Install on Debian 13

These steps need root, except where noted. Run them from the root of an Intercord checkout.

1. Build coturn 4.19.2 as a normal user. Debian ships an older version. The script checks the SHA-256 of the upstream archive before it unpacks it.

   ```sh
   apt install build-essential curl pkg-config libssl-dev libevent-dev libsystemd-dev nftables iproute2
   deploy/coturn/build.sh "$HOME/coturn-build"    # as a normal user
   ```

2. Install the files and create the user. Replace `/path/to/coturn-build` with the directory from step 1.

   ```sh
   useradd --system --no-create-home --shell /usr/sbin/nologin intercord-turn
   install -d -m 755 /opt/intercord-turn /etc/intercord/turn /etc/intercord/turn/tls
   install -m 755 /path/to/coturn-build/turnserver deploy/coturn/intercord-turn.sh /opt/intercord-turn/
   install -m 644 deploy/coturn/turnserver.conf /opt/intercord-turn/
   install -m 644 deploy/coturn/turn.env.example /etc/intercord/turn/turn.env
   install -m 644 deploy/intercord-turn.service deploy/intercord-turn-link.service /etc/systemd/system/
   ```

3. Edit `/etc/intercord/turn/turn.env`. Set the public address, the DNS name and a private /30 that nothing else on the host uses.

4. Create the shared secret. Coturn and the gateway each need a copy that only their own user can read. This assumes that the gateway runs as `intercord`.

   ```sh
   (umask 077; openssl rand -hex 32 > /etc/intercord/turn/secret)
   install -o intercord -m 400 /etc/intercord/turn/secret /etc/intercord/turn/gateway-secret
   ```

5. Add the [certificate](#certificate), then start the relay.

   ```sh
   systemctl daemon-reload
   systemctl enable --now intercord-turn-link intercord-turn
   ```

The relay refuses to start if a setting, the secret or the certificate is missing. That is deliberate: coturn itself would start without a password when it finds no configuration. `journalctl -u intercord-turn` names the setting.

### Gateway settings

| Variable | Value |
| --- | --- |
| `INTERCORD_TURN_URLS` | One to four URLs, separated by commas without spaces |
| `INTERCORD_TURN_SECRET_FILE` | `/etc/intercord/turn/gateway-secret` |

```sh
INTERCORD_TURN_URLS=turn:turn.example.org:3478?transport=udp,turn:turn.example.org:3478?transport=tcp,turns:turn.example.org:5349?transport=tcp
```

Each URL needs its port and transport. The secret file must have mode `0400` and must not be a symbolic link. If a setting is missing or wrong, voice stays off and the rest of the gateway keeps working.

## Certificate

`turns:` URLs need a certificate for the DNS name in `INTERCORD_TURN_REALM`, from a public CA. Caddy does not serve this port, so give coturn its own copy. Install the full chain and the key so that the relay's user can read them, and repeat this after every renewal, for example from the deploy hook of your ACME client.

```sh
install -m 640 -g intercord-turn fullchain.pem /etc/intercord/turn/tls/cert.pem
install -m 640 -g intercord-turn privkey.pem /etc/intercord/turn/tls/key.pem
systemctl reload intercord-turn
```

A reload keeps calls connected. To run without TLS, set `INTERCORD_TURN_CERT=none`, remove the key line and leave out the `turns:` URL. Voice is encrypted between the member and the SFU either way. TLS here helps on networks that only let TLS through.

## Change the secret

Do this on a schedule you choose, and at once if either copy may have leaked. **It ends current calls.** Clients have to join again.

1. Repeat step 4 of the installation.
2. Run `systemctl restart intercord-turn`. Coturn now refuses every credential made with the old secret.
3. Restart the gateway. Until then, new credentials do not work.

Someone who has the secret can make their own credentials and use your bandwidth to send data to the SFU. They reach no other address, and they cannot join a call, because the SFU asks for a grant that this secret cannot make.

## What the relay can see

| Coturn sees | Coturn does not see |
| --- | --- |
| The IP address and port of each member | Who the member is: no Discord ID, member ID, session or room |
| When a relay starts and ends, and how much it carries | The sound. It is encrypted between the member and the SFU |
| A user name made of an expiry time and a random value | A link between two credentials of the same member, apart from the IP address |

As configured, coturn does not log where a member connects from. It logs the random user name of a failed sign-in, and the address of any refused peer that a client asked for. The SFU sees only the relay's address, never a member's.

**The host as a whole sees more.** The gateway knows the member, coturn knows the address and the SFU handles the unencrypted sound. An operator who controls all three can put them together. See the [privacy model](voice-chat.md#privacy-model).

## Limits

- **An expired credential does not end a call.** Coturn checks the time only when a relay is opened, and a client can keep an open relay alive after that. Removing the seat from the SFU is what stops the media. The relay then leads to an SFU that ignores it.
- **Capacity.** The relay accepts 200 connections in total, 12 for each credential and about 2 Mbit/s for each direction of a connection. This is meant for audio. Video needs higher values in `turnserver.conf`. If you change the relay ports, change them in `intercord-turn.sh` too.
- **IPv4 on the private link.** Members can connect over IPv6 if you list an IPv6 address, but this has not been tested.
- **nftables.** Restarting `nftables.service` removes every table. The units notice this, load their own again and restart the relay. If you run `nft flush ruleset` by hand, follow it with `systemctl reload intercord-turn-link`.

## The SFU's side of the link

The unit of the SFU must join the namespace and stop with the link.

```ini
[Unit]
BindsTo=intercord-turn-link.service
After=intercord-turn-link.service

[Service]
NetworkNamespacePath=/run/netns/intercord-sfu
```

It binds its media socket to the third address of the /30, `10.213.77.2` by default. Its Unix socket to the gateway is a file, so the namespace does not affect it.

## Repeat the checks

`deploy/coturn/test/run.sh` starts the real coturn with the shipped configuration in network namespaces that disappear afterwards. The gateway's own code issues the credentials. It needs Linux, Elixir, Node.js 24, nftables, iproute2 and OpenSSL, but neither root nor a change to the system.

```sh
mix deps.get --check-locked
deploy/coturn/test/run.sh /path/to/coturn-build/turnserver
```

`deploy/coturn/test/units.sh` installs the systemd units and checks them. It refuses to run anywhere except on a disposable CI runner. No real browser, member or public network is part of either check.
