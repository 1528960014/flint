---
name: verify-before-completion
description: Verify the actual result before declaring a change complete, fixed, or passing.
group: coordination
license: MIT
---

<!-- SPDX-License-Identifier: MIT; Copyright (c) 2025 Jesse Vincent. Adapted for Flint; see LICENSE. -->

# Verify Before Completion

Evidence precedes a completion claim.

1. Identify the narrow owning scenario that proves the claim. Choose the surface that consumes the change, not just a build that happens to compile it.
2. Run the permitted check covering the final behavior. Read output and exit status; look for skips, partial results, wrong targets, or activity on the controller rather than on the owning host.
3. Match the report to the evidence. Separate passed, failed, skipped, and untested surfaces. Don't rerun a user-observed failure to establish that it occurred. If a check is forbidden or unavailable, report that limitation rather than substituting a weaker claim.
