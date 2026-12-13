# Private sign-in listener (not deployed)

[`startPrivateStaging`](src/privateStaging.mjs) owns one HTTPS listener for the [private canary](discord-staging.md#private-operator-https-boundary-not-mounted). Nothing starts on import. It does not read files or the environment, acquire keys, start an operator or configure ingress. **Never publish a fixture or follow a test redirect.**

## Trusted supervisor contract

Provide exactly these settings. Do not derive them from a browser or forwarding headers.

- `mode: "private-discord-staging"`, `clientId`, `loginOrigin`, `destination`, `fetch`: the canary's pinned settings and explicit provider transport. Use the configured sign-in origin, not the destination's operator origin. There is no client-secret input.
- `localAddress`, `connectorAddresses`: one private IPv4 bind address and one to sixteen distinct private source pins as required by the canary. Specify `port` explicitly. Port zero is only for isolated loopback tests on `127.0.0.1`.
- `cert`, `key`: in-memory PEM buffers (each at most 64 KiB). The leaf must have a matching DNS SAN without wildcards and be valid for the entire lease. Provision trust separately; callers must protect and release the buffers.
- `access`: a trusted snapshot source. Its synchronous `lease()` returns `{ expiresAtMs, fresh }` for exactly one generation. The deadline uses Node's `performance.now()` in milliseconds and is at most an hour away. `fresh()` must check generation and clocks. `accepts(headersDistinct)` must run the [pinned assertion check](access-verifier.md) for that generation. Only literal `true` is affirmative. A denied request alone does not retire a healthy instance.
- `signal`: the supervisor's AbortSignal. **Abort immediately** on key refresh or failure, clock failure, policy or account change, disconnect, controller termination or shutdown. Set a separate deadline for operator approval. A monotonic deadline, independent 250 ms health check and synchronous checks through final redemption are additional safeguards. Start a new instance for a new generation.
- `bindNative(native, stopSignal)`: synchronously attach the trusted private checker once; return nothing. Require separate explicit approval. Use the same monotonic time base and honor cancellation through final output close. A queued success byte or browser result page alone is not successful completion. Do not expose the native capability, IDs or verifier over HTTP.

Await startup. Only after the socket is listening, the checker is bound and the lease is rechecked does it resolve to frozen `{ port, close, closed }`. Any startup failure rejects with `Private staging unavailable`. Calling `close()` cancels pending work, aborts the checker's signal, destroys connections and returns the same `closed` promise on every call. Its result is only `closed`, `aborted`, `expired` or `unavailable`, never a login result.

## Compatibility gate

Before use, verify **every** connector supports TLS 1.3 with the trusted chain, exact SNI on fresh and resumed connections, unchanged Host, HTTP/1.1, the pinned peer address and Access on all routes. There is no TLS 1.2 fallback. Keep ingress closed if any check fails. No status, native or administrative route exists. Keep secrets, callback queries, assertions, headers, bodies and provider data out of logs and traces.

The server caps connections at 32, accepts one request per connection, limits headers to 32 KiB and 128 fields, and drops Expect, upgrade and CONNECT requests. The handshake and header limits are five seconds each, request input ten seconds and socket inactivity 25 seconds. The canary retains its existing form, provider and approval deadlines.

Run `node --test test/privateStaging.test.mjs` from `services/identity` with the [fixture prerequisites](README.md#run-the-fixtures). The tests generate a disposable CA, certificate and signed assertions, verify real loopback TLS and inject a synthetic provider. They do not prove live Access policy, connector compatibility, Discord acceptance, a real browser or cross-process delivery. The [public sign-in gates](README.md#gates-before-public-sign-in) still apply.
