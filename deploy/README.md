# Debian 13 development gateway

The gateway publishes the Retro Games fixture from the protocol example. Phoenix listens on loopback port 4000. Caddy serves HTTPS on port 443 using its internal CA. This setup is for a private lab. It requires no public DNS entry, system-wide trust change or Discord credentials.

On a fresh Debian 13 container install `elixir erlang-dev build-essential ca-certificates curl caddy openssl` and create a regular user with `useradd -m -s /bin/bash intercord`. Copy `mix.exs`, `mix.lock`, `config`, `services/elixir`, `packages/protocol` and `deploy` to /home/intercord with that user as owner, preserving the directory structure.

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

## Browse in Vesktop

Copy only Caddy's public `root.crt` from the path above over a trusted connection. Keep it outside the repository. From the Intercord root run the following with a dedicated Vencord checkout and the container's IPv4 address.

```sh
node tools/stage-lab.mjs /path/to/Vencord 192.0.2.42 /path/to/root.crt
cd /path/to/Vencord
pnpm build --standalone --dev
```

Staging overwrites the Intercord plugin files in the target checkout. The desktop plugin uses the supplied address and CA only for `intercord.test` and verifies that name over TLS for discovery, directory and message requests. Other domains retain the public network policy. Rebuild if the IP or CA changes. To restore the default build, copy the complete original plugin directory back, including the empty lab configuration, and rebuild.

Load the resulting `dist` directory in Vesktop and restart. Enable Intercord, open **Add a server**, give it a name, enter `intercord.test/retro` and choose **Look up server**. Expect **Retro Games** and **https://intercord.test**. Choose **Add to sidebar**, click the new icon and check that **#general** shows recent messages. Switch channels, toggle the member list and press Escape to return to Discord.

## Optional shared guest for desktop testing

**Keep the lab private.** Anyone who can reach the gateway can read messages without a token. Every token holder posts as **Lab guest** and can edit or delete all guest posts. Use disposable test data. The token grants no Discord or individual user identity.

For a fresh lab, run these commands as root on the container. They create a private token file and the environment file read by the supplied systemd unit. Repeating them replaces the token and the environment file.

```sh
install -d -m 700 /etc/intercord
(
  set -e
  umask 077
  openssl rand -hex 32 > /etc/intercord/guest.token
  printf 'INTERCORD_LAB_TOKEN=%s\n' "$(cat /etc/intercord/guest.token)" > /etc/intercord/lab.env
)
systemctl restart intercord-gateway
```

Transfer only the raw `guest.token` to a private file on the Vesktop machine over a trusted connection. Keep it outside both checkouts. From the Intercord root, stage again with the local file path as the fourth argument.

```sh
node tools/stage-lab.mjs /path/to/Vencord 192.0.2.42 /path/to/root.crt /private/guest.token
cd /path/to/Vencord
pnpm build --standalone --dev
```

The build records the file path. The desktop process reads the token at startup. Fully restart Vesktop after changing the file. Open **#general**, send a test message, reply to it, edit it and delete it. **#announcements** stays read-only. A missing or malformed client token leaves the plugin read-only. A mismatched token causes writes to fail.

The gateway enables guest storage only outside tests with a `.test` origin and an `INTERCORD_LAB_TOKEN` of 32–128 ASCII letters, digits, underscores or hyphens. The default file is `~/.intercord/retro.dets` under the service account. Set `INTERCORD_LAB_PATH` in `lab.env` to override it. To disable guest access, remove the token setting and restart the gateway. This hides persisted guest history and leaves the file on disk.

Vencord Web cannot use the lab route, custom CA or guest token. See [web access](../apps/vencord/README.md#desktop-and-web-access) for single-host read-only builds.

## Configure Retro Games roles

The gateway loads roles at startup. The built-in roster has five roles in ascending order, @everyone, Guest, Member, Moderator and Owner. Every member implicitly has @everyone. An operator can add roles, change role definitions, assign multiple roles and override channel permissions. The shared guest has no role administration endpoint.

To try the [example policy](retro-roles.example.json), put the file at a path readable by the service account, such as `/home/intercord/deploy/retro-roles.example.json`. Add the following line to the systemd environment file `/etc/intercord/lab.env`, preserving the token line.

```sh
INTERCORD_RETRO_ROLES_PATH=/home/intercord/deploy/retro-roles.example.json
```

Restart `intercord-gateway`. The example gives kitkat a gold Speedrunner role while keeping them in the Member group. It makes #high-scores read-only for the guest and removes #collections from public access. Remove the environment setting and restart to restore defaults. Invalid configurations stop startup. Check `journalctl -u intercord-gateway` if the service fails to start.

Each role definition replaces the role with the same ID. Use a unique position from 0 through 249, reserving 0 for `everyone`. Each listed member's assignment array and each listed channel's overwrite array replace their defaults. Omitted entries keep their defaults. The highest colored role sets the display color. The highest role with `hoist` enabled determines the member group.

Permission masks are unsigned decimal strings using [Discord permission bits](https://docs.discord.com/developers/topics/permissions). View Channel is `1024`, Send Messages is `2048` and Read Message History is `65536`. A public reader needs View and History. A guest write also requires the guest token and all three bits on a public text channel. Channel overwrites apply first to @everyone, then to assigned roles together, then to the member. Within each tier, allows win over denies from other entries. Hidden history has no private member access path in this sample.
