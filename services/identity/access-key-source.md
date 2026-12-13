# Access signing-key refresh

[`createAccessKeySource`](src/accessKeySource.mjs) supplies a rotating [Access verifier](access-verifier.md) to a trusted staging caller. It is **not mounted**. It starts no listener or background polling and has no environment, file or default fetch fallback.

Pass exactly `{ issuer, audience, nowSeconds, fetch }`: the canonical HTTPS team domain, one application AUD, a synchronous integer Unix clock in seconds (for example `() => Math.floor(Date.now() / 1000)`), and a trusted fetch implementation that verifies TLS and honors cancellation. None comes from the request.

1. Await `refresh()` before serving. Only this call requests the [Access signing keys](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/#access-signing-keys) at the pinned team's `/cdn-cgi/access/certs`. Concurrent calls share one request. Success returns `true` and replaces the entire JWK set. The verifier selects by key ID, never by array position or PEM.
2. `accepts(headersDistinct)` returns a synchronous boolean. It neither retrieves keys nor infers an email allowlist. An unknown key ID or an absent or expired snapshot denies the request. A failed refresh returns `false` and cannot extend the previous verifier.
3. A failed or reversing wall clock permanently retires the source. `dispose()` also retires it and aborts outstanding work.

Local limits: GET only, no redirects, credentials or cache reuse requested; exact response URL, 200, JSON, identity encoding, 16 KiB and five seconds through the body. The five-minute maximum starts with the request. HTTP Age and Date can only shorten it. An older freshness estimate cannot replace a newer one. A monotonic cutoff limits reuse even if wall time stops. These bounds cannot prove upstream cache freshness.

## Gate the separate native attempt

A launcher must also obtain a `lease()` after successful refresh. It returns `undefined` when unavailable, otherwise a frozen `{ expiresAtMs, fresh }` for this generation only. **A lease is not authentication.** Still require the assertion, transport checks, policy and consent.

- `expiresAtMs` is an exclusive deadline on **this Node process's** [`performance.now()`](https://nodejs.org/docs/latest-v24.x/api/perf_hooks.html#performancenow) clock, not Unix time or the operator's separate attempt timer. The lease reserves one second for integer wall-clock precision. Reject if `Math.floor(expiresAtMs - performance.now())` is not positive. The launcher schedules cancellation by that deadline, even without another request.
- Sample `fresh()` periodically and before and after pending work, especially before redemption. It rechecks both clocks and the same generation synchronously; cancel on `false`. A wall-time jump can retire a lease before its monotonic deadline. The source does not run a watchdog.
- Refresh **between** attempts. Starting any refresh invalidates the old lease immediately, even when the keys are identical. A failed refresh can leave the prior verifier usable through its original deadline but grants no new lease. Never move an active attempt onto a replacement lease.

From `services/identity`, run `node --test test/accessKeySource.test.mjs`. The [tests](test/accessKeySource.test.mjs) use disposable RSA keys and no network. Verify live key retrieval, rotation, TLS, launcher cancellation and the [deployment gates](README.md#gates-before-public-sign-in) separately.
