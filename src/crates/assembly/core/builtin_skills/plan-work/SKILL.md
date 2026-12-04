---
name: plan-work
description: Plan a multi-step or cross-owner change before editing or dispatching work.
group: planning
---

# Plan Work

Skip planning for an obvious, localized action. Otherwise:

1. Name the user-visible objective, non-goals, and acceptance evidence. Read the owning contracts and map which surfaces actually run locally, remotely, or in a different worktree.
2. Set ownership and sequencing. Resolve changes to shared interfaces before independent slices; track backward compatibility, upgrades, and what must remain untouched.
3. Decide from repository evidence where possible. Ask only for a decision that materially changes scope or risk; show the alternatives and your recommendation.
4. Verify each behavior at its owning surface, with one integration owner. Keep the plan in task state or chat unless a document is requested. Honor read-only scope; use `FileStats` for inventory and do not write a workspace script as a planning aid.
