# Contributing to Intercord

A useful first contribution might be a five-line reproduction of a channel history bug, a correction to a setup step you tried, or a test showing that two communities with the same channel ID stay separate. You can report a problem without volunteering to fix it.

Intercord spans several workspaces. A Vencord plugin renders communities, the identity service tests sign-in offline, an operator runs a Phoenix gateway, and a Rust workspace currently validates storage configuration. The [compatibility roadmap](docs/compatibility-roadmap.md) lists the work in order and gives acceptance checks.

## Choose a starting point

| I want to… | First step |
| --- | --- |
| Report a possible privacy or security problem | Follow the [private reporting process](SECURITY.md). Keep the details out of issues and PRs. |
| Report a bug | Search [open and closed issues](https://github.com/ebaaay/intercord/issues?q=is%3Aissue). If it is new, use the bug form. Include a revision, short steps, expected result and observed result. |
| Fix a bug or add a test | Find an issue labeled **ready for PR**. Describe the failing case and wait for the maintainer to confirm you are taking it. |
| Change behavior, add a dependency or refactor | Use the change proposal form. Explain who benefits, what remains unchanged and how a reviewer can check the result. Wait for agreement. |
| Correct a factual error in documentation | Open a focused PR directly. Quote the inaccurate step and explain how you verified the correction. Group nearby corrections together. |
| Help review | Try the reproduction with sample data and post your environment and observations. A second environment is especially useful for UI bugs. |

Read the [code of conduct](CODE_OF_CONDUCT.md) and [AI policy](AI_POLICY.md) before posting. All contributors, including maintainers, follow these rules.

## Contribution terms

You retain copyright in your contributions. By submitting a change for inclusion, you agree to license it under the [terms of the component you change](docs/licensing.md). Code and documentation in `apps/vencord/` use `GPL-3.0-or-later`. Other original project files use `AGPL-3.0-only`. One shared file, named in that guide, uses both, and so do contributions to it. If a PR touches both parts, the appropriate license applies to each part separately.

You must have permission to contribute the work under those terms, including any necessary employer approval. Identify third-party material and preserve its notices. We require neither a separate contributor license agreement (CLA) nor a Developer Certificate of Origin (DCO) sign-off.

## Agree on the work

A **ready for PR** label means the maintainer has accepted the scope. Check the conversation for someone already working on it. Leave a short comment with your plan and wait for confirmation before starting. If you need to step away, say so and leave enough context for someone else to continue.

For example, a proposal about a lost channel selection might say the following.

> After I switch between two sample communities, the second opens the first one's last channel. Both have a channel called general. I'll add a test with two community IDs and one account, then check how the saved key is built. I'll leave the settings UI alone.

This is an illustrative report. It tells a reviewer exactly what to try. A proposal to rewrite the entire state layer would need a separate discussion. If the investigation changes the scope, return to the issue before expanding the patch.

## Set up a fork

Fork the repository and replace YOUR-LOGIN with your GitHub username. Start each change from the current upstream branch.

```sh
git clone https://github.com/YOUR-LOGIN/intercord.git
cd intercord
git remote add upstream https://github.com/ebaaay/intercord.git
git fetch upstream
git switch -c fix/community-selection upstream/main
```

Run the affected suite once before editing. Record existing failures in the issue, including your runtime versions. The automated suites work without a Discord account, a private guest token or a live database. Install only the toolchains you need. CI runs all four suites.

| Area | Local setup and checks from the repository root |
| --- | --- |
| [Client](apps/vencord/README.md) | Node.js 22.18 or later in 22.x, or 24+. CI uses Node 24. Run `npm ci --ignore-scripts`, `npm run typecheck`, `npm run lint`, `npm run format:check` and `npm test`. |
| [Identity](services/identity/README.md) | Node.js 24 or newer. Run `npm ci --prefix services/identity --ignore-scripts`, `npm test --prefix services/identity` and the root lint and formatting checks. |
| [Gateway](services/elixir/gateway) | CI uses Elixir 1.18 and OTP 27. Run `mix deps.get --check-locked` and `mix test`. |
| [Storage](services/storage) | Use stable Rust and run `cargo fmt --all -- --check`, `cargo clippy --workspace --all-targets -- -D warnings` `cargo test --workspace` and `node --test services/storage/test/recovery.test.mjs` (Node 24+). |
| [Protocol](packages/protocol) | Run both client and gateway suites. Compare the [sample discovery document](packages/protocol/examples/discovery.json) with the producer and consumer. |
| [Client library](packages/client/README.md) | Run the client checks above. With the gateway toolchain on Linux, also run `node tools/check-client.mjs`. |
| Docs or setup | Follow the edited steps in a clean environment where practical. Check the links and state what you could verify. |

`npm run typecheck` covers protocol and client modules that build without Vencord. The [configuration](tsconfig.json) excludes TSX and the modules that import Vencord. After changing any plugin file, also run `npm run typecheck:plugin`. It checks all of them, TSX included, against the Vencord commit pinned in [check.mjs](tools/plugin-types/check.mjs). The first run downloads that commit and its locked dependencies to your user cache directory, or to `INTERCORD_TYPES_CACHE` if you set it. No install scripts run. A type check does not show that the plugin works, so still run the [Vencord build](apps/vencord/README.md) for those changes. ESLint checks the client, protocol, services and tools, including TSX.

For a gateway smoke test run `mix run --no-halt`, then open [local discovery](http://127.0.0.1:4000/.well-known/communities). For a live UI check, follow the [plugin setup](apps/vencord/README.md) and use synthetic communities. The [private lab](deploy/README.md) is optional and shares one guest identity across clients.

For anything a person sees or clicks in Discord, run the [client harness](tools/client-harness/README.md). It loads the current Discord web app with an invented user and answers every API call locally.

## Work from a failing case

For fixes, put a regression test next to the behavior it protects. Run it on the old implementation with only the new test applied. Check that it fails for the expected reason. Then make the smallest fix and rerun the focused test and the affected suites. For features, cover the normal path and at least one meaningful rejection or boundary case.

### Worked example from channel history

The [history tests](apps/vencord/test/history.test.mjs) exercise a mixed directory. Some channels advertise a Discord-shaped history route. Others use the older v1 route. The client must distinguish a channel that only supports v1 from a channel that denied a request on the newer route.

```sh
node --test apps/vencord/test/history.test.mjs
```

Look at the last test. It checks both that the call rejects and that the recorded requests contain only the expected paths. A client that silently tried v1 and failed again could pass a test that only checked the final error. Checking the request list catches that extra behavior.

For a similar change, explain which input triggered it, what the old code did and what your assertion rules out. Use a fixture with made-up identities. Do not attach real traffic captures. If an automated test is impractical, agree on a repeatable manual check in the issue before implementation.

## Check what your change could break

| If you touch… | Include evidence for… |
| --- | --- |
| Discovery or transport | Which origin receives the request, what data it receives and what happens when a response is rejected. Web access must stay confined to its configured host. |
| Roles or channel visibility | A permitted case and a denied case at the gateway. Hiding a client control alone cannot enforce permissions. |
| History, message IDs or replies | Legacy and newer channels, a missing parent, and IDs larger than JavaScript's safe integer range where relevant. Record whether old clients still work. |
| Sidebar servers, read state or selection | Two communities with overlapping IDs. Check account switching if the state is per account. |
| Sidebar, menus or editor | Host and build, before and after screenshots with sample data, keyboard behavior and returning to Discord. Check the relevant desktop or web build. |
| Installation or build tooling | The files created, required permissions, network access and what happens when a required input is absent. |

The [sidebar check](tools/check-sidebar.mjs) only inspects a bundle's structure. A passing result cannot establish that a menu opens or a message renders. For history format changes, see the [Serein compatibility check](tools/check-serein.mjs) and its pinned revision. Say explicitly if you could not run an integration check.

## Prepare the patch

- Keep one behavior change per PR. Leave unrelated renames, reformatting, lockfile churn and speculative helpers for separate discussions.
- Follow the surrounding code. Explain surprising constraints in comments. Avoid comments that repeat the implementation.
- Explain the cost and license of any new dependency and why the existing platform cannot do the job. Get approval before adding it.
- Preserve relevant checks. Never silence a failure by removing assertions, skipping tests or broadening an expected error without explaining the changed contract.
- Credit third-party work with its source, version and license. Only submit material you have the right to share. Keep proprietary bundles, real user messages and credentials out of commits and screenshots.

Before opening a PR, review the same diff the maintainer will see. Commit the intended files first, then run the following.

```sh
git fetch upstream
git status --short
git diff --check upstream/main...HEAD
git diff upstream/main...HEAD
git push -u origin HEAD
```

## Request review and respond

Use the [PR template](.github/PULL_REQUEST_TEMPLATE.md). Link the agreed issue, explain the cause in your own words, and include commands, results and limitations. Fill in the AI disclosure even when the answer is “None”. Mark work in progress as a draft. A draft still needs an agreed scope.

Keep the template headings. Put `Closes #123` on its own line under **Agreed change**, using an open issue labeled **ready for PR** in this repository. For a factual Markdown correction outside `.github/`, use `Factual docs correction` on its own line and quote the incorrect text with `> `. Fill both cells of at least one row in **Verification** and complete **AI assistance**. The `pr-policy` check reads the description again on edits. If the issue label changes, edit the description or ask for a rerun. Maintainers may omit the issue. Dependabot uses the dependency review process.

A maintainer checks scope and evidence before approving a fork workflow. Waiting for run approval is normal. Green checks alone do not establish correctness. During review, answer questions about the code directly, push fixes to the same branch and summarize what changed. Refresh screenshots and rerun affected checks after revisions. Avoid rewriting commits under active review unless requested.

If you disagree with a request, give a concrete counterexample or explain the trade-off. If a PR closes, the review should identify the reason and whether new evidence could change the decision. Ask on the original thread before reopening work. See the [maintainer guide](docs/maintaining.md) for the criteria used at each stage.
