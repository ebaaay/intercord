# Intercord ID: Discord sign-in candidate

This is a separate, single-destination ID service. It is not the [private operator canary](private-staging.md), a community host, or the [offline pairing fixture](README.md). Nothing starts on import. **Do not route staging or public traffic to this candidate.** A simulated OAuth pass does not verify the live provider, an external browser, desktop delivery, or the edge.

## What signing in does

1. The native app starts an attempt for a pinned operator, community and intent. It keeps the request ID and verifier private. Open only the issuer’s fixed `/pair` page in the system browser. The one-use code stays out of URLs.
2. The page names the community, domain and operator before the person chooses **Continue to Discord**. The [Discord authorization flow](https://docs.discord.com/developers/topics/oauth2) requests only `identify`, using S256 and an exact callback at the issuer origin plus `/oauth/discord/callback`. The [provider endpoints](https://discord.com/.well-known/oauth-authorization-server) are fixed. No discovery override, client secret, alternate provider or guest flow is supported.
3. A valid browser-bound callback is consumed before the exchange. The service calls [Get Current User](https://docs.discord.com/developers/resources/user#get-current-user) once. It does not persist or refresh provider tokens. It keeps the immutable ID and a username for this browser session only. The username is shown for account confirmation; the community does not receive it. The immutable Discord user snowflake is the canonical public identity.
4. Enter the one-use code from **your own app**. The browser shows who is signing in, to which community and for what purpose. Approval allows a single native redemption. A join-capable sign-in still requires separate confirmation in the app. A resume-only sign-in cannot authorize joining.
5. The host must verify the signed proof, issuer, audience, community, intent and expiry, and consume the proof ID once before issuing any session. The signed claims carry the canonical positive uint64 decimal Discord user ID as `discord_id` and the community-local membership key as `sub`. The host binds `discord_id` one-to-one within its scope and never authorizes from the public ID alone. The `m_...` membership key remains host-local and is not a second account. It is stable only with the same issuer, operator, community, account and member key.

The native attempt expires 120 seconds after it starts. The browser sign-in attempt lasts at most 120 seconds. After OAuth the signed-in browser session lasts at most another 120 seconds, bounded by the provider grant. Signing out there cancels its pending approvals, including approved but unredeemed attempts. It does **not** log out of Discord or invalidate already issued proofs or host sessions. Proofs last at most 60 seconds. Sessions are in memory: use one process, not a load-balanced pool. Restarting invalidates outstanding browser and native state.

## Verify offline

Use Node 24 with the locked identity dependency installed. From `services/identity`:

```sh
node --permission --no-addons --allow-fs-read=. --test-isolation=none --test test/*.test.mjs
node --test fixtures/issuer/checkStartup.mjs
```

The first command includes [two-account TLS tests](test/discordIdentity.test.mjs) with fresh disposable keys, an HTTP cookie jar and a local-only [provider double](test/productPeer.mjs). The second is an opt-in Linux process test. Run it in a disposable writable checkout as a non-root user with no supplementary groups. It checks the actual CLI, pinned TLS, silent startup, signed-out page and unsafe startup rejection. It does not initiate OAuth or use real accounts. Neither command needs a real domain, Discord application, tunnel, account or operator key.

## Private startup contract

The only process entry is [startIdentity.mjs](src/startIdentity.mjs) with arguments `--serve` and an absolute credential directory path. A trusted launcher must use a pinned Linux Node runtime, an empty environment, no additional Node options, no IPC and a dedicated non-root UID/GID without supplementary groups. Supply an owner-only directory (0500) via a canonical path under a trusted parent. Inputs must be regular owner-only files (0400), no links:

- `identity.json`: one compact JSON object followed by a newline. Exact keys: `mode` (must be `provider`), `issuer`, `origin`, `domain`, `communityId`, `name`, `clientId`, `port`, `tlsSha256`, `publicKeySha256`. Match the independently reviewed desktop binding and community metadata. The issuer must differ from both operator and discovery host. Use canonical HTTPS origins without paths or ports, a bare discovery hostname, a lowercase UUID, a decimal Discord client ID string, and a local port from 1024 to 65535. Pin lowercase hex SHA-256 of the DER leaf and raw 32-byte Ed25519 public key respectively.
- `cert.pem` and `key.pem`: exact issuer DNS SAN, current TLS leaf and matching private key. The service listens only on IPv4 loopback using TLS 1.3, HTTP/1.1 and the pinned issuer SNI and Host. Forwarding headers never establish identity. The separate, reviewed ingress must authenticate the origin.
- `signing-key`, `member-key`, `session-key`: independent, cryptographically random 32-byte raw files. Keep the Ed25519 signing seed, stable member derivation key and browser session key only at ID. Pin the public signing key separately at the gateway. Changing the member key or scope changes member IDs.

Only the production source and its locked dependency belong in this process. Never package a fixture, test actor, Discord client secret or canary launcher. The code has no access logger. Before any routing, independently review both app and edge redaction, cache controls and request limits. Suppress query strings, redirect locations, cookies, authorization fields and bodies everywhere: the provider callback necessarily contains a one-use code and state. Do not retain them in logs, traces, screenshots or crash reports. Confirm the real application permits this exact S256 exchange and redirect, and validate the intended browser and native clients separately. Do not weaken Access or reuse the private operator path to conduct that check.
