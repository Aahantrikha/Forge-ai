# Production readiness decision

## Decision

**Not production-ready.** The candidate is an MVP/release candidate only. No installer build, clean Windows install, installed-app launch, real-provider end-to-end run, or production acceptance has been completed for the candidate.

## Gate status

| Gate | Status | Required evidence |
|---|---|---|
| A — Application stability | Open | Candidate packaged launch, graceful shutdown, persistence, restart, and process cleanup. |
| B — Complete product workflows | Partial / unverified | Exercise goal through approval, assignment, execution, QA, integration, merge, and delivery report in the app. |
| C — Multi-agent reliability | Open | Structured message broker/handoffs are missing. Implement or obtain an explicit scope decision; then run supported concurrency levels and verify ownership, dependencies, cancellation, retry, conflict, and recovery. |
| D — Security | Blocked on P1 fixes and runtime acceptance | Hard-linked reads/search can disclose out-of-root content. Fix and regression-test; also verify process-tree termination and ASAR executable resolution. Then rerun adversarial tests on Windows. Do not claim OS sandboxing. |
| E — Data integrity and recovery | Partial / unverified | Candidate migration, crash/restart, idempotency, and data-preservation tests with temporary databases. |
| F — User experience | Candidate considered coherent; live acceptance open | Client reviewer exercises real UI/backend flows and reports defects independently. |
| G — Performance and resources | Open | Measure responsiveness, bounded process count, cancellation, memory, logs, and long-running model failures. |
| H — Windows distribution | Blocked | `npm audit` reports 3 critical and 10 high advisories. The OpenCode executable resolves to an ASAR path that `spawn()` cannot launch. Native rebuild authorization is pending. Then package, install, launch in a clean profile, check upgrade/uninstall, and record signing decision. |

## Release rule

Do not call the product production-ready or identify a final release commit until all required gates have evidence, P0/P1 issues are closed, QA/security/client acceptance independently accept the candidate, and Windows packaging and isolated installed-app launch succeed. Preserve `main`; merge, push, or publish only after the Business Owner's required approval.
