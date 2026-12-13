# Browser sign-in fixture

This package tests consent and a simulated Discord OAuth exchange. It does not sign anyone in, join a community or issue a host session. There is no public login service.

## Run the fixture

Use Node.js 24 or newer with this package's [locked dependency](package-lock.json) already installed. From the repository root:

```sh
cd services/identity
node --test test/*.test.mjs
```

This runs the same tests as `npm test` in this directory. The root test command runs the Vencord suite instead. No account, credentials, environment file or running gateway is needed.

The [handler](src/browserLogin.mjs) is disabled by default and never starts a server. The [HTTP tests](test/browserLogin.test.mjs) set `mode: "fixture"` and listen on a temporary port at `127.0.0.1`. **Do not serve the fixture or follow the approval redirect.** It names Discord's real authorization endpoint. The tests inspect the redirect and simulate the callback locally.

## What the person sees

1. **Review the sign-in test** (`GET /consent`) explains that this is a simulation. It shows the configured community name, discovery domain, operator origin and community ID. The two-minute limit starts here, not on approval.
2. Both buttons submit a one-use form to `POST /consent`. **Cancel** ends the attempt at `/cancelled` without calling the provider. **Continue test** returns a redirect requesting only `identify`.
3. A matching callback goes to `/complete` on success or `/failed` on denial or exchange failure. Success reads **Test complete. No account was signed in.** These are static pages. Visiting one is not proof of authentication.

The [broker](src/discordBroker.mjs) passes only the approved destination and synthetic user ID to a private test callback. The [broker tests](test/discordBroker.test.mjs) use mock responses. The HTTP suite supplies cookies directly over plain HTTP. It checks response headers, not whether a browser accepts or returns a secure cookie.

## Gates before public sign-in

- **Browser and proxy.** Set the exact registered HTTPS callback in server configuration, never from request headers. The fixture's `https://login.example/oauth/discord/callback` is a placeholder. Trust forwarding metadata only from the configured proxy. Verify the expected host, origin and full redirect flow over TLS. Confirm a real browser enforces `__Host-`, `Secure`, `HttpOnly`, `Path=/` and `SameSite=Lax`.
- **Privacy.** Verify that application, proxy and tracing logs omit callback queries, redirect `Location` headers, cookies, authorization headers, request bodies and provider responses. Replace simulation copy with an accurate disclosure of who receives which data.
- **Desktop handoff.** Two requests can name the same community. Bind each result to its initiating desktop request, approved operator and community ID. Require a short-lived, single-use exchange with proof from that client. Reject canceled, replaced or expired attempts. Never forward Discord credentials to the host. Keep [membership and host admission](../../docs/host-membership-increment.md) separate and run the [sign-in checks](../../docs/discord-backend.md#acceptance-tests-before-inviting-users).
