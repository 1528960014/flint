---
name: commit-push-pr
description: Commit, push, or open a PR only when the user explicitly requests that publishing action.
group: coordination
---

# Commit, Push, PR

1. Confirm which operations the user authorized. Inspect known changes, current branch and remote, verification evidence, and repository publishing rules. Preserve unrelated staged and unstaged changes.
2. Commit only the agreed scope. Follow the repository's subject/body convention; don't invent signoffs, AI or co-author trailers, or tool advertisements. Preserve required author attribution and human signoff.
3. Push only to the authorized remote and branch; never force-push without explicit scope. Open a PR only when authorized. Describe the change, observed verification, remaining risk, and any reviewer action. Report the actual commit, push, and PR outcomes separately.
