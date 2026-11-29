# Production readiness decision

## Decision

**Not production-ready.** The candidate is an MVP/release candidate only. No installer build, clean Windows install, installed-app launch, real-provider end-to-end run, or production acceptance has been completed for the candidate.

## Gate status

| Gate | Status | Required evidence |
|---|---|---|
| A — Application stability | Open | Candidate packaged launch, graceful shutdown, persistence, restart, and process cleanup. |
| B — Complete product workflows | Partial / unverified | Exercise goal through approval, assignment, execution, QA, integration, merge, and delivery report in the app. |
| C — Multi-agent reliability | Open | Authenticated worker message tools and task timeline are integrated in `698d89c`. Messages do not wake sleeping workers; verify supported concurrency levels, sender/receiver scope, dependency ordering, cancellation, retry, conflict and recovery in the app. |
| D — Security | Blocked on P1 fixes and runtime acceptance | Hard-link guard and opened-handle identity check for read/search path swaps are integrated; injected-handle regressions pass. Full hardlink/junction adversarial tests cannot run under sandbox `EPERM`; child-tree cleanup fails when sandbox taskkill is denied. Rerun adversarial tests on unblocked Windows. Do not claim OS sandboxing. |
| E — Data integrity and recovery | Partial / unverified | Candidate migration, crash/restart, idempotency, and data-preservation tests with temporary databases. |
| F — User experience | Candidate considered coherent; live acceptance open | Client reviewer exercises real UI/backend flows and reports defects independently. |
| G — Performance and resources | Open | Measure responsiveness, bounded process count, cancellation, memory, logs, and long-running model failures. |
| H — Windows distribution | Blocked | Dependency audit now has six moderate build-tool findings and no high/critical findings; production dependency audit is clean. OpenCode binary and Electron runtime files were installed in the candidate. Electron SQLite rebuild is blocked because Visual Studio C++ workload is absent. Finish packaging fixes, resolve the native binding, then package, install, launch in a clean profile, check upgrade/uninstall, and record signing decision. |

## Release rule

Do not call the product production-ready or identify a final release commit until all required gates have evidence, P0/P1 issues are closed, QA/security/client acceptance independently accept the candidate, and Windows packaging and isolated installed-app launch succeed. Preserve `main`; merge, push, or publish only after the Business Owner's required approval.
