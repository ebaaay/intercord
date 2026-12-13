# Reporting a security issue

Use [GitHub's private vulnerability form](https://github.com/ebaaay/intercord/security/advisories/new). You can also open **Security → Report a vulnerability** on the repository. Keep the report, supporting evidence and proposed fix out of public issues, PRs and forks until disclosure is coordinated.

If the button is missing, open a public issue asking only for a private reporting channel. Leave out the affected component, symptoms and reproduction. If credentials are already exposed, revoke or rotate them immediately. Removing a public post cannot invalidate a credential.

## What to report privately

Use the private channel whenever a defect could affect someone else's confidentiality, integrity or access. Examples include the following.

- A community operator receives account information the user did not agree to share.
- A person can read a restricted channel or change messages beyond their granted role.
- Messages or account state from one operator appear under another community.
- A build, deployment tool or release artifact unexpectedly contains private data.

A menu alignment issue or a typo in a setup command can go through the ordinary issue form. If you are unsure about impact, report privately.

## Current scope and support

Intercord is experimental. Fixes target the latest revision of `main`. There are no maintained release branches or guaranteed backports. Include the revision you observed even if you cannot reproduce it on the newest code.

| Surface | Behavior to keep in mind |
| --- | --- |
| Desktop plugin | Opening a community contacts its operator. A lookup can expose the user's IP address. Adding a server to the sidebar alone should make no request. |
| Vencord Web | Builds are read-only and use one configured host. Web requests omit credentials. |
| Phoenix gateway | The sample community is intentional. The gateway is responsible for channel permissions. |
| Private desktop lab | Every installation with the same guest token shares one identity. Those installations can edit the same guest posts. The lab provides no per-person isolation. |

See [client behavior](apps/vencord/README.md) and [deployment assumptions](deploy/README.md). The roadmap describes future features. If a problem appears to belong to a third-party project, use that project's private channel as well and tell us how Intercord is affected.

## What to include

A short, specific report is enough. You do not need to provide a finished fix.

```text
Affected component and commit or build
Client, operating system and relevant configuration
Expected boundary and observed behavior
Who could be affected and under what conditions
Minimal reproduction using synthetic data in an authorized environment
Temporary mitigation, if known
Disclosure constraints and preferred credit, if any
```

Only use systems and accounts you own or have explicit permission to test. Stop if you encounter someone else's private data. Describe the type of information exposed without collecting or forwarding it. Remove authorization headers, guest tokens, private keys, personal identifiers and real messages from all evidence. Avoid full traffic dumps and unredacted screen recordings.

## After submission

The maintainer will use the private advisory to clarify the report, assess the affected versions and agree on any additional checks. A confirmed issue should have a private fix, a regression check and an assessment of whether operators need to rotate credentials or change configuration.

The maintainer and reporter coordinate publication and credit. A public advisory should identify the affected revisions, fixed revision, impact and any operator action. We do not promise a fixed response deadline. Follow up in the original advisory so important context stays together.
