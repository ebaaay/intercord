# Maintaining Intercord

The repository owner makes scope, release and merge decisions. Anyone can contribute a reproduction, review a design or test a branch. The owner is responsible for the final review of outside changes. A passing automated policy check only confirms that the required information was supplied. For GitHub permissions and the transition to multiple maintainers, see [public launch](public-launch.md).

## Triage an issue

First check whether the report belongs in the [private security channel](../SECURITY.md). If sensitive information appears in public, restrict its exposure where possible and move the conversation. Avoid quoting it in a reply.

For ordinary reports, look for an existing issue and check the version and environment. Ask for the smallest missing observation. A user who reports a bug does not owe the project a patch or a diagnosis. If a second report adds a new environment or a better reproduction, summarize it on the original issue and link the duplicate.

Use the issue to record the decision. A short acceptance note should include the observable result, one important edge case and the boundaries of the work.

> **Ready for PR.** Keep the selected channel when the directory refreshes and the user still has access. If the channel disappears, select an available one and stop showing the old history. Cover both paths in tests. Leave polling intervals and the layout unchanged.

Apply **ready for PR** only after agreeing on these points. Confirm the contributor in a comment. If two people volunteer, invite the second to verify the fix independently. If work stalls, ask for a status update before reopening it to others. Record what can be reused and credit prior work.

## Review in stages

### 1. Decide whether to spend review time

Read the linked issue and compare its acceptance note with the diff. Check the disclosure and evidence. If the proposal has no agreement or combines unrelated changes, stop here and explain why. A factual docs correction can skip issue approval.

| Observation | Response |
| --- | --- |
| One missing result or disclosure | Ask for it on the current PR. Keep the review pending. |
| Useful fix buried in a formatting rewrite | Ask for a focused diff. Identify the files or behavior worth keeping. |
| Unsolicited redesign | Close and invite an issue describing the underlying problem. |
| Claims contradicted by the code | Describe the discrepancy and ask for the exact revision and reproduction. Distinguish a mistake from deliberate fabrication. |
| Repeated automated submissions or harassment | Document the pattern privately and use the [moderation process](../CODE_OF_CONDUCT.md). |

### 2. Inspect before approving a run

Review the complete diff, including workflow files, package scripts, lockfiles, Mix tasks, Rust build scripts, tests and changes to repository policies. Fork workflow approval permits code execution. Use an isolated environment without real accounts, signing keys, personal browser profiles or production data. Recheck new commits before running them.

For changes to the PR policy, run `node --test .github/pr-policy.test.mjs`. The check reads the proposed workflow and scripts from the PR merge revision. Review those files yourself before trusting the result. Rerun after any issue label change and recheck the current PR description before merging.

Dependabot opens scheduled updates for Actions, npm, Mix and Cargo. Its PRs skip the human submission template and still require CI and maintainer review. Check the upstream release, license and lockfile diff. For Actions, match the full commit SHA to the upstream release before approving.

### 3. Check behavior

Read the regression test first. Work out which incorrect behavior it would catch. For high-impact changes, independently reproduce the original problem and verify the fix. Trace changes across the client and gateway where appropriate.

- **Discovery and credentials.** Identify each destination and the exact information that leaves the client. Review browser and desktop behavior separately.
- **Permissions.** Verify the gateway enforces the decision and the client stops displaying stale data after access changes.
- **Compatibility.** Check older clients or fixtures, unsupported channels, and behavior on invalid data. Document any migration or rollback requirement.
- **User interface.** Test navigation into and out of a community. Check focus, keyboard actions and the relevant empty or denied state.
- **Dependencies.** Check necessity, source, license, install behavior and the change in the lockfile. Confirm any required attribution can ship with the artifact.

### 4. Leave actionable feedback

Distinguish merge blockers from optional suggestions. Explain the failure a change would prevent. For example, “Please assert the request paths too. A fallback request could fail and leave this rejection assertion green.” Avoid asking for an unrelated cleanup in the same patch.

After a revision, read the new diff, confirm the earlier concerns are resolved and check that CI ran on the current revision. If a reviewer discovers a separate issue, record it separately with a link.

### 5. Merge or close

Confirm the agreed outcome, CI results, review threads, attribution and updated documentation. Squash with a subject that describes the behavior and preserve relevant credits. Verify the result on main. If it causes a regression, assess user impact, revert through a PR when appropriate and reopen the original issue with the failing case.

A useful closure gives the contributor a reason and a way to provide new evidence. If the project has declined a feature on product grounds, say so clearly and avoid inviting further implementation work.

## Projects consulted

These policies draw on specific practices. The Intercord documents above define the rules here.

- [Vencord's contribution guide](https://github.com/Vendicated/Vencord/blob/main/CONTRIBUTING.md) and [Ghostty's AI policy](https://github.com/ghostty-org/ghostty/blob/main/AI_POLICY.md) informed disclosure and author responsibility. Intercord uses evidence-based review without a public blacklist.
- Zulip's guides to [reviewable PRs](https://github.com/zulip/zulip/blob/main/docs/contributing/reviewable-prs.md) and [review stages](https://github.com/zulip/zulip/blob/main/docs/contributing/review-process.md) informed the self-review, visual evidence and revision steps.
- [Synapse's development guide](https://github.com/element-hq/synapse/blob/develop/docs/development/contributing_guide.md) informed the path from local setup through component-specific testing.
- [Zulip](https://github.com/zulip/zulip/blob/main/SECURITY.md) and [Mattermost](https://github.com/mattermost/mattermost/blob/master/SECURITY.md) document dedicated private reporting paths. Intercord uses GitHub private advisories.
