# Open a host through a tunnel

This is an option for a machine that cannot be reached from the internet directly, or for a test that should end by itself. The normal way is a public address with your own certificate, as in [the web server's guide](../web/README.md#directly-on-the-internet).

A Cloudflare tunnel runs `cloudflared` on this machine, which connects to Cloudflare. Requests then arrive through that connection. Cloudflare ends TLS, so **it can read everything**: messages, files and sessions.

The tunnel leads only to the [web server with its limits](../web/README.md#behind-a-tunnel-or-another-web-server). It does not open without that one, and reaches nothing while that one is stopped. The web server's address, `127.0.0.1:418`, is one that only root can give out, so no other program can take its place.

## Set up

1. Set up the web server first, with `intercord-web.sh behind CF-Connecting-IP` and your names, and start it.
2. Create a tunnel in your Cloudflare account, only for this. Give it one public hostname for each name, all with the service `http://127.0.0.1:418`. Do not add any other address. Whoever can change these routes can reach every service that listens on `127.0.0.1` of this machine. The unit keeps them away from everything else around it, see [below](#what-the-tunnel-can-reach).
3. Download [cloudflared](https://github.com/cloudflare/cloudflared/releases), compare its `sha256sum` with the one that the page shows for that file, and install it. With a number of minutes, the tunnel closes by itself that long after each start:

   ```sh
   deploy/tunnel/intercord-tunnel.sh install ./cloudflared        # no limit
   deploy/tunnel/intercord-tunnel.sh install ./cloudflared 180    # three hours
   ```

4. Save the token. The command asks for it and does not show it. Do not put it into a command line, because other users and the history of your shell can see that.

   ```sh
   deploy/tunnel/intercord-tunnel.sh token
   ```

5. Open it with `systemctl start intercord-tunnel`, and close it at any time with `systemctl stop intercord-tunnel`.

Nothing starts by itself. For a tunnel without a limit that should also open after a reboot, run `systemctl enable intercord-web intercord-tunnel`.

With a limit, the tunnel does not open again after its time, after a crash or after a reboot, and it cannot be enabled. `systemctl status` then says `failed (Result: timeout)`, which is expected. It ends at most ten seconds after its time. A restart of the web server does not change the time.

Without a limit, it opens again after a crash. A tunnel that could not open at all stays closed, unless you enabled it.

`cloudflared` does not update itself here. For a new version or another limit, stop the tunnel and run `install` again.

## What the tunnel can reach

The unit lets `cloudflared` talk to public addresses, to `127.0.0.1` and to the name servers in `/etc/resolv.conf`. It cannot reach other addresses in your network or the ones where cloud providers hand out credentials of the machine. `install` reads the name servers, so run it again when they change.

**In an unprivileged container, such as one from Proxmox, this rule has no effect,** because the kernel ignores it there. The firewall outside has to do it. In Proxmox that is the firewall of the container. Set its output policy to `DROP` and allow only outgoing DNS to your name server, and TCP 443 and TCP and UDP 7844 to addresses that are not private. It works only when the firewall is on for the datacenter, the container and its network device, so read [Proxmox's guide](https://pve.proxmox.com/wiki/Firewall) first: turning it on for the datacenter also limits access to Proxmox itself.

Before each start, the unit checks that the web server itself listens on port 418 and that ordinary users may not take that port. Otherwise the tunnel stays closed.

## Remove it

```sh
deploy/tunnel/intercord-tunnel.sh remove
```

Then delete the tunnel and its hostnames in your Cloudflare account. The token works until you do.
