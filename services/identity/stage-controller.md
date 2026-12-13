# Private staging check controller (not mounted)

[`runStageController`](src/stageController.mjs) takes the [paired native capability](README.md#shared-browser-pairing-offline), one trusted destination, a monotonic millisecond clock, an `AbortSignal` and two dedicated local byte streams. It does not start a process, server or provider request. This tests the sign-in handoff only. It does not establish a host session, prove a particular person signed in or deliver anything to a desktop.

## Operator boundary

A future unprivileged launcher must pin the approved operator HTTPS origin and community ID independently of HTTP input. Keep the paired capability private. If the factory uses a synchronous `bindNative` callback, capture the capability locally and return nothing. Do not return the controller promise from that callback. Give the controller an exact `destination: { origin, communityId }` and the same monotonic `now` as the router. Access token wall time is separate. Keep the worker and console under the same trusted local operator. The launcher must check the provenance, exclusive ownership and direction of both inherited pipes. The controller checks stream shape and rejects reuse; it cannot authenticate the process at the other end.

Use dedicated descriptors, not terminal input, stdout, a shell, a socket service or an HTTP endpoint. Never log, record or forward the stream contents, native result, verifier or callback. Do not reuse the [synthetic IPC helper](fixtures/native-ipc/README.md) as a launcher. The private console must display the pinned target, explain that the local checker discards the Discord ID, and wait for explicit approval **after** Access sign-in. Browser review and Discord consent are still separate steps.

## One attempt per channel

The worker receives a binary `input` and writes a separate binary `output`. Only the trusted console sends these single-byte commands, one at a time, with no arguments, delimiters or other input:

1. **Approve** (`0x01`). Starts the two-minute deadline and one native request with a fresh private owner and S256 proof. The reply is exactly 43 unpadded base64url ASCII bytes, the one-use handle. Show it only to the consenting tester for entry in the pairing form, never in a URL. The request ID and verifier stay in the worker.
2. **Check** (`0x02`). Send once, after the browser finishes, keeping the pipes open. The worker redeems once, verifies the exact destination and discards the subject. The only terminal reply is one byte: `0x01` for pass or `0x00` for failure. A failure byte can also replace the handle. There is no polling: the native interface returns no result for both an early check and an invalid one. Either ends the attempt.
3. **Cancel** (`0x00`) instead of continuing. Any other or out-of-order input, disconnect, expiry, invalid clock or shutdown also ends the attempt. Abort the required `signal` on account, destination or policy change, even when switching back. The launcher must bound the idle wait before approval, stop the worker and dispose the paired service on teardown. Abort the controller as well if the service or its trusted clock or key source fails.

Keep both pipes open until completion. The controller lets queued input EOF surface before its final liveness check. A disconnect or shutdown during the final write cannot retract a byte already sent. The console must require **both** an exact passing reply **and** a clean worker exit reporting controller success. The launcher must map a false result, rejection or interrupted run to failure. Missing, partial or unexpected output always fails. Do not retry on the same channels.

The controller resolves to a boolean and closes its streams; an invalid channel configuration rejects before ownership transfers. A successful write does not prove that a human saw it.

## Verify offline

With the [locked dependency installed](README.md#run-the-fixtures), run `node --test test/stageController.test.mjs` from `services/identity`. The [tests](test/stageController.test.mjs) use in-memory streams and synthetic responses through the real canary router, with no listener. They do not verify OS pipe provenance, a launcher, Access, TLS, a browser, Discord or the [other public sign-in gates](README.md#gates-before-public-sign-in).
