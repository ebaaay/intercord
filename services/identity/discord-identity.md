# Intercord ID: Discord sign-in candidate

This is a separate ID service. One process serves one community or a [short reviewed list](#serve-several-communities). It is not the [private operator canary](private-staging.md), a community host, or the [offline pairing fixture](README.md). Nothing starts on import. **Do not route staging or public traffic to this candidate.** A simulated OAuth pass does not verify the live provider, an external browser, desktop delivery, or the edge.

## What signing in does

1. The native app starts an attempt for a pinned operator, community and intent. It keeps the request ID and verifier private. Open only the issuer’s fixed `/pair` page in the system browser. The one-use code stays out of URLs.
2. The person enters the one-use code from **their own app**. The page then names the community, domain and operator before the person chooses **Continue to Discord**. The [Discord authorization flow](https://docs.discord.com/developers/topics/oauth2) requests only `identify`, using S256 and an exact callback at the issuer origin plus `/oauth/discord/callback`. The [provider endpoints](https://discord.com/.well-known/oauth-authorization-server) are fixed. No discovery override, client secret, alternate provider or guest flow is supported.
3. A valid browser-bound callback is consumed before the exchange. The service calls [Get Current User](https://docs.discord.com/developers/resources/user#get-current-user) once. It does not persist or refresh provider tokens, and then [revokes them](#provider-token-revocation). It keeps the immutable ID, the username and the [profile](#profile-statement) for this browser session only. The username is shown for account confirmation. The community receives a name or picture only as described there. The immutable Discord user snowflake is the canonical public identity.
4. The person confirms the code. The browser shows who is signing in, to which community and for what purpose. Approval allows a single native redemption. A join-capable sign-in still requires separate confirmation in the app. A resume-only sign-in cannot authorize joining.
5. The host must verify the signed proof, issuer, audience, community, intent and expiry, and consume the proof ID once before issuing any session. The current canonical `icp2` proof carries the canonical positive uint64 decimal Discord user ID as `discord_id` and the community-local membership key as `sub`. The host binds `discord_id` one-to-one within its scope and never authorizes from the public ID alone. The `m_...` membership key remains host-local and is not a second account. It is stable only with the same issuer, operator, community, account and member key.

The native attempt expires 120 seconds after it starts. The browser sign-in attempt lasts at most 120 seconds. After OAuth the signed-in browser session lasts at most another 120 seconds, bounded by the provider grant. Signing out there cancels its pending approvals, including approved but unredeemed attempts. It does **not** log out of Discord or invalidate already issued proofs or host sessions. Proofs last at most 60 seconds. Sessions are in memory: use one process, not a load-balanced pool. Restarting invalidates outstanding browser and native state.

## Provider token revocation

The service needs Discord's tokens for one profile read, but Discord keeps them valid for days. After every code exchange that returns a token, it sends one of them to Discord's [revocation endpoint](https://docs.discord.com/developers/topics/oauth2#authorization-code-grant-token-revocation-example). This happens after a successful sign-in, a refused grant or profile, a sign-out, a closed browser and a shutdown.

- **What is sent.** `token`, `token_type_hint` and `client_id`, with no secret. Discord's [server metadata](https://discord.com/.well-known/oauth-authorization-server) lists `none` in `revocation_endpoint_auth_methods_supported`. One request is enough, because revoking either token ends both.
- **Limits.** Sign-in never waits for it. At most 64 revocations run at once, and each attempt has four seconds. A lost connection, a timeout or a 5xx answer gets a second attempt after one second. Any other refusal is final, because Discord [blocks an address](https://docs.discord.com/developers/topics/rate-limits#invalid-request-limit-aka-cloudflare-bans) that collects 10,000 answers of 401, 403 or 429 in ten minutes. After a 429, the service sends no revocation until `Retry-After` has passed, but for at most one hour, or for 60 seconds without that header. Tokens that arrive in that time are skipped and counted as failed.
- **Leaving early.** If the browser leaves while Discord is still answering the exchange, the service waits for that answer in the background, up to the usual ten seconds and for at most 32 exchanges. Shutdown allows two seconds in total, then stops.
- **What an operator sees.** A running service prints nothing until a revocation fails or a token may have been missed. It then writes running totals to standard error, at most once a minute. A clean stop always leaves the final totals as the last line, also when everything succeeded or nobody signed in: `intercord-id: Discord token revocations since start: 2 failed, 1 unknown, 5 succeeded`. The line never contains a token, member, community or error text. Closing standard error loses the totals but does not stop the service.
  - *Failed* means the service had a token and Discord did not confirm its revocation. That grant may stay valid until it expires or the person removes the app in Discord. If every revocation fails, check outbound access to `discord.com` and the **Public Client** setting.
  - *Unknown* means an exchange ended without a usable token or a refusal, so Discord may have issued one that nobody can revoke. The answer was lost, cut off, late, over 64 KiB, not status 200 or not JSON, or it belonged to a browser that left beyond the limits above. A 4xx answer is a refusal and is not counted. An outage also raises this total, even for requests that never reached Discord.

**Use a separate Discord application for this service.** Discord's [Account Linking guide](https://docs.discord.com/developers/discord-social-sdk/development-guides/account-linking-with-discord#revoking-access-tokens) says that revoking any valid token immediately ends *all* of the application's tokens for that user. Nothing else that relies on user tokens may share the application, including the [private staging broker](discord-staging.md). For the same reason, if one person signs in twice at the same moment, the first revocation may end the second grant before its profile read. That second sign-in fails and can be retried.

**Limits.** The same guide requires **Public Client** for its own revocation without a secret, so enable that setting on the application's OAuth2 page. No page shows this endpoint accepting `client_id` alone, but Discord did so for all six sign-ins of a supervised test on 2026-12-27. That is no promise that it stays this way. If the process is killed, tokens in use at that moment are neither revoked nor counted.

## Serve several communities

One process can serve up to 16 destinations. A destination is an operator origin plus a community ID. The project runs this service. Operators never run it and never receive a Discord token or credential.

`/pair` first asks for the one-time code from the app, also with one destination. Opening the page sets no cookie and the service keeps nothing for it, so visitors without a code take no room from people who sign in. The code chooses the destination, and the page names that community, domain, operator and community ID before the person can continue to Discord. After Discord, the page asks the person to review and approve that same community. Both pages say that a code was already entered in this browser and how to stop if someone else entered it. `/pair` never lists the configured communities.

- **Unknown destination.** `/v1/native/attempts` returns `403` with the same body as for a well-formed request with an invalid origin or community ID. Invalid JSON and duplicate keys get `400`. Without a live code for a listed destination, a browser cannot start Discord sign-in.
- **Crossed destinations.** A code, browser session, approval, OAuth state or verifier from one destination is refused for any other. To use another community, sign out first, or enter its code before Discord returns. Entering another code ends the earlier sign-in. After Discord, a crossed code gets only `Sign-in unavailable.`, and the signed-in page says to sign out first.
- **Proofs.** Each names one `aud` and `community_id`. The host must refuse any other, and the gateway does.
- **Limits.** Each destination has room for 64 native attempts and 64 signed-in browser sessions, so a full one does not use the others' share. The whole service holds at most 1,024 of each. Before Discord, a browser session belongs to one live code. Eight browsers can use the same code, and the next one replaces the oldest. The 64-connection limit is shared by all destinations. The service has no per-client rate limit, so the ingress must provide one.
- **Discord's request allowance.** Discord limits this service as a whole, so all destinations share one allowance, and heavy use of one can slow or stop sign-in for the others. One pairing code allows five returns from Discord, including cancelled ones. After that, or once the code is used, cancelled or expired, a sign-in started with it is refused before the service contacts Discord. Someone can still request new codes, so this cap does not replace the ingress limit.

### Member IDs

The `m_...` ID is an HMAC, under the issuer's `member-key`, of the issuer, origin, community ID and Discord user ID. Each destination therefore gets a different ID, and without that key an operator cannot tell that two of them belong to one person. **This does not hide the person.** The proof also gives each host the Discord user ID, which is the public identity and is the same everywhere.

Adding, removing or reordering destinations does not change any ID. Changing the `issuer`, `member-key`, or a destination's `origin` or `communityId` does, and it locks out that destination's members. A [test](test/identityDestinations.test.mjs) pins IDs recorded from the single-destination version.

## Versioned identity wire formats

The canonical issuer emits `icp2` proofs. A gateway during the migration
window accepts both `icp2` and the legacy `icp1` proof and emits the matching
offer version. Legacy proofs and offers retain their pre-canonical semantics:
they do not carry a canonical Discord ID and the gateway must never invent one.
New proofs and offers carry and verify the canonical Discord ID.

| Format | Exact layout | Signature/MAC domain | Semantics |
| --- | --- | --- | --- |
| `icp1` | Ordered JSON claims `iss, aud, community_id, sub, jti, iat, exp, intent` | Ed25519 over `icp1.<payload>` | Legacy; no `discord_id`; unbound legacy admission |
| `icp2` | Ordered JSON claims `iss, aud, community_id, discord_id, sub, jti, iat, exp, intent` | Ed25519 over `icp2.<payload>` | Canonical; requires a positive uint64 decimal `discord_id` |
| `ica1` | Exact JSON array `[member, jti, issued, expires, revision]` | HMAC-SHA256 domain `ica1.` | Legacy; five elements; no canonical ID |
| `ica2` | Exact JSON array `[member, discord_id, jti, issued, expires, revision]` | HMAC-SHA256 domain `ica2.` | Canonical; six elements; carries the verified ID |

The claim order, array length and order, compact JSON encoding, unpadded
base64url encoding and domain prefix are all part of the wire contract. A
verifier must reject extra, missing, reordered or cross-version fields instead
of normalizing them. `m_...` remains a host-local membership/session key; the
public Discord snowflake and Discord-shaped host wire semantics are unchanged.

The worker preserves that version boundary. An `icp2` proof produces a
command with `discord_id` and the replay digest
`SHA256([op, 0, "icp2", 0, jti])`. An `icp1` proof omits `discord_id` and keeps
the original digest `SHA256([op, 0, jti])`. An absent `discord_id` selects the
legacy `recover`/`admit` paths; a present value must be a canonical positive
uint64 decimal string, and explicit `null` or malformed values are rejected
before dispatch. Legacy commands never invent or clear a mapping, and an
existing canonical mapping is preserved. The selected version and digest stay
fixed across retries rather than downgrading.

## Profile statement

An app that can carry a display name, user name and picture sends the header
`Intercord-Profile: 1` with `/v1/native/attempts`. If at least one of the three
can be passed on, the consent page lists what the community receives, and
`/v1/native/redeem` answers with one more field, `profile`. If none can, and
without the header, the page and the answer are unchanged. An older service
ignores the header.

The service keeps the display name and picture ID of a sign-in only if the app
whose code was entered before Discord asked for them. A later app that asks
within the same browser session, after one that did not, gets no profile. Sign
out of Intercord ID first to get one.

A user name that the pages cannot show ends the sign-in, because the consent
page must say which Discord account is used. An unusable display name or
picture ID is only left out.

The app hands it to the host in the `Intercord-Profile` header of resume and
join, beside the proof or the offer made from it. The gateway takes it only with
a valid signature and the same origin, community, account, member and `jti`.
Anything else is ignored, and the sign-in goes on.

`profile` is `ipr1.<payload>.<signature>`, encoded and signed like a proof, with
the ordered claims `iss, aud, community_id, discord_id, sub, jti, username,
global_name, avatar`. It counts only together with the proof that has the same
`jti`, so it needs no times of its own. The proof itself does not change.

| Claim | Value, or `null` if Discord's does not fit |
| --- | --- |
| `username` | 2 to 32 of `a-z`, `0-9`, `_` and `.` |
| `global_name` | The display name: 1 to 32 characters, no control, direction or line break characters, and not invisible as a whole |
| `avatar` | The ID of the picture, `[a_]` and 32 lower-case hex digits. Never an address or a file |

The Discord user ID alone decides who somebody is. The names are not unique
proof of anything, and whoever shows them must treat them as untrusted text.
Discord's tokens stay in this service.

## Atomic rollout, rollback and retirement

Treat this as an atomic migration, not an in-place format change:

1. Deploy updated clients and gateways that dual-read both proof and offer
   versions. Do not deploy the `icp2` issuer yet. Old consumers must fail
   closed when they receive a version they do not understand; they must never
   silently fall back to legacy semantics.
2. Upgrade the worker and gateway together as a private pair. Older workers
   use strict unknown-field decoding and reject `discord_id`; a new gateway
   emitting canonical commands must not be paired with an older worker. The
   new worker still accepts legacy commands that omit the field.
3. Only after every gateway and supported client accepts the versioned handoff,
   deploy the issuer that emits `icp2`. This leaves legacy `icp1` clients and
   pre-upgrade `ica1` offers working until they are upgraded or retired.

To roll back safely while the dual-read window is open, switch the issuer back
to the explicitly selected bound `icp1` emission mode when the deployed pair
supports PR-165-era claims. Use unbound `icp1` only when rolling back to a
pre-#165 pair. Do not remove persisted `discord_id` mappings
or the unique partial index, and do not deploy a pre-canonical (pre-#165) worker
that cannot read rows containing `discord_id`. Keep the legacy worker paths while
legacy gateways can omit the field. A proof or offer already issued in the new
version fails closed at an old consumer rather than being downgraded.

Dual-read is a migration window with an owner and a deadline, not a permanent
format. Before retiring `icp1`/`ica1` readers, inventory all issuers, gateways
and clients and confirm that there are no legacy emitters and no live legacy
proofs or offers. Drain at least the maximum proof and offer lifetime (120
seconds); operationally allow at least one full release train (24 hours) to
cover rollout skew and delayed retries. Then update the worker and gateway
atomically in a controlled release before removing the legacy readers. Never
drop persisted canonical mappings.

## Verify offline

Use Node 24 with the locked identity dependency installed. From `services/identity`:

```sh
node --permission --no-addons --allow-fs-read=. --test-isolation=none --test test/*.test.mjs
node --test fixtures/issuer/checkStartup.mjs fixtures/issuer/checkOutput.mjs
```

The first command includes [two-account TLS tests](test/discordIdentity.test.mjs), [two-destination tests](test/identityDestinations.test.mjs) and [revocation tests](test/discordRevocation.test.mjs) with fresh disposable keys, an HTTP cookie jar and a local-only [provider double](test/productPeer.mjs). The second runs two Linux process tests, which CI also runs. Run them in a disposable writable checkout as a non-root user with no supplementary groups. They start the actual CLI. The first checks pinned TLS, startup without output, the totals at the end, the line for a rejected `identity.json`, signed-out page and unsafe startup rejection. The second checks the revocation totals and a closed standard error against a simulated Discord. Neither contacts Discord or uses real accounts. Neither command needs a real domain, Discord application, tunnel, account or operator key.

## Private startup contract

[deploy/identity](../../deploy/identity/README.md) has a systemd unit and a script that meet this contract.

The only process entry is [startIdentity.mjs](src/startIdentity.mjs) with arguments `--serve` and an absolute credential directory path. A trusted launcher must use a pinned Linux Node runtime, an empty environment, no additional Node options, no IPC and a dedicated non-root UID/GID without supplementary groups. Supply an owner-only directory (0500) via a canonical path under a trusted parent. Inputs must be regular owner-only files (0400), no links:

- `identity.json`: one compact JSON object followed by a newline. Exact keys: `mode` (must be `provider`), `issuer`, `origin`, `domain`, `communityId`, `name`, `clientId`, `port` or `socket`, `tlsSha256`, `publicKeySha256`, and the optional `proofFormat` (`icp1` or `icp2`). To serve several communities, replace `origin`, `domain`, `communityId` and `name` with one `destinations` array of 1 to 16 objects with exactly those four keys. Do not use both layouts. The service refuses to start if any entry is invalid, if an origin and community ID pair repeats, or if two origins share a discovery domain. Omit `proofFormat` for the canonical `icp2` default. Set it to `icp1` only during an explicitly planned rollback. This issuer's `icp1` mode emits the bound PR-165-era layout. Pre-#165 unbound proofs remain readable only from an older issuer that produced that format, and are never selected by this configuration. Match the independently reviewed desktop binding and community metadata. The issuer must differ from every operator and discovery host. Use canonical HTTPS origins without paths or ports, a bare discovery hostname, a lowercase UUID, a decimal Discord client ID string, and either a local port from 1024 to 65535 or the absolute path of a Unix socket in a folder that no group and nobody else can write to. Prefer the socket in a folder that only this service can write to: any user of the machine can take a free port and receive the sessions meant for this service. Pin lowercase hex SHA-256 of the DER leaf and raw 32-byte Ed25519 public key respectively.
- `cert.pem` and `key.pem`: exact issuer DNS SAN, current TLS leaf and matching private key. The service listens only on IPv4 loopback or its Unix socket (mode 0660) using TLS 1.3, HTTP/1.1 and the pinned issuer SNI and Host. Forwarding headers never establish identity. The separate, reviewed ingress must authenticate the origin.
- `signing-key`, `member-key`, `session-key`: independent, cryptographically random 32-byte raw files. Keep the Ed25519 signing seed, stable member derivation key and browser session key only at ID. Pin the public signing key separately at the gateway. Changing the member key or scope changes member IDs.

If `identity.json` is rejected, the service prints one line to standard error and exits with status 1. The line names the entry, counted from 1, and the field, for example `identity.json rejected: entry 3, origin`. It never contains a value. A field outside the list, or in the single-destination layout, has no entry number. A missing field is named. A repeated origin and community ID is reported as `communityId` of the later entry, and a shared discovery domain as `domain`. `keys` means an unexpected key or an entry that is not an object, `format` means the file is not compact JSON plus a newline, and `size` means it is over 20 KiB. Any other startup failure, such as unsafe file permissions, a wrong key or an expired certificate, exits with status 1 and prints nothing.

If a request finds the clock discontinuous or the certificate expired, the service drops every session and pending approval, stops listening and exits with status 1. Run it under a supervisor that restarts it on failure.

Only the production source and its locked dependency belong in this process. Never package a fixture, test actor, Discord client secret or canary launcher. The code has no access logger; it prints only the line for a rejected `identity.json` and the [revocation totals](#provider-token-revocation). Before any routing, independently review both app and edge redaction, cache controls and request limits. Suppress query strings, redirect locations, cookies, authorization fields and bodies everywhere: the provider callback necessarily contains a one-use code and state. Do not retain them in logs, traces, screenshots or crash reports. Confirm the real application permits this exact S256 exchange and redirect, and validate the intended browser and native clients separately. Do not weaken Access or reuse the private operator path to conduct that check.
