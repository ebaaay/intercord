# Debian 13 development gateway

The gateway publishes the Retro Games fixture from the protocol example. Phoenix listens on loopback port 4000. Caddy serves HTTPS on port 443 using its internal CA. This setup is for a private lab. It requires no public DNS entry, system-wide trust change or Discord credentials.

On a fresh Debian 13 container install `elixir erlang-dev build-essential ca-certificates curl caddy` and create a regular user with `useradd -m -s /bin/bash intercord`. Copy `mix.exs`, `mix.lock`, `config`, `services/elixir`, `packages/protocol` and `deploy` to /home/intercord with that user as owner, preserving the directory structure.

Run as intercord in /home/intercord.

```sh
mix local.hex --force
mix local.rebar --force
mix deps.get --check-locked
mix test
MIX_ENV=prod mix compile --warnings-as-errors
```

Run as root in the same directory on a dedicated container. The commands replace the default Caddy site.

```sh
install -m 644 deploy/intercord-gateway.service /etc/systemd/system/
install -m 644 deploy/Caddyfile /etc/caddy/Caddyfile
systemctl daemon-reload
systemctl enable --now intercord-gateway caddy
systemctl restart caddy
curl -fsS http://127.0.0.1:4000/health
curl -fsS --resolve intercord.test:443:127.0.0.1 \
  --cacert /var/lib/caddy/.local/share/caddy/pki/authorities/local/root.crt \
  https://intercord.test/.well-known/communities
```

After updating sources, repeat the dependency, test and compile steps and restart intercord-gateway. Inspect logs with `journalctl -u intercord-gateway -u caddy`.

## Try it in Vesktop

Copy only Caddy's public `root.crt` from the path above over a trusted connection. Keep it outside the repository. From the Intercord root run the following with a dedicated Vencord checkout and the container's IPv4 address.

```sh
node tools/stage-lab.mjs /path/to/Vencord 192.0.2.42 /path/to/root.crt
cd /path/to/Vencord
pnpm build --standalone --dev
```

Staging overwrites the Intercord plugin files in the target checkout. Only an explicit lookup of `intercord.test` or a slug on that domain uses the supplied address and CA. Both requests require TLS for that name. All other domains retain the public network policy. Rebuild if the IP or CA changes. For a normal build copy the complete original plugin directory back, including the empty lab configuration.

Load the resulting dist directory in Vesktop and restart. Enable Intercord, open the pin editor, enter `intercord.test/retro` and choose **Look up community**. Expect **Retro Games** and **https://intercord.test**. Cancel to leave bookmarks unchanged.
