# AI assistance in Intercord

A human must own every issue, pull request and review comment. We accept assistance with implementation, testing, translation and editing. We expect the person posting to have done the investigation and to be available to explain and maintain the work through review. This applies to maintainers too.

## What to disclose

State which tools helped and what they did. Cover generated suggestions you accepted, tests, research, documentation, translation and review text. Ordinary formatters, compilers and non-generative spell checking need no disclosure. Write “None” in the PR if you used no AI. For issues or comments, a short note is enough when you used assistance. Update the disclosure if the scope changes.

Good disclosures are specific enough to guide review. For example, a contributor might write one of these.

> Codex suggested the history fixtures. I wrote the assertions and checked the request list against the two routes in the gateway. I ran the history suite and npm test locally. I haven't tried Vesktop.

> I used a translation tool to turn my report into English. The reproduction steps and observations are mine.

“AI helped, everything works” leaves the reviewer guessing. We do not ask for private chat transcripts, account information or a percentage of generated lines.

## Before submitting

1. **Reproduce the problem yourself.** A tool's speculation about a bug is insufficient. For an idea, establish the actual user need and check prior discussions.
2. **Trace the code.** Find the caller, the changed behavior and any downstream effects. Check every API and cited source against the version the project uses. Remove obsolete alternatives, unrelated abstractions and repeated explanations.
3. **Challenge the test.** Identify a plausible wrong implementation that the test would catch. Verify the failure on the original implementation where applicable. Read assertions and fixtures as closely as production code.
4. **Check the evidence.** You may use an agent to run commands. Inspect the output and distinguish observed results from planned checks. Never claim a desktop, web or integration check on the strength of a unit test.
5. **Protect other people's work.** Keep private reports, credentials, private conversations and data you lack permission to share out of external tools. Verify the provenance of unfamiliar code. If you cannot establish permission for a snippet, leave it out.

## What we decline

- Autonomous bots opening issues, posting reviews, claiming work or submitting patches without a responsible human. Maintainer-configured project automation has a separate review path.
- Batches of speculative issues, generic audit reports, cosmetic churn or mechanical rewrites that transfer the investigation to reviewers.
- Pasted model conversations, invented citations, unverified claims about compatibility or test output, and automated replies that do not address the reviewer's question.
- Changes whose author cannot explain the affected behavior, the trade-off or how they checked it without relying on a tool to answer for them.

## How review works

A reviewer may ask why a particular branch is necessary, what would happen if it were removed, or which assertion protects the behavior. Answer in your own words. Diagrams, small examples and translations are welcome. Fluency in English is irrelevant.

A missing disclosure or incomplete test result can usually be fixed on the same PR. A maintainer can close work that lacks an agreed purpose or requires the reviewer to reconstruct the entire change. Deliberate fabrication, spam or repeated evasion may lead to a block under the [code of conduct](CODE_OF_CONDUCT.md).

We base decisions on the submission and the review conversation. Writing style, automated AI scores and unfamiliarity with the project are insufficient grounds for an accusation. If a decision rests on a misunderstanding, point to the relevant commit, reproduction or source on the original thread.
