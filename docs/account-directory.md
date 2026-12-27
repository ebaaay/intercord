# Account directory for joined communities

Intercord needs a small account directory so a person can move to another PC and recover the communities they already joined. This service is an account index, not DNS and not a membership authority.

## Authorities

- The account directory authenticates the person with the existing identity provider and stores community bookmarks for that account.
- Each community host remains authoritative for membership, permissions, messages, ownership and session issuance.
- The client treats every directory record as an untrusted hint. It performs normal HTTPS discovery, checks the exact operator origin and immutable community ID, then resumes membership with that host.
- A directory entry never grants access, joins a community, or supplies a host session credential. An unreachable host stays offline and can be retried later.

## Discord identity relationship

Discord OAuth is the only user sign-in for the first release. Intercord does not create a second password, provider account or social identity. The login service resolves the immutable Discord user ID from `/users/@me` and uses it as the canonical account identity. An internal account row may hold that ID and service metadata, but it is a one-to-one profile record created as part of Discord sign-in, not an independent account that the user must register or recover separately.

The current client contract uses the Discord ID as `accountId` because it already scopes local settings and bookmarks to the signed-in Discord account. The first deployed directory should authenticate the Discord-backed session and derive the account from that session, using a route such as `/v1/me/communities` instead of trusting an arbitrary account ID in a URL. This is request authorization hygiene, not a reason to invent a second identity. A different Discord account always produces a different Intercord profile. Username, display-name and avatar changes do not change the profile because they do not change the Discord user ID.

The production compatibility contract exposes the normal Discord snowflake as the Discord-compatible wire ID because mentions, authors, references and context menus need Discord's ID semantics. That ID is public identity data, never a bearer credential. Every write still requires a host session and the host checks the member's current generation and permissions. The canonical identity handoff is `icp2`, with ordered claims `iss, aud, community_id, discord_id, sub, jti, iat, exp, intent` signed under the `icp2.` Ed25519 domain; each host binds `discord_id` one-to-one to its scoped local membership key and retains the mapping across departure. During migration the gateway dual-reads both `icp1` layouts. Pre-#165 unbound `icp1` has eight claims and no `discord_id`, while the PR-165-era bound `icp1` has the canonical nine claims under the original `icp1.` domain. The gateway never invents an ID for an unbound proof. Join offers use the matching exact layout: unbound `ica1` `[member, jti, issued, expires, revision]`, bound `ica1` `[member, discord_id, jti, issued, expires, revision]`, or canonical `ica2` `[member, discord_id, jti, issued, expires, revision]`, with separate `ica1.`/`ica2.` HMAC domains. The `m_...` key remains a host-local membership/session key, not a second account. The same Discord account therefore resumes as the same host member on another PC. The current lab still uses synthetic member and wire IDs until the production Discord identity projection is implemented. The directory only remembers where the account previously joined.

A migration must deploy dual-read clients and gateways first, upgrade the worker and gateway together as a private pair, and deploy the `icp2` issuer last. Old consumers fail closed rather than silently downgrading. To roll back while dual-read remains, switch the issuer to its bound `icp1` mode first, keep persisted `discord_id` mappings and their unique partial index, and never deploy a pre-canonical (pre-#165) worker that cannot read them. Retire dual-read only after inventorying legacy emitters and draining all legacy proofs and offers for at least 120 seconds (operationally one release train, 24 hours), then update the worker and gateway atomically before removing the legacy readers. Never drop persisted mappings. See the [identity wire contract](../services/identity/discord-identity.md) and [maintenance policy](maintaining.md).

## Stored record

An account record contains a stable account reference held by the directory and a list of bookmarks with the following fields.

```json
{
  "version": 1,
  "accountId": "123456789012345678",
  "revision": 7,
  "communities": [{
    "origin": "https://chat.example",
    "communityId": "0194ad36-298f-7b7a-aee5-a860e50fef23",
    "slug": "retro",
    "domain": "chat.example",
    "name": "Retro Games",
    "lastSeen": "2026-12-23T00:00:00Z",
    "state": "joined"
  }]
}
```

The directory never stores a community member identifier, bearer credential, invite, session, message or permission. Origin and community ID form the immutable bookmark key in the current contract. The slug is only the address spelling and may change without changing this key. A changed origin or ID creates a new bookmark and requires fresh consent until signed community migration is implemented.

## Join, leave and recovery

After a host confirms a successful join, the client idempotently upserts the verified origin, community ID and display metadata. After the host confirms departure, the client marks the bookmark left or removes it during the next successful directory write. A failed or uncertain host response does not change the bookmark.

On another PC, the client authenticates to the account directory, downloads the bookmark list, verifies each host independently, and resumes only memberships that the host still reports as active. A bookmark is never auto-joined. Host deletion, account logout and account switching clear pending directory operations and local host secrets.

The directory is a privacy-sensitive service because its records reveal a person's community list. The first persistent implementation should use an account-authenticated transport, least-privilege storage, explicit disclosure and deletion, and encrypted bookmark payloads where the account provider supports a client-held key. The service must not send its account record or bookmark list to hosts. The public Discord user snowflake remains an intentional compatibility identity on Discord-shaped host responses.

## Transport contract

The client transport uses a configured bare HTTPS origin and requests
`GET /v1/accounts/{account_id}/communities` and `PUT` to the same path. The
account identifier is URL encoded. The deployed service must derive the account
from the authenticated Discord-backed session and reject a path identifier that
does not match it before reading or writing. The path is a routing parameter,
not an authorization claim. Responses are capped at 256 KiB and must
match the strict versioned document contract. A write sends an `If-Match`
header containing the last server revision. The service returns `409` when
that revision is stale. The client reloads and merges once, keeping the newest
bookmark for each immutable origin and community ID. A leave tombstone with a
newer timestamp wins an older joined record. The transport has no host session
credential and uses account-directory authentication supplied by the client
platform.

## Bounded implementation

The first implementation slice defines the pure client contract, strict origin
and community ID validation, duplicate scope rejection, stale bookmark handling,
leave tombstones, offline entries and an injected optimistic-concurrency
transport. The Vencord account-directory implementation is published as a
separate child change. A persistent account service and its identity-provider
integration remain deployment work.
