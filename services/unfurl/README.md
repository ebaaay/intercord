# Link preview fetcher

`intercord-unfurl` turns one link into a title, a description, a site name and the bytes of a preview image. It is a separate process because it connects to sites that strangers choose. It has no database, secrets or member data. It learns the link and nothing about who posted it.

**It is off until the operator turns it on.** Then the gateway asks it once for the first link of a new or edited message, and the [storage worker](../storage-mongo/README.md#link-cards) keeps the card. With previews on, the host contacts every linked site and shows it the host's IP address.

## What it refuses

- **Links.** Only `https` on port 443, a name with a dot, and no username or password. IP addresses in links are refused, public ones too.
- **Addresses.** It looks the name up once. If any answer is loopback, private, link-local, mapped, translated or otherwise [not public](src/address.rs), it refuses the link. It connects to the addresses it checked, so a later DNS change has no effect. IPv6-only hosts that rely on NAT64 cannot fetch IPv4 sites.
- **Redirects.** Three at most. Each one passes every check again, with a new lookup and a new connection.
- **Certificates.** Always verified against the bundled Mozilla roots. No setting adds a root or turns this off. Revocation is not checked.
- **Bodies.** It asks for uncompressed answers and refuses compressed ones. It contains no decompressor.

| Limit | Value |
| --- | --- |
| Everything together | 5 seconds |
| Page | the first 1 MiB of HTML |
| Image | 2 MiB, or no image |
| Title, description, site name | 256, 512 and 100 characters |

It sends no cookies, referrer or credentials, runs no scripts and ignores proxy variables. A failed image leaves the text.

## Protocol, version 1

The program reads one request from standard input, writes one answer to standard output and exits. Each frame is a length in four bytes, big endian, followed by that many bytes. Erlang calls this `{packet, 4}`.

A request has at most 4096 bytes and exactly these two fields. The URL has at most 2048 bytes.

```json
{"version": 1, "url": "https://example.com/article"}
```

The answer is one JSON frame. Fields without a value are `null`. If `image` is present, a second frame carries exactly `length` bytes.

```json
{"version": 1, "status": "ok", "untrusted": {"title": "Article", "description": null, "siteName": "Example", "image": {"type": "image/png", "length": 48213}}}
```

```json
{"version": 1, "status": "refused", "reason": "address_refused"}
```

The reasons are `invalid_request`, `url_refused`, `dns_failed`, `address_refused`, `connect_failed`, `tls_failed`, `too_many_redirects`, `http_status`, `response_refused`, `timeout` and `nothing_found`. Do not show them to members, because they say something about the host's network. An early end without a full frame is a failure.

The caller must treat everything under `untrusted` and the image as hostile.

- The text is one line without control or direction characters. It can still contain `<b>` or a lie. Show it as text.
- The image type comes from the first bytes. Nobody has decoded the image. It can be broken, or huge once unpacked. Pass it through the thumbnail process before a client sees it.
- There is no image URL in the answer. A client that loaded one would show the member's IP address to that site.

## Install

A [community host](../../deploy/host/README.md) brings this program along. `intercord-host.sh link-previews on <DNS server>` does all of the following there.

Anywhere else, build with `cargo build --locked --release` in this directory. aws-lc-rs needs a C compiler. Then run as root from the repository root:

```sh
groupadd --system --force intercord
install -D -m 755 services/unfurl/target/release/intercord-unfurl /usr/local/lib/intercord/intercord-unfurl
install -m 644 deploy/intercord-unfurl.socket deploy/intercord-unfurl@.service /etc/systemd/system/
install -d /etc/intercord-unfurl
echo 'nameserver 192.0.2.53' > /etc/intercord-unfurl/resolv.conf
systemctl daemon-reload
```

The socket belongs to the group `intercord`. The first line creates it, or does nothing if it exists. The user that runs the gateway must be in this group, and nobody else has to be. For the user `intercord` from the [host guide](../../deploy/README.md) it is the main group already. If you create that user after this step, add `-g intercord` to its `useradd` command. For any other user, run `usermod -aG intercord <user>` and restart the gateway.

Replace `192.0.2.53` with a public DNS server you trust. It sees the names of linked sites. A local or private server does not work, because the unit blocks those addresses.

`systemctl enable --now intercord-unfurl.socket` turns it on. Only root and the `intercord` group can use `/run/intercord-unfurl.sock`. systemd starts one process for each request, four at most, under a user of its own.

Then set `INTERCORD_UNFURL_SOCKET=/run/intercord-unfurl.sock` for the gateway and restart it. Without this setting the gateway never connects. **Setting it means that your host contacts the sites that members link to, and that each of them sees your host's IP address.** Leave it out if that address should stay unknown, for example behind a tunnel.

[The gateway](../elixir/gateway/lib/gateway/link_previews.ex) limits what this costs:

| Limit | Value |
| --- | --- |
| Links at once | 3, with 8 more waiting for at most 8 seconds |
| Links for one member | 1 at once, and 4 new ones in a minute |
| One link, with its thumbnail | 12 seconds |
| Thumbnails of links | After all other pictures that wait, and only while fewer than 4 wait |
| Answers kept in memory | 256, with 8 MiB of thumbnails |
| Kept for | 1 hour, or 5 minutes for a failure or a missing thumbnail |

It asks a site once for a link that is posted many times while the answer is kept. It writes no link and no text of a page to its log. An image needs the [thumbnail service](../media/README.md) too. Without it, previews have only text.

The [unit](../../deploy/intercord-unfurl@.service) blocks the same address ranges in the kernel. Some containers cannot do that. systemd then starts the service anyway and logs that the system "does not support BPF/cgroup firewalling". Do not turn previews on there without another firewall.

A public address that belongs to the host itself is not special to this process. If a service on port 443 trusts connections from the host, add that address to `IPAddressDeny`.

The same goes for other devices on your network with public IPv6 addresses, such as a router, a NAS or a printer. IPv6 has no NAT to hide them, so a link could reach their port 443 from inside your firewall. The certificate check stops devices with a self-signed certificate, but not one with a valid public certificate. Add your own IPv6 prefix to `IPAddressDeny`, for example with `systemctl edit intercord-unfurl@.service`.

## Tests

`cargo test` runs the fetcher against real TLS servers on loopback. The invented name lookup and trust root exist only under `#[cfg(test)]`, and `bash tests/release.sh` shows that they are missing from a release build. `tests/unit.py` runs the real unit on a disposable machine. CI does all three.

## Known gaps

- Text in encodings other than UTF-8 loses its non-ASCII characters.
- Tags below the first 1 MiB are not seen. The milestone audit asked for 512 KiB. That was raised because YouTube video pages put theirs at about 830 KB in December 2026.
- Links that lead straight to an image get no preview.
