# Private staging launcher (not deployed)

[`launchPrivateStaging`](src/privateStagingLauncher.mjs) composes the [Access key source](access-key-source.md), [HTTPS listener](private-staging.md) and [one-shot controller](stage-controller.md) for a trusted local supervisor. Importing it does nothing. There is no CLI, environment lookup, file loader, process launch, command parser or default transport. Startup rejects with `Private staging unavailable` on missing, extra or invalid configuration.

## Readiness does not open the hostname

Await the launcher with exactly these own data fields:

- `mode: "readiness"`, `loginOrigin`: the configured canonical HTTPS origin (the value of `INTERCORD_OAUTH_ORIGIN`), not a request header. Changing domains also requires new trusted TLS material and Discord callback registration.
- `cert`, `key`: PEM buffers of at most 64 KiB each. `certSha256` is the independently approved leaf DER SHA-256 digest, 64 lowercase hex characters without separators. Never derive the pin from an untrusted file at launch. The launcher checks that pin, the exact DNS SAN, validity and TLS 1.3 context including key match. The caller still owns and must protect and release its original buffers.
- `issuer`, `audience`, `fetchKeys`: the pinned Access team, application AUD and a dedicated TLS-verifying transport. The only request is the [bounded signing-key GET](access-key-source.md). `signal` is the supervisor's required `AbortSignal`.

The frozen result is **only** `{ ready: true }`. It means the TLS material and first key lease passed preflight, then the source was disposed. No listening socket, native binding, pairing route or Discord transport exists in this mode. It does not prove connector trust, Access policy, reachability or browser sign-in.

## One explicit operator check

Use `mode: "operator-check"` instead, keeping the other preflight fields and supplying all of the following:

- `clientId` (public), `destination: { origin, communityId, name, domain }`, `localAddress`, `connectorAddresses` and `port`: trusted [listener settings](private-staging.md). Use an unprivileged port (1024 to 65535); zero is only for an isolated loopback test. The operator origin is distinct from the sign-in setting.
- `fetchDiscord`: a separate trusted transport restricted to the [two staged Discord requests](discord-staging.md). No client secret, redirect override or fallback. Enforce certificate and hostname validation, no redirects, cancellation and exact egress destinations for both transports.
- `input` and `output`: fresh, separate one-way Node byte streams on exclusive inherited local pipes. No TTY, standard descriptors, duplex sockets, files, queued data or reuse. On transfer, both streams are consumed even on startup failure. The caller must close any resources rejected before transfer.

Await startup before offering **Approve**. The frozen `{ port, completed }` exposes no native capability or status route. Follow the [private console protocol](stage-controller.md): show the pinned target, wait for the tester to sign in through Access, require explicit local approval, then require the separate browser consent. A command before startup completes aborts the launch. Approval must arrive within 60 seconds of binding. There is one two-minute attempt and a one-second final write bound.

A successful check requires an intact handle and passing byte on the private channel, `await completed === true` after listener shutdown **and** a clean worker exit. Treat rejection, disconnect, missing output and all other results as failure. Never infer success from an HTTP response or a queued byte. The check creates no host session or desktop login.

One launch gets one fresh lease with more than 181 seconds left. No hot reload or refresh in place. The listener monitors expiry even when idle; observed clock reversal or wall/monotonic drift above two seconds retires the source. Abort the supervisor signal on shutdown, disconnect, policy, credential, key, account or destination change. Wait for completion before restarting with new pins and pipes.

## Still required outside this module

A separately reviewed service must run without root or extra capabilities, load only pinned service-owned configuration and credentials from protected descriptors, and verify pipe type, direction, peer provenance and exclusive ownership. JavaScript stream checks cannot establish OS provenance. Keep untrusted processes, shell arguments, shared consoles and network input out of this channel. Disable sensitive logging, crash dumps and tracing. Enforce firewall and connector pins and verify every [TLS and Access deployment gate](private-staging.md#compatibility-gate) before enabling ingress.

From `services/identity` with the [locked dependency](README.md#run-the-fixtures), run `node --test test/privateStagingLauncher.test.mjs`. The [tests](test/privateStagingLauncher.test.mjs) use a disposable CA, signed synthetic assertions, in-memory streams and mocked transports over verified loopback TLS. They do not test OS pipe ownership, a live connector, real credentials, browser behavior or provider acceptance.
