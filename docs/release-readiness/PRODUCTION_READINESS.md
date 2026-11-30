# Production readiness decision

## Decision

**Not production-ready.** The candidate is an MVP/release candidate only. NSIS installer generation and a disposable candidate-directory install have succeeded. A usable installed-app launch, real-provider end-to-end run, and production acceptance have not been completed.

### 2026-11-30 acceptance delta

Windows install ACL repair was added to NSIS: reset inherited ACLs under `$INSTDIR`, then grant `ALL APPLICATION PACKAGES` read/execute recursively; abort installation on failure. The fresh NSIS install launches with the Chromium sandbox intact. The isolated app logged renderer `did-finish-load`; Client Acceptance verified the preload-backed security state and confirmed Recent Projects/active workspace restore after process restart (`recent-workspaces.json`). History shows its empty state; populated-session persistence remains unverified because no provider request was made. Stale UI copy was corrected to distinguish local SQLite chat/workflow data from recent workspace file storage. Backend review confirms direct Codex App Server and Gemini/Antigravity adapters are absent; Settings correctly reports OpenCode as Available and the others as planned. Full workflows remain unaccepted. Real-provider use, workflow recovery, multi-agent scenarios, upgrade/uninstall, signing and branding remain open.

## Gate status

| Gate | Status | Required evidence |
|---|---|---|
| A — Application stability | Open | Candidate packaged launch, graceful shutdown, persistence, restart, and process cleanup. |
| B — Complete product workflows | Partial / unverified | Exercise goal through approval, assignment, execution, QA, integration, merge, and delivery report in the app. |
| C — Multi-agent reliability | Open | Worker send/read tools, task timeline, active-turn handoff, cross-task broadcasts, inbox pagination, and terminal-recipient rejection are integrated through `8d7abc2`. Verify supported concurrency levels, dependency ordering, cancellation, retry, conflict and recovery in the installed app. |
| D — Security | Partial; runtime acceptance open | Hard-link and opened-handle identity checks are integrated; latest full suite passes, including process-tree cleanup cases with explicit denial reporting. Symlink-specific tests are platform-gated; run those and a packaged adversarial matrix on a suitable Windows host. Do not claim OS sandboxing. |
| E — Data integrity and recovery | Partial / unverified | Candidate migration, crash/restart, idempotency, and data-preservation tests with temporary databases. |
| F — User experience | Candidate considered coherent; live acceptance open | Client reviewer exercises real UI/backend flows and reports defects independently. |
| G — Performance and resources | Open | Measure responsiveness, bounded process count, cancellation, memory, logs, and long-running model failures. |
| H — Windows distribution | Partial; installed launch blocked by host ACL | Universal bundled `node:sqlite` removes the C++ workload requirement. NSIS installer generation succeeds from the normal candidate path; an isolated candidate install succeeds. Launch initializes its isolated DB, but Chromium stops because the install-folder ACL lacks `ALL APPLICATION PACKAGES` read/execute access, and this host denies the ACL grant. The installer is unsigned and uses the default Electron icon. Verify usable launch, workflow, restart/recovery, upgrade/uninstall, icon, and signing on an ordinary Windows install profile. |

## Release rule

Do not call the product production-ready or identify a final release commit until all required gates have evidence, P0/P1 issues are closed, QA/security/client acceptance independently accept the candidate, and Windows packaging and isolated installed-app launch succeed. Preserve `main`; merge, push, or publish only after the Business Owner's required approval.
