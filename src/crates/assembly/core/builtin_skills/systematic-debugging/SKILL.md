---
name: systematic-debugging
description: Find the cause of unexpected behavior or a failed check before proposing a fix.
group: debugging
license: MIT
---

<!-- SPDX-License-Identifier: MIT; Copyright (c) 2025 Jesse Vincent. Adapted for Flint; see LICENSE. -->

# Systematic Debugging

Do not prescribe a fix before identifying the failure's cause.

1. Preserve the reported error, inputs, environment, and expected behavior. Treat user-observed failures as evidence; do not run the same check to reconfirm them.
2. Read local instructions and the history of the affected boundary. Compare one working path with the failing path and trace the first divergence back to its owner.
3. State one falsifiable hypothesis and use the smallest observation that could disprove it. If it fails, update the hypothesis; don't repeat the same commands or pile on unproven changes.
4. Fix the cause at its owner. Use a consumer-visible regression check when existing coverage would miss it; run the narrow owning verification and report what actually happened.
