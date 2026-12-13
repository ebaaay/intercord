# Offline sign-in fixtures

This package tests browser consent, a simulated Discord OAuth exchange and an in-process native handoff. It does not sign anyone in, join a community or issue a host session. There is no public login service.

## Run the fixtures

Use Node.js 24 or newer with this package's [locked dependency](package-lock.json) already installed. From the repository root:

```sh
cd services/identity
node --test test/*.test.mjs
```

This runs the same tests as `npm test` in this directory. The root test command runs the Vencord suite instead. No account, credentials, environment file or running gateway is needed.

The [handler](src/browserLogin.mjs) is disabled by default and never starts a server. The [HTTP tests](test/browserLogin.test.mjs) set `mode: "fixture"` and listen on a temporary port at `127.0.0.1`. **Do not serve the fixture or follow the approval redirect.** It names Discord's real authorization endpoint. The tests inspect the redirect and simulate the callback locally.

## Change the sign-in domain

The [example configuration](../../.env.example) has one sign-in setting. Pass `env: { INTERCORD_OAUTH_ORIGIN: "https://login.example" }` to `createBrowserLogin` alongside `mode: "fixture"` and the existing synthetic dependencies. Use a lowercase HTTPS domain with no credentials, port, trailing slash, path, query or fragment. The fixture does not load `.env`, read `process.env` or start a listener.

Each handler keeps the origin it received at construction. It checks `Host` and the consent form’s `Origin` against that setting and appends `/oauth/discord/callback` for both authorization and token exchange. Do not supply a separate `redirectUri`. Changing the sign-in origin does not change the community’s operator origin.

To switch domains, change only `INTERCORD_OAUTH_ORIGIN` and construct a new handler. For example, `https://signin.second.example` yields `https://signin.second.example/oauth/discord/callback`. In a future live deployment the new callback must also be registered with Discord. This setting does not configure DNS, TLS or Discord.

Run `node --test --test-name-pattern="OAuth origin" test/browserLogin.test.mjs` from `services/identity` to exercise both domains over loopback without contacting Discord.

## What the person sees

1. **Review the sign-in test** (`GET /consent`) explains that this is a simulation. It shows the configured community name, discovery domain, operator origin and community ID. The two-minute limit starts here, not on approval.
2. Both buttons submit a one-use form to `POST /consent`. **Cancel** ends the attempt at `/cancelled` without calling the provider. **Continue test** returns a redirect requesting only `identify`.
3. A matching callback goes to `/complete` on success or `/failed` on denial or exchange failure. Success reads **Test complete. No account was signed in.** These are static pages. Visiting one is not proof of authentication.

The [broker](src/discordBroker.mjs) passes only the approved destination and synthetic user ID to a private test callback. The [broker tests](test/discordBroker.test.mjs) use mock responses. The HTTP suite supplies cookies directly over plain HTTP. It checks response headers, not whether a browser accepts or returns a secure cookie.

## Offline native handoff

Run `node --test test/nativeHandoff.test.mjs` from `services/identity`. The [tests](test/nativeHandoff.test.mjs) start two requests for the same community. The second broker finishes first, but each caller receives only its own synthetic user ID (`202` or `303`). Redeeming the same result again returns `undefined`.

These tests call the [handoff](src/nativeHandoff.mjs) directly, without an HTTP handler or a desktop client.

1. `begin(owner, approved, challenge)` binds a local owner object to the approved operator origin, community ID and an S256 challenge. Use a fresh verifier, separate from the broker's PKCE verifier for Discord.
2. Give the request's `publish` callback to one mock broker attempt only. Never install it on the shared HTTP handler. The destination alone cannot identify the request.
3. After publication, the first `redeem(owner, requestId, verifier)` with the matching owner and request ID consumes the attempt, even if the verifier is wrong. Verification must succeed before the two-minute deadline set by `begin`. The trusted caller receives only `{ destination, subject }`, not a signed host assertion.

Starting over with the same owner replaces the previous request. The caller must cancel on logout or any account or destination change, even if the user switches back.

**Loopback check.** Run `node --test --test-name-pattern="native handoff" test/browserLogin.test.mjs` from the same directory. The [tests](test/browserLogin.test.mjs) pair each native request with a separate HTTP handler and simulate Discord's replies. When two requests for one community finish in reverse order, each caller can redeem only its own result, once. If the native request expires or is canceled during profile lookup, the callback redirects to `/failed` even while browser consent is valid. This does not test shared routing, a real browser, TLS or desktop delivery.

## Gates before public sign-in

- **Browser and proxy.** Register the exact HTTPS callback before a live test. Never derive it from request headers. Trust forwarding metadata only from the configured proxy. Verify the expected host, origin and full redirect flow over TLS. Confirm a real browser enforces `__Host-`, `Secure`, `HttpOnly`, `Path=/` and `SameSite=Lax`.
- **Privacy.** Verify that application, proxy and tracing logs omit callback queries, redirect `Location` headers, cookies, authorization headers, request bodies and provider responses. Replace simulation copy with an accurate disclosure of who receives which data.
- **Desktop handoff.** Bind the real browser flow to the initiating desktop request. Verify cancellation, replacement and expiry across processes. Never forward Discord credentials to the host.
- **Host access.** Verify a short-lived, single-use assertion signed by the pinned issuer for the exact operator and community. Establish the host-local member independently before resuming a session. Keep [membership and host admission](../../docs/host-membership-increment.md) separate and run the [sign-in checks](../../docs/discord-backend.md#acceptance-tests-before-inviting-users).
