---
name: test-and-review
description: Exercise a risky change or regression and review its consumer-visible contract.
group: coordination
---

# Test and Review

1. Capture a failing consumer-visible case when valid and not already demonstrated. Check the contract, boundary, permissions, data upgrade, and isolation risks; choose the smallest deterministic scenarios that can distinguish correct from incorrect behavior.
2. Prefer existing owning tests or an isolated smoke scenario. Add a regression check only where coverage would miss a plausible consumer-visible bug. Do not pin implementation details, supplant integration proof with mocks, or add compatibility shims to make a broken contract pass.
3. Run the narrow allowed check and read its output. For review, put severity, impact, and path/line evidence first. Separate concrete findings from unverified risks and acknowledge the surfaces not exercised.
