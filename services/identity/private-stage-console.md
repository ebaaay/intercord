# Private sign-in console (Linux, one check only)

[`private_stage_console.py`](src/private_stage_console.py) runs the [private worker](private-stage-worker.md) once. It is not a daemon, general command runner, SSH gateway or public sign-in. No default mode, user-supplied paths, shell, command socket, environment configuration or browser-issued controls.

## Provisioning is a separate trust decision

Use a reviewed, immutable installation on a local Linux filesystem. Verify the release, CPython 3.13, Node artifact, complete JS import tree and [locked dependency](package-lock.json) **before** the first process starts. Install offline without lifecycle scripts. Never derive approval from the files being checked. Disable tracing, debugging, core collection and application, terminal and proxy recording, including request paths, Discord redirects, cookies, forms and headers. Enforce the [network and TLS gates](private-staging.md#compatibility-gate) separately. No check here configures DNS, Access, a connector or an account.

The fixed installation is `/opt/intercord-stage` (root, 0555). No symlinks, hard links to files, writable ancestors or untrusted mounts. The console takes a nonblocking, exclusive local lock on this directory. Stop and wait for exit before any changes.

| Relative path | Owner, mode | Provision |
| --- | --- | --- |
| `src/` | root, 0555 | Reviewed identity sources. Keep their dependencies root-controlled and read-only. |
| `src/private_stage_console.py`, `src/privateStageWorker.mjs` | root, 0444 | The console pins the worker SHA-256. Review both together when changing the worker. |
| `node-v24.24.0` | root, 0555 | The verified Linux executable, not a wrapper. |
| `runtime.pin` | root, 0444 | One ASCII line: decimal service UID, colon, decimal primary GID, colon, independently verified lowercase Node executable SHA-256, one LF. |
| `inputs/` | service, 0500 | Supervisor-controlled input directory; no other processes under this account. |
| `inputs/readiness.json` or `inputs/operator-check.json` | service, 0400 | The exact [worker manifest](private-stage-worker.md#manifest-and-egress) for the selected mode, including its own approved leaf pin. |
| `inputs/cert.pem`, `inputs/key.pem` | service, 0400 | Matching chain and private key. Never put credentials in argv, history or a temporary file. |

Use an independently authorized local session allocator. It must start the console as the named service account with matching nonzero real, effective and saved IDs, no foreign groups, capabilities or blocked signals, an empty exec environment and **only** descriptors 0, 1 and 2. Use a private process lifetime with an external hard stop and reaper. The console disables core files, sets Linux no-new-privileges, checks the initial identity and runtime pins, and rechecks protected pathname metadata while running. These checks do not authenticate an operator or verify the whole installed release.

## Exactly two launches

The allocator uses direct exec with this fixed argv, substituting just one literal mode:

```text
/usr/bin/python3 -I -S -B /opt/intercord-stage/src/private_stage_console.py MODE
```

**`readiness`** requires all three descriptors on `/dev/null`. Exit 0 proves only the [TLS and Access key preflight](private-staging-launcher.md#readiness-does-not-open-the-hostname). It does not start an inbound listener, contact Discord or prove that a browser can reach the hostname.

**`operator-check`** requires a fresh, private foreground terminal. An administrator shell, an inherited SSH/container console, changing users or redirecting output is **not** this handoff. Never change ownership of an administrator's terminal to make it pass.

1. After authenticating the owner, the trusted allocator bridges only that person's private, unrecorded session. In the container, create an exclusive, fresh PTY **as the service user**, with restrictive permissions from allocation. Restrict its slave to 0600 before use. Keep only the master in the trusted bridge. Do not log, mirror, multiplex, persist or replay it. If any hop may record traffic, do not run.
2. In a fresh child use `setsid`, make the slave the controlling terminal (`TIOCSCTTY`), place the child in the foreground and duplicate that same slave onto 0, 1 and 2. Use at least 72 columns. Close every other descriptor before exec. On disconnect, close the master and terminate and reap the check. Never attach the worker directly to a terminal.
3. The console verifies the terminal before launch, uses its own nonblocking terminal descriptor, and redirects standard streams to `/dev/null`. It passes only null stdio, three read-only files and three fresh nonblocking anonymous pipes to a new session using the verified Node executable by descriptor with an empty environment.
4. After the exact [startup marker and EOF](private-stage-worker.md#a-check-is-not-a-session), verify the displayed site and destination. Open the site yourself and sign in through Access. Only then type `approve` and Enter on the private terminal. Input is hidden. Any other response cancels.
5. Enter the one-use handle only in the same site's `/pair` form. Never send it in chat or a URL. Review the destination and consent separately in the browser. After returning from Discord, type `check` and Enter once. Early checking ends the test. The private checker discards the Discord ID. No host or desktop session is created.

An operator pass requires the exact handle, passing byte, EOF, normal worker exit 0 and still-valid console checks. The outer allocator must also require normal console exit 0. An HTTP page or partial output never suffices. All other outcomes fail. Closing the bridge, changing account or policy, or replacing credentials requires a fresh launch. The allocator must abort on external policy or account changes the console cannot see.

Startup is bounded to 10 seconds, approval to 60 seconds after startup and the attempt to 120 seconds after approval. The **earliest** limit wins, including the console's conservative 178-second total, inside the [minimum initial lease](private-staging-launcher.md#one-explicit-operator-check). The worker remains responsible for actual lease freshness. Unexpected input, a signal, terminal loss, protected-file changes or time discontinuities fail closed. The console kills an unfinished worker and waits for exit; the child also requests a parent-death signal. Keep the external watchdog: no application can guarantee cleanup on kernel or host failure.

## Rehearse without credentials

On an isolated Linux runner, as a nonroot user with only its own group, with Node 24.24.0 on PATH and CPython 3.13 at `/usr/bin/python3`, run from `services/identity`:

```sh
/usr/bin/python3 -I -S -B test/private_stage_console_test.py -v
```

The [test](test/private_stage_console_test.py) stages a disposable installation. It substitutes only the installation path and administrator UID in the console, exercises real PTYs and pipes with the unmodified worker, and replaces the listener launcher with a deterministic, network-free peer. It does not exercise root provisioning, a live terminal bridge, issuer, browser, Discord, TLS or external logging controls. Verify all of those independently before live use.
