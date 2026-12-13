# One-shot private staging worker (not deployed)

[`privateStageWorker.mjs`](src/privateStageWorker.mjs) is the Linux process boundary for the [private launcher](private-staging-launcher.md). It is not a daemon, browser controller, public login service or operator console. Import is inert. The executable takes one literal argument, `readiness` or `operator-check`, and requires the same mode in a protected local manifest. No default mode, shell commands, environment settings, named input paths, client secret or network control channel are supported.

## Supervisor contract

Use a separately reviewed, single-purpose local supervisor. Start a fresh pinned Node 24 LTS process per check, directly by absolute binary and module paths. Do not run an npm script, a shell or an interactive terminal. Require an immutable build from a reviewed revision with the identity package lock and verified dependency integrity. Install dependencies offline from approved artifacts without lifecycle scripts. Keep logs, traces, dumps and debugging disabled.

**Provision before exec.** Use an empty environment and no Node flags or IPC; a preloader could already have executed before application checks. Run as a dedicated unprivileged user and group with no other groups, no capabilities, no new privileges, controlled working directory and isolated process lifetime. Give the child only the descriptors below. Deny other local users access, including via inherited handles. Keep the process and console under the same trusted operator. Arrange an independent hard stop and child reaping even if the event loop or filesystem stalls.

**Checked inside the worker.** Linux, empty environment, no extra arguments, Node flags or IPC channel, matching nonzero real and effective UID and GID, no foreign groups, `NoNewPrivs: 1` and zero inheritable, permitted, effective and ambient capabilities. The worker consults Linux [process status](https://man7.org/linux/man-pages/man5/proc_pid_status.5.html) and [descriptor flags](https://man7.org/linux/man-pages/man5/proc_pid_fdinfo.5.html). Missing metadata fails closed.

| FD | Required input or output |
| --- | --- |
| 0, 1, 2 | Each attached to `/dev/null`. No diagnostic or result text. |
| 3 | Read-only configuration, at most 4096 bytes. |
| 4, 5 | Read-only PEM certificate chain and matching private key, respectively, at most 65536 bytes each. |
| 6 | Operator only: nonblocking read end of the command pipe. |
| 7 | Operator only: nonblocking write end of the private reply pipe. |
| 8 | Operator only: nonblocking write end of a separate one-byte startup pipe. |

Files must be distinct nonempty regular files owned by the worker UID, mode 0400, single link. Provision them on a trusted local filesystem in protected directories. Check the approved files before opening them and prevent substitution. The child checks descriptor metadata again after reads, every 250 ms, before transports and private writes, and at completion. Stop before changing credentials, policy or paths: descriptor checks cannot establish pathname provenance or detect every replacement. Use three fresh, distinct anonymous pipes, mode 0600, owned by the worker UID. Do not duplicate the protected descriptors. The worker checks direction and aliases in its own process. It cannot authenticate a peer or prove exclusive ownership elsewhere. None of this proves a browser identity.

## Manifest and egress

FD 3 contains exactly one compact UTF-8 JSON object in `JSON.stringify` form followed by one LF, without a BOM or duplicate names. Use the [launcher settings](private-staging-launcher.md), excluding buffers, streams, signals and transports:

- `readiness`: exactly `mode`, `issuer`, `audience`, `loginOrigin`, `certSha256`. Supply the configured public sign-in origin and an independently trusted lowercase SHA-256 pin for the leaf DER. No socket is opened for incoming requests. A zero exit proves a local TLS/key preflight only, not a reachable hostname or login.
- `operator-check`: add `clientId`, `destination`, `localAddress`, `connectorAddresses`, `port`. Use a fixed unprivileged port (1024 to 65535), never zero. No browser or operator command can change the approved community, issuer or origin.

The executable uses the pinned Node build's normal TLS-verifying fetch. Both modes permit the exact team's [Access key GET](access-key-source.md). Only operator mode also permits the [Discord token POST and profile GET](discord-staging.md) after pairing and consent. Redirects are errors. Enforce these same destinations and connector restrictions outside the process. Verify [connector TLS trust, SNI, Host and Access policy](private-staging.md#compatibility-gate) independently on every route before ingress.

## A check is not a session

Wait for exactly `0x01` then EOF on FD 8. This means locally listening, not authenticated. Reject premature commands. Follow the [private console protocol](stage-controller.md) on FDs 6 and 7. Show the pinned destination and disclosures, require the tester's Access sign-in and explicit local approval within 60 seconds of binding. Display the 43-byte pairing handle only to that tester, never in a URL. Keep the private pipes open through completion. Do not accept a browser result page as success.

Only an intact startup marker, one handle, a single passing byte, EOF and **normal worker exit 0** together pass an operator check. Missing, extra or partial output, nonzero exit, signal or timeout always fails. No subject or host session is returned. Cancel on account, policy, credential or destination change. The worker handles SIGTERM, SIGINT and SIGHUP and bounds preflight to 10 seconds or the whole operator run to 190 seconds. The shorter key, approval and attempt deadlines still apply. Start over with fresh pipes and configuration, never refresh a live attempt.

Run `node --test test/privateStageWorker.test.mjs` from `services/identity` with the [locked dependency](README.md#run-the-fixtures). These [portable tests](test/privateStageWorker.test.mjs) simulate the OS and provider boundaries while exercising real loopback TLS and the approved controller. Also verify inherited descriptors, OS isolation, process exit, and operator confirmation in a disposable Linux rehearsal. No live connector, provider, account, browser or service deployment is certified here.
