# Discord staging broker (not mounted)

[`createStagedDiscordBroker`](src/discordBroker.mjs) is separate from the mock-only `createDiscordBroker`. No HTTP handler, router or desktop code starts it. Importing it, constructing it and preparing an approval URL make no requests. **Do not follow a test approval URL.**

A trusted caller must explicitly supply `mode: "discord-staging"`, a public `clientId`, a canonical HTTPS `loginOrigin`, an injected `fetch` function, a monotonic millisecond clock (`now`) and one synchronous private `publish` sink. Pass the configured `INTERCORD_OAUTH_ORIGIN` value as `loginOrigin`, not request headers or an environment object. The broker appends `/oauth/discord/callback`. The approved community's operator origin remains separate.

[Discord's OAuth2 token authentication methods](https://docs.discord.com/developers/topics/oauth2#shared-resources) describe `none` for an authorization code with S256 PKCE. This broker uses that exchange only. It rejects secret and redirect overrides. It never retries with Basic authentication or uses refresh tokens. The [HTTP client identifier](https://docs.discord.com/developers/reference#user-agent) identifies the staging adapter, not a bot grant.

A matching, approved callback can send a form to `POST https://discord.com/api/oauth2/token` and one bearer request to [the current user endpoint](https://docs.discord.com/developers/resources/user#get-current-user) at `GET https://discord.com/api/v10/users/@me`. Each request has a ten-second limit through the body and a 64 KiB limit on both declared and decoded size. Redirects fail. Only the approved destination and human Discord ID can reach the private sink. No host session is issued.

## Verify offline

From `services/identity` with the [fixture prerequisites](README.md#run-the-fixtures), run `node --test test/discordStaging.test.mjs`. The tests inject synthetic responses, including denial, oversized bodies and stalled requests. They do not prove provider acceptance, TLS, browser consent or delivery across processes. The [public sign-in gates](README.md#gates-before-public-sign-in) still apply. Never put Discord credentials, redirects, callback queries, form data, profiles or proof material in logs.
