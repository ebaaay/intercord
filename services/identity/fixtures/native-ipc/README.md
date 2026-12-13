# Private native pairing check (opt-in)

This test uses two real Node child processes, one temporary HTTP listener on `127.0.0.1` and a mock Discord provider. It starts neither a desktop app nor a public endpoint. No account, credentials or environment file are required.

From `services/identity` with the locked dependency installed, run on Node 24:

```sh
node --permission --no-addons --allow-fs-read=. --allow-child-process --test-isolation=none --test --test-timeout=15000 fixtures/native-ipc/check.mjs
```

On Node 26.4, also pass `--allow-net` before `--test` for loopback. These permissions are broad. Use this command only with a trusted checkout. Do not add them to the default test command or CI. The regular `test/*.test.mjs` suite excludes this directory.

## One-shot operator rehearsal

Run this separate command from `services/identity` with the same prerequisites. On Node 26.4 also add `--allow-net` before the script path.

```sh
node --permission --no-addons --allow-fs-read=. --allow-child-process fixtures/native-ipc/operator.mjs --offline
```

The [operator](operator.mjs) runs one synthetic attempt through the [staging canary](../../discord-staging.md), the same private helper and the [loopback browser driver](browser.mjs). It never follows the Discord redirect. Only the in-memory provider handles the two simulated requests. The helper must confirm its own result once and find nothing on a second claim. The command then closes the child and the temporary listener. There is no live mode, configurable command, host, credential or port.

The command reports only an exit status: `0` for a completed rehearsal, `1` for a failed or interrupted rehearsal, `2` for invalid arguments or missing child-process permission. Node itself may print permission warnings. The opt-in tests above also check cleanup during expiry, child disconnection and shutdown. This is not a sign-in service or proof of live Discord access.

## What it proves

- The parent starts a fixed [helper](child.mjs) with no shell or inherited environment. It allocates one private owner object per child. The helper generates its own proof, sends the challenge and receives its receipt over private pipes. The browser receives only the one-use pairing handle.
- The parent drives the [paired browser handler](../../src/browserLogin.mjs) over loopback. It submits the handle, confirms the consent form and simulates the callback. It never follows a redirect to Discord. The children check the synthetic results on their own pipes.
- Crossed cookies and receipts, reverse completion, a wrong proof and retries exercise the owner and one-use rules. During a held profile response, cancellation, reply-pipe EOF, process exit and expiry each stop only the affected attempt.

Each direction accepts at most 16 ASCII lines of up to 96 bytes each. Only the expected operation and fields are accepted. The test uses the child’s stdin and a separate reply pipe, not stdout or stderr. Frames are private test data, not a production protocol.

The parent simulates the handoff to a browser and controls both helpers. This does not test a real desktop, browser cookies, TLS, live OAuth, host sessions or trust between independently launched processes.
