# Production readiness decision

## Decision

**Not production-ready.** The current candidate's NSIS installer installs and renders the bundled UI; Client Acceptance verified key empty states and runtime settings. A provider-free backend end-to-end workflow and restart-recovery test passed, but the equivalent installed-app workflow, upgrade/uninstall, signing, and live-provider acceptance have not been completed.

### 2026-11-30 acceptance delta

The security-fixed candidate was rebuilt from `217b452` as `release/candidate-security-20261130` and installed at `work/candidate-security-installed-20261130`. Independent Security review confirmed packaged main/preload hashes match the current build, packaged renderer selection is locked to the bundled file, and `ALL APPLICATION PACKAGES` has inherited read/execute access. Client Acceptance confirmed the exact installed app loaded `app.asar/dist/index.html` and inspected Settings, Projects, Chat, Task Detail, and Approvals. The initial UI inspection showed a pre-existing Recent Project; a second launch used a fresh profile and `VITE_DEV_SERVER_URL=http://127.0.0.1:9`, loaded the bundled renderer, and passed clean-profile UI inspection. The app and installer are unsigned and use the default Electron icon.

Windows install ACL repair was added to NSIS: reset inherited ACLs under `$INSTDIR`, then grant `ALL APPLICATION PACKAGES` read/execute recursively; abort installation on failure. The fresh NSIS install launches with the Chromium sandbox intact. The isolated app logged renderer `did-finish-load`; Client Acceptance verified the preload-backed security state and confirmed Recent Projects/active workspace restore after process restart (`recent-workspaces.json`). History shows its empty state; populated-session persistence remains unverified because no provider request was made. Stale UI copy was corrected to distinguish local SQLite chat/workflow data from recent workspace file storage. Backend review confirms direct Codex App Server and Gemini/Antigravity adapters are absent; Settings correctly reports OpenCode as Available and the others as planned. Full workflows remain unaccepted. Real-provider use, workflow recovery, multi-agent scenarios, upgrade/uninstall, signing and branding remain open.

## Gate status

| Gate | Status | Required evidence |
|---|---|---|
| A — Application stability | Partial | Packaged UI loads in the security-fixed install; verify hostile-env behavior, graceful shutdown, workflow persistence and recovery. |
| B — Complete product workflows | Partial | Provider-free backend end-to-end test covers plan through report, including assignment, execution, QA, integration, merge approval, and recovery. Exercise the equivalent installed-app UI workflow; live-provider acceptance is a separate gated decision. |
| C — Multi-agent reliability | Open | Worker send/read tools, task timeline, active-turn handoff, cross-task broadcasts, inbox pagination, and terminal-recipient rejection are integrated through `8d7abc2`. Verify supported concurrency levels, dependency ordering, cancellation, retry, conflict and recovery in the installed app. |
| D — Security | Partial; adversarial matrix open | Hard-link and opened-handle identity checks are integrated; latest full suite passes, including process-tree cleanup cases with explicit denial reporting. Packaged origin fix passed independent source/artifact review and hostile-env installed launch. Symlink/reparse-point cases remain. Do not claim OS sandboxing. |
| E — Data integrity and recovery | Partial | Provider-free restart-mid-execution test confirms interrupted-attempt recovery in the pipeline harness. Packaged workflow recovery and data-preservation acceptance remain open. |
| F — User experience | Partial | Client Acceptance verified Settings and key empty states on the packaged candidate. Exercise real UI/backend workflows and task history independently. |
| G — Performance and resources | Open | Measure responsiveness, bounded process count, cancellation, memory, logs, and long-running model failures. |
| H — Windows distribution | Partial | NSIS packaging, install, bundled renderer launch, and package ACL verification pass. Verify fresh-profile run, workflow, restart/recovery, upgrade/uninstall, icon, and signing. |

## Release rule

Do not call the product production-ready or identify a final release commit until all required gates have evidence, P0/P1 issues are closed, QA/security/client acceptance independently accept the candidate, and Windows packaging and isolated installed-app launch succeed. Preserve `main`; merge, push, or publish only after the Business Owner's required approval.
