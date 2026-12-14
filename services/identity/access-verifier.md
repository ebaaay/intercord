# Offline Cloudflare Access check

[`createAccessVerifier`](src/accessVerifier.mjs) is a narrow check for the sign-in test, not a general JWT library. It is **not wired into a listener**. It reads no environment, cookies or files and makes no requests. Run `node --test test/accessVerifier.test.mjs` from `services/identity` on Node 24 or newer. The [tests](test/accessVerifier.test.mjs) generate disposable RSA keys and synthetic claims in memory.

The trusted caller supplies exactly:

- `issuer`: the canonical HTTPS team domain (`https://<team>.cloudflareaccess.com`), not the app hostname.
- `audience`: one pinned Access application AUD tag. The tag and signing key IDs are 64 lowercase hex characters in this profile.
- `keys`: one or two trusted public JWKs (current and optionally previous). Only `kid`, `kty: "RSA"`, `alg: "RS256"`, `use: "sig"`, `e: "AQAB"` and `n` are accepted, with distinct IDs and 2048-, 3072- or 4096-bit moduli.
- `nowSeconds`: a synchronous wall clock returning integer Unix seconds, **not** the canary's relative milliseconds. `keysExpireAt` is the exclusive snapshot deadline in the same units, no more than an hour ahead. An observed clock failure, rollback or key expiry retires the verifier.

Invalid configuration throws. Otherwise, call the returned function with Node's [`request.headersDistinct`](https://nodejs.org/docs/latest-v24.x/api/http.html#messageheadersdistinct). It returns only `true` or `false`. The only input used for verification is one `cf-access-jwt-assertion` field, never a joined header or cookie. Tokens are limited to 8192 characters, the protected header to 512, and JSON nesting to eight levels. Duplicate top-level names are rejected. The verifier checks the signature on the original encoded bytes before reading the payload.

The protected header requires `alg: "RS256"` and the `kid` of a trusted key. The only other field allowed is the [optional `typ`](https://www.rfc-editor.org/rfc/rfc7519#section-5.1). If present, it must be `JWT` or `application/JWT` ([case-insensitive](https://www.rfc-editor.org/rfc/rfc7515#section-4.1.9)), without parameters or surrounding whitespace. This media type does not establish that the signed payload is an application token.

The [application token](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/application-token/) must be an identity-shaped `app` token with a nonempty subject, no service `common_name`, the exact issuer and a single matching audience. Both `iat` and `nbf` must have arrived; `exp` must be in the future. Zero clock tolerance and `exp - iat <= 3600` are **local restrictions**, not guarantees about provider issuance. [Access session settings](https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/session-management/) can also allow renewal without another prompt.

A valid assertion can cover multiple requests. It proves neither Discord consent nor a one-use handoff, host membership or an individual email allowlist. This fixture does not test live Cloudflare compatibility. Before any deployment, separately verify the Access policy, [trusted key retrieval and rotation](https://developers.cloudflare.com/cloudflare-one/access-controls/applications/http-apps/authorization-cookie/validating-json/), TLS, proxy and [sign-in gates](README.md#gates-before-public-sign-in). Never derive pins or key locations from the request, extend a stale key snapshot, or log assertions or claims.
