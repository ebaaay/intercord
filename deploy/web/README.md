# Put the web server in front

The [sign-in service](../identity/README.md) and a [community host](../host/README.md) listen only on Unix sockets that nobody else on the machine can reach. This nginx sits in front of one of them or both. It answers only the paths that they use, limits what one client and all clients together can do, and writes nothing about requests down.

It is a second, separate nginx process with its own unit and settings. An nginx that already runs on the machine is neither used nor changed.

First install the services themselves. nginx reaches each one through its socket, and for that joins the group of its user. If you remove one of them later, run the command below again without it.

Install the package `nginx` (Debian 13 or Ubuntu 24.04). The package starts its own server. If you do not need that one, turn it off with `systemctl disable --now nginx`, because only one server can have port 443.

## Directly on the internet

You need a certificate for each name in `/etc/letsencrypt/live/NAME`, for example from [certbot](https://certbot.eff.org/). Give the names that you use, one or both:

```sh
deploy/web/intercord-web.sh public sign-in=id.example community=community.example
systemctl enable --now intercord-web
```

nginx gets a copy of the certificates when it starts and when it reloads. For certbot, save this as `/etc/letsencrypt/renewal-hooks/deploy/intercord-web` and make it executable:

```sh
#!/bin/sh
systemctl try-reload-or-restart intercord-web
```

A reload does not interrupt anybody, except that open connections for live changes end after five seconds and connect again. A restart can take both sites down for five seconds.

## Behind a tunnel or another web server

If something on this machine already takes the requests from the internet, it can pass them on to `http://127.0.0.1:418`:

```sh
deploy/web/intercord-web.sh behind CF-Connecting-IP sign-in=id.example community=community.example
systemctl enable --now intercord-web
```

- `CF-Connecting-IP` is the header in which a Cloudflare tunnel sends the address of the client. For another web server, use the header that you set there, such as `X-Real-IP`. **It must overwrite a header of that name from the client.** Without the right header, all people share the limits of one.
- It must pass on the name of the site in `Host` and set `X-Forwarded-Proto` to `https`. Everything else gets 404.
- The port is below 1024 because only root gives those out. Any user of the machine could take a higher one while nginx is stopped, and would then receive the requests.
- **The server believes this header from every program on this machine.** Any user of the machine can connect to the port and claim any address in `CF-Connecting-IP`, and so avoid the limits for one client. This gives them nobody's session. The limits for everybody together still count. Give accounts on this machine only to people whom you trust.
- Both names arrive on the same port. nginx tells them apart by `Host` and answers no other name.

## The limits

One client is one IPv4 address or one IPv6 /64.

| What | Each client | All together |
| --- | --- | --- |
| Start a sign-in in the app | 12 a minute | 30 a minute |
| Come back from Discord. Each can cause a request to Discord | 12 a minute | 60 a minute |
| The app asks whether the sign-in is finished | 10 a second | 70 a second |
| Other pages of the sign-in service | 3 a second | 20 a second |
| Requests to the community | 20 a second | |
| Open connections for live changes | 10 | 1,000 |
| Voice calls | 20 | 512 |
| Connections of bots. The gateway ends the oldest that has not said who it is when 128 of those are open | 10, and 1 new one a second. 3 a second from a whole IPv6 /48 | 512 |
| Uploads of members. Senders without a session take none of these places | 4 at once | 128 arriving, 8 at the gateway |

Short bursts above these are allowed, so five people behind one address can sign in at the same time. A refused request gets 429 or 503 with `Retry-After`, which the app understands. A person sees a sentence that asks to wait a moment and load the page again. Many people behind one address, as in a school, share the numbers of one client. To change them, edit the lines marked `SETTING` in [nginx.conf](nginx.conf) and run the command again.

The four limits for sign-in also count a whole IPv6 /48, because one customer often has that many addresses. Requests that the sign-in service would refuse anyway do not count. **Somebody with many different networks can still use up the limits for everybody**, and then nobody can sign in until that stops. People who are signed in do not notice.

Before a file arrives, nginx asks the gateway whether the sender is a member. A stranger is refused at once and never takes the place of a member.

Connections that send nothing are ended after ten seconds. nginx has room for 6,144 of them. More than that is an attack that only your provider or a service such as Cloudflare can stop.

## Remove it

```sh
deploy/web/intercord-web.sh remove
```

This removes the web server and its settings. The services behind it and your certificates stay.
