# TURN relay for voice

Voice traffic reaches the SFU only through a TURN relay on the same host. This page is for the operator who runs that relay. It covers coturn, the private link behind it and the credentials that the gateway issues.

**A host has no voice until you set it up.** It takes the relay, the voice service and three settings of the gateway. Without them nothing changes, also after an update. [Switch voice on](#switch-voice-on) has the order, and [Switch voice off](#switch-voice-off) the way back.

**You decide whether and when to deploy this.** Nothing in Intercord opens a port, creates a DNS record, requests a certificate or starts the relay for you.

> **Voice makes this host's real address public.** Members' apps send sound straight to it, so the relay's DNS name has to point at it, and anyone who knows the name can look the address up. The name is easy to find: public CAs publish the name in every certificate they issue. A proxy or tunnel in front of your website, such as Cloudflare's, does not carry this traffic and does not hide the address. Once people know it, they can find your rough location and send unwanted traffic to your connection. If you host at home, or if you rely on the proxy for protection, do not run voice on that host. Rent a small server for the whole community instead: the relay, the SFU and the gateway have to run on the same machine.

```
 member ── 3478 or 5349 ──> coturn ── private link ──> SFU
                            public address   10.213.77.1    10.213.77.2, no other network
```

- **The network forces the relay, not the client.** The SFU has one private address in its own network namespace. Only coturn's user has a route to it, and a firewall table repeats that rule. Either one is enough to keep members and other local users out.
- **Coturn relays to one address.** Every other peer is refused: other members, loopback, this host and the internet.
- **A credential is for one seat.** It ends with the voice lease, which lasts one minute, and never lasts longer than five minutes. Each renewal needs a new one.

## Ports

| Port | Protocol | Open to the internet | Used for |
| --- | --- | --- | --- |
| 3478 | UDP | Yes | Normal calls |
| 3478 | TCP | Yes | Networks that block UDP but allow other TCP ports |
| 5349 | TCP | Yes, if you use a certificate | `turns:` URLs, for networks that allow TCP to this port only when it carries TLS |
| 50000–50999 | UDP | **No** | Relay side, only on the private link |

The host needs a firewall that you control before the relay starts. If it drops incoming traffic by default, it must also accept UDP that arrives on the `icturn0` interface. Behind a NAT, forward the first three ports. Coturn needs no `external-ip` setting, because the relay address is private on purpose.

### Strict networks

**These ports do not get through every network.** Many offices, schools and hotels allow only port 443, and there a call will not connect. TLS on port 5349 does not change that.

Reaching those members needs TURN over TLS on port 443, which Caddy already uses for the website. You would need one of these:

- a second public address for this host, with port 443 of that address going to the relay
- a front end on port 443 that reads the server name of each connection and passes it to Caddy or to the relay. The relay then sees every member at the front end's address, so the limit of 64 connections applies to all of them together

The files here set up neither, and neither has been tested.

## Install on Debian 13

These steps need root, except where noted. Run them from the root of an Intercord checkout.

1. Build coturn 4.19.2 as a normal user. Debian ships an older version. The script checks the SHA-256 of the upstream archive before it unpacks it.

   ```sh
   apt install build-essential curl pkg-config libssl-dev libevent-dev libsystemd-dev nftables iproute2
   deploy/coturn/build.sh "$HOME/coturn-build"    # as a normal user
   ```

2. Install the files and create the user. Replace `/path/to/coturn-build` with the directory from step 1. The settings have their own directory, because the [lab guide](../deploy/README.md) closes `/etc/intercord` to every user except root.

   ```sh
   useradd --system --no-create-home --shell /usr/sbin/nologin intercord-turn
   install -d -m 755 /opt/intercord-turn /etc/intercord-turn /etc/intercord-turn/tls
   install -m 755 /path/to/coturn-build/turnserver deploy/coturn/intercord-turn.sh /opt/intercord-turn/
   install -m 644 deploy/coturn/turnserver.conf /opt/intercord-turn/
   install -m 644 deploy/coturn/turn.env.example /etc/intercord-turn/turn.env
   install -m 644 deploy/intercord-turn.service deploy/intercord-turn-link.service /etc/systemd/system/
   install -D -m 644 deploy/intercord-turn-guard.conf /etc/systemd/system/nftables.service.d/intercord-turn.conf
   systemctl daemon-reload
   ```

   If `systemctl is-active systemd-networkd` says `active`, install one more file. Otherwise that service removes the relay's routing rules whenever an interface changes, which ends all calls. **The setting is for the whole host:** systemd-networkd then keeps the routing rules of every other program too.

   ```sh
   install -D -m 644 deploy/intercord-turn-networkd.conf /etc/systemd/networkd.conf.d/intercord-turn.conf
   systemctl restart systemd-networkd
   ```

3. Edit `/etc/intercord-turn/turn.env`. Set the public address, which the host must already have, the DNS name and a private /30 that nothing else on the host uses. The link refuses to start on a network that the host already has an address in or a route to.

4. Create the shared secret. Coturn and the gateway each need a copy that only their own user can read. This is for a gateway from the [host guide](../deploy/host/README.md), which runs as `intercord-host`. If yours runs as another user, put that name in the second line.

   ```sh
   (umask 077; openssl rand -hex 32 > /etc/intercord-turn/secret)
   install -o intercord-host -m 400 /etc/intercord-turn/secret /etc/intercord-turn/gateway-secret
   ```

5. Add the [certificate](#certificate). The DNS name does not point at this host before you [switch voice on](#switch-voice-on), so ask your CA for a DNS-01 challenge. It proves control of the name with a TXT record and needs no open port.

6. Set up your firewall for the [ports](#ports) and check that it is active. Keep the public ports closed for now.

7. Start the relay and look at its log.

   ```sh
   systemctl start intercord-turn
   systemctl status intercord-turn intercord-turn-link
   journalctl -u intercord-turn
   ```

8. Install the [voice service](#install-the-voice-service). Nobody is offered voice yet, and nobody outside can reach the relay.

The relay refuses to start if a setting, the secret or the certificate is missing. That is deliberate: coturn itself would start without a password when it finds no configuration. The journal names the setting.

## Switch voice on

Before you start, tell your members what a call means for them. [What a call means for members](voice-chat.md#what-a-call-means-for-members) has words that you can use. You need a [community host](../deploy/host/README.md), everything from [Install](#install-on-debian-13), and these from outside:

- **A public address that the host itself has,** or that forwards the [ports](#ports) to it. Members' apps connect to it directly, so everybody can find it.
- **A DNS name for the relay,** such as `turn.example.org`, apart from the community's own name.
- **Ports 3478 UDP, 3478 TCP and 5349 TCP** open to the internet.

Take these steps in this order, as root. Each works without the later ones, so you can stop anywhere.

1. Create the DNS record for the name in `INTERCORD_TURN_REALM`. It must point straight at the public address. A record that goes through a proxy, such as Cloudflare's orange cloud, does not work.
2. Open the three ports in your firewall, and forward them if the host is behind a NAT.
3. Let the relay and the voice service start with the host:

   ```sh
   systemctl enable --now intercord-turn-link intercord-turn intercord-sfu
   ```

4. Give the gateway its [three settings](#gateway-settings), with the name of your relay, and restart it. Leave out the last URL if the relay has no certificate.

   ```sh
   cat >>/etc/intercord-host/host.env <<'END'
   INTERCORD_SFU_SOCKET=/run/intercord-sfu/control.sock
   INTERCORD_TURN_SECRET_FILE=/etc/intercord-turn/gateway-secret
   INTERCORD_TURN_URLS=turn:turn.example.org:3478?transport=udp,turn:turn.example.org:3478?transport=tcp,turns:turn.example.org:5349?transport=tcp
   END
   systemctl restart intercord-host
   ```

5. See whether it worked. The voice service says `the gateway connected`, and the gateway does not say `Voice is off`:

   ```sh
   journalctl --no-pager -n 20 -u intercord-sfu -u intercord-host
   ```

The community now says that it has voice, and members' apps offer to join its voice channels. **The first call can start about a minute and a half after the restart,** because the gateway waits until no older decision about rights can be open. Until then the apps try again by themselves.

Who may join is a matter of roles:

- **A community made with this version or a later one** gives Connect and Speak to `@everyone`, as Discord does.
- **An older community** gives them to nobody but the owner and administrators. No update changes that. Tick Connect and Speak for `@everyone` or another role in Server Settings, Roles.

Then make a voice channel in Server Settings, Channels. To try it, call from two different networks, one of them a phone's. The guide cannot check your firewall and DNS record for you.

**While the voice service or the relay is away,** the community still says that it has voice. Whoever joins sees that the voice server cannot be reached. Running calls end. In both cases the app tries again by itself for a few minutes, so a short restart does not take voice away from everybody.

## Switch voice off

1. Take the three settings away and restart the gateway. No new call can start, and running ones end within about ten seconds. The community no longer says that it has voice, and the apps no longer offer it. Channels and roles stay as they are.

   ```sh
   sed -i -E '/^INTERCORD_(SFU_SOCKET|TURN_SECRET_FILE|TURN_URLS)=/d' /etc/intercord-host/host.env
   systemctl restart intercord-host
   ```

2. Close the three ports in the firewall and the NAT, and remove the DNS record. Your address may stay in old records of others.
3. Stop the services:

   ```sh
   systemctl disable --now intercord-sfu intercord-turn
   systemctl disable --now intercord-turn-link
   ```

To switch it on again, repeat the steps above. To delete the programs too, go on with [Remove](#remove).

## Gateway settings

| Variable | Value |
| --- | --- |
| `INTERCORD_TURN_URLS` | One to four URLs, separated by commas without spaces |
| `INTERCORD_TURN_SECRET_FILE` | `/etc/intercord-turn/gateway-secret` |

```sh
INTERCORD_TURN_URLS=turn:turn.example.org:3478?transport=udp,turn:turn.example.org:3478?transport=tcp,turns:turn.example.org:5349?transport=tcp
```

With the host guide, these lines go into `/etc/intercord-host/host.env`. Each URL needs its port and transport. The secret file must have mode `0400` and must not be a symbolic link. The gateway also needs `INTERCORD_SFU_SOCKET=/run/intercord-sfu/control.sock`, the path of the [voice service's socket](sfu-protocol.md). If one of the three is missing, or a TURN setting is wrong, voice stays off, the gateway says so once in its log, and the rest of it keeps working. **`INTERCORD_SFU_SOCKET` is stricter:** if it is not an absolute path of at most 107 characters, the gateway does not start, and the community is offline until you correct it.

## Certificate

`turns:` URLs need a certificate for the DNS name in `INTERCORD_TURN_REALM`, from a public CA. Caddy does not serve this port, so give coturn its own copy. Install the full chain and the key so that the relay's user can read them, and repeat this after every renewal, for example from the deploy hook of your ACME client.

```sh
install -m 640 -g intercord-turn fullchain.pem /etc/intercord-turn/tls/cert.pem
install -m 640 -g intercord-turn privkey.pem /etc/intercord-turn/tls/key.pem
systemctl reload intercord-turn
```

The last line is for a relay that already runs, and fails during the installation. A reload keeps calls connected. To run without TLS, set `INTERCORD_TURN_CERT=none`, remove the key line and leave out the `turns:` URL. Voice is encrypted between the member and the SFU either way. TLS here only helps on some networks, see [strict networks](#strict-networks).

## Change the secret

Do this on a schedule you choose, and at once if either copy may have leaked. **It ends current calls.** Clients have to join again.

1. Repeat step 4 of the installation.
2. Run `systemctl restart intercord-turn`. Coturn now refuses every credential made with the old secret.
3. Restart the gateway. Until then, new credentials do not work.

Someone who has the secret can make their own credentials and use your bandwidth to send data to the SFU. They reach no other address, and they cannot join a call, because the SFU asks for a grant that this secret cannot make.

## Update

**`apt upgrade` does not update this coturn.** It updates OpenSSL and libevent, which the relay uses only after a restart. For coturn itself, watch its [releases](https://github.com/coturn/coturn/releases) and [security advisories](https://github.com/coturn/coturn/security/advisories).

1. Take an Intercord version that pins the coturn release you want. Do not change only the version number in `build.sh`: the options in `turnserver.conf` are tested with one release.
2. Repeat step 1 of the installation and the `install` lines for `/opt/intercord-turn` and `/etc/systemd/system`. Leave `turn.env` as it is.
3. Run `systemctl daemon-reload`, then `systemctl restart intercord-turn-link intercord-turn`. **This ends current calls.**

## Remove

First [switch voice off](#switch-voice-off), so that nobody is sent to a relay that is gone and no open port outlives it.

1. Remove the voice service.

   ```sh
   deploy/sfu/intercord-sfu.sh remove
   ```

2. Remove the files and the user of the relay.

   ```sh
   rm /etc/systemd/system/intercord-turn.service /etc/systemd/system/intercord-turn-link.service
   rm /etc/systemd/system/nftables.service.d/intercord-turn.conf
   rm -f /etc/systemd/networkd.conf.d/intercord-turn.conf
   systemctl daemon-reload
   rm -r /opt/intercord-turn /etc/intercord-turn
   userdel intercord-turn
   ```

## What the relay can see

| Coturn sees | Coturn does not see |
| --- | --- |
| The IP address and port of each member | Who the member is: no Discord ID, member key, session or room |
| When a relay starts and ends, and how much it carries | The sound. It is encrypted between the member and the SFU |
| A user name made of an expiry time and a random relay ID | What the relay ID stands for. Only the gateway's memory connects it to a member |
| **Which relays belong to the same member**, because they share the relay ID | The member behind a relay ID after the gateway has restarted and made new ones |

The shared ID is needed for the limit on relays for each member. It lets coturn follow one unnamed member from one IP address to another while the ID is in use.

The journal keeps less than coturn sees:

- **Dropped:** the address of a member whose connection breaks or sends data that makes no sense. Coturn writes it as an error, so the systemd unit filters it. If you run coturn without this unit, the address is in its output.
- **Kept:** the relay ID of a failed sign-in, and the address of any refused peer that a client asked for. A client can ask for its own address.

The SFU sees only the relay's address, never a member's.

**The host as a whole sees more.** The gateway knows the member, coturn knows the address and the SFU handles the unencrypted sound. An operator who controls all three can put them together. See the [privacy model](voice-chat.md#privacy-model).

## Limits

- **An expired credential does not end a call.** Coturn checks the time only when a relay is opened, and a client can keep an open relay alive after that. Removing the seat from the SFU is what stops the media. The relay then leads to an SFU that ignores it.
- **Capacity.** The relay opens 800 relays in total and 24 for each member. A browser needs about three to six, so a room of 64 needs up to 384. Each relay carries about 2.9 Mbit/s in each direction. That is enough to hear 16 people at once at 96 kbit/s, and a member who floods their own relays does not take from the others. A camera or screen, which no host offers yet, has a relay of its own and stays below the same limit. If you change the relay ports, change them in `intercord-turn.sh` too.
- **Your upload.** Each person who talks costs about 0.1 Mbit/s for every listener at 64 kbit/s, and about 0.13 Mbit/s at 96 kbit/s. Ten listeners and two speakers need about 2 Mbit/s. The worst case, 64 members with 16 talking at once, needs about 95 Mbit/s at 64 kbit/s and 130 Mbit/s at 96 kbit/s. Coturn does not limit the total.
- **Memory.** Coturn needs about 26 MB with 700 relays open. Strangers who fill it with connections can push it to about 810 MB. Calls went on in that test. At 1 GB the systemd unit stops the relay, which ends every call, and starts it again. Leave that much memory free. On a small host, lower the size of the set `connected` in `intercord-turn.sh` and `MemoryMax` together: each connection costs up to about 0.16 MB.
- **Idle connections.** The firewall table allows 64 TCP connections from one IPv4 address or one IPv6 /64, 256 from one IPv6 /56, and 5,000 from everyone together. The /56 limit is needed because a home line often has a whole one, which contains 256 networks of size /64. Coturn ends a connection that has opened no relay after 20 seconds. Someone with about 80 IPv4 addresses, or with 20 IPv6 /56, can still fill the 5,000. Then nobody new can connect over TCP or TLS for that time. Calls over UDP and calls that already run go on: in a test with 140 addresses, every new call over UDP got its relay. Members who share an address, such as a school network, also share the 64. Calls over UDP do not count.
- **IPv4 on the private link.** Members can connect over IPv6 if you list an IPv6 address of the host.
- **Other programs that change the network.** The routing rules keep members and other local users away from the SFU even when the firewall table is gone. **Without the table three things are open:** root on this host can reach the SFU, the SFU can reach any service on this host that listens on the relay's address or on all addresses, and strangers can open any number of connections.

  | What happens | What you do |
  | --- | --- |
  | `nftables.service` starts, restarts or reloads | Nothing. The drop-in sets both guards again, and calls go on |
  | `nftables.service` is stopped | The table is gone until you start the service again |
  | `nft -f /etc/nftables.conf` or `nft flush ruleset` by hand | Run `systemctl reload intercord-turn-link` |
  | Another program removes the routing rules, such as systemd-networkd without the file from step 2 | Calls stop, and the SFU stays closed. Run `systemctl reload intercord-turn-link` |
  | The address of `icturn0` is removed | Run `systemctl restart intercord-turn-link`. This ends current calls. A reload is not enough |

## Install the voice service

The voice service, or SFU, passes the sound of a call on to the others in it. Build it as a normal user. It needs Rust 1.96 and a C compiler:

```sh
cargo build --release --locked --manifest-path services/sfu/Cargo.toml
```

Then install it as root, after the [community host](../deploy/host/README.md) and after step 4 above:

```sh
deploy/sfu/intercord-sfu.sh install services/sfu/target/release/intercord-sfu
```

`install` makes the user `intercord-sfu` and writes `/etc/intercord-sfu/config.json` from the settings of the host and the relay. It asks the gateway for its public key, which the service needs to check who may speak. The private key stays with the gateway. Run the same command again for an update, and after a change of the community's address, its keys or `INTERCORD_TURN_LINK`. **An update ends current calls.** The apps come back by themselves.

`install` also puts the gateway's user into the group `intercord-voice`, which may enter the folder of the socket. A gateway that runs already learns that only when it starts again. Put nobody else into that group.

- **Its only network is the private link.** It has one address, `10.213.77.2` by default, and no way to this host or the internet. It stops with the link and starts again with it.
- **Nothing else may listen on that address.** Coturn lets a member send UDP to every port of it, so any other service in the namespace would be open to all members.
- **It gets 256 MB.** A full room of 64 took about 40 MB. If you raise `seats` in the settings, [measure](../services/sfu/README.md#capacity) and raise `MemoryMax` with `systemctl edit intercord-sfu`. `install` writes the settings anew, so repeat your change after it.
- It writes the sound of calls neither to disk nor to the journal, also when it crashes.

## Repeat the checks

`deploy/coturn/test/run.sh` starts the real coturn with the shipped configuration in network namespaces that disappear afterwards. The gateway's own code issues the credentials. It needs Linux, Elixir, Node.js 24, nftables, iproute2 and OpenSSL, but neither root nor a change to the system.

```sh
mix deps.get --check-locked
deploy/coturn/test/run.sh /path/to/coturn-build/turnserver
```

`deploy/coturn/test/units.sh` installs the systemd units of the relay and checks them. `deploy/sfu/test/units.sh` does the same for the voice service, beside a real community host and the private link, without coturn and without a call. `deploy/sfu/test/guide.sh` runs the commands of this page, from the installation to the removal, with both services and a real community host. All three refuse to run anywhere except on a disposable CI runner. No real browser, member or public network is part of these checks. [tools/voice-it](../tools/voice-it/README.md) makes calls between real browsers through this relay configuration, without systemd.
