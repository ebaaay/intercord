# Opening Intercord to contributions

## Before changing visibility

- [ ] Review historical documentation for internal business plans. Deleting a file from the latest revision leaves older commits accessible. If past drafts must stay private, keep the original repository private and publish a reviewed snapshot in a new repository. Preserve license notices and contributor attribution. Check the public history before announcing it.

- [ ] Check each shipped artifact against the [license map](licensing.md). Verify third-party notices and redistribution rights, and test the source download for the exact deployed build before offering hosting.
- [ ] Review all branches, tags and history for credentials, private URLs, personal email addresses, customer data and redistribution rights. Scan history with a secret scanner such as Gitleaks. Revoke exposed credentials first. Review old Actions logs, artifacts, issues, PRs and releases before making them public.
- [ ] Protect the owner account with two-factor authentication and store recovery codes securely. Review collaborators, deploy keys, installed apps, webhooks and Actions secrets. Remove unused access.
- [ ] Keep Issues enabled. Create the **ready for PR** label. Enable squash merging only, delete merged branches automatically and leave auto-merge off.
- [ ] Keep Actions workflow permissions read-only and leave permission to create or approve PRs off. Review every workflow and pin third-party actions to verified full commit SHAs. Use GitHub-hosted runners for public PRs. Keep deployment credentials out of PR jobs.
- [ ] Publish the contribution files on `main` before opening the repo. Prepare the settings below and apply them before announcing the project.

## At launch

For personal repositories on the free plan, apply these controls as soon as visibility changes. Keep the owner as the only writer throughout the transition.

1. In **Settings → Rules → Rulesets**, import [main-ruleset.json](../.github/main-ruleset.json). Alternatively, from the repo root with an authenticated GitHub CLI, run the following once after checking for existing rules.

   ```sh
   gh api repos/ebaaay/intercord/rulesets
   gh api --method POST repos/ebaaay/intercord/rulesets --input .github/main-ruleset.json
   gh api repos/ebaaay/intercord/rules/branches/main
   ```

   Verify the rules are active with no bypass. All changes must use PRs, resolve review threads and pass GitHub Actions checks `client`, `gateway`, `identity`, `storage` and `pr-policy` against an up-to-date base. Block deletion, force pushes and merge commits. Update the required checks when renaming CI jobs.
2. In **Settings → Actions → General**, require approval for workflows from **all outside collaborators**. Inspect workflow changes, dependency scripts, build tools and tests before approving a run. Never use `pull_request_target` to execute fork code. Keep secrets and write tokens away from fork builds.
3. Enable private vulnerability reporting, secret scanning, push protection and Dependabot alerts where available. Check that the [private report form](https://github.com/ebaaay/intercord/security/advisories/new) works from a non-owner account.
4. Test with a small fork PR. Verify the issue forms and PR template appear, the run waits for approval, the merge is blocked pending CI and only the owner can merge. Close the test PR.

## Who can merge

**Solo maintainer.** Leave public contributors on forks. A personal repository collaborator gets write access. The ruleset requires zero formal approvals because GitHub prevents self-approval. The owner manually reviews and merges every outside PR. The required PR policy checks the linked issue, verification table and disclosure for applicable PRs. Reviewers still verify scope, evidence quality and authorship.

**Before adding another writer.** Require one independent approval, dismiss stale approvals and require approval after the most recent reviewable push. Ensure two people can review each sensitive path before requiring code owner reviews. Include workflows, ownership files, release tooling, authentication, transport and lab access. For separate Read, Triage, Write, Maintain and Admin roles, transfer to an organization, set base permissions to None and grant the smallest role needed. Reserve Admin for trusted recovery and settings owners.

## After launch

Use the [maintainer guide](maintaining.md) for issue triage, reviewing fork code, feedback and merge decisions. Recheck the effective rules whenever required jobs change or another writer joins. Verify that private reporting and the linked contact routes still work after a repository transfer.
