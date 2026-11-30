# Open release issues

All items remain open until candidate evidence closes them.

| Priority | Issue | Evidence / next action |
|---|---|---|
| P1 | Full acceptance remains open | Clean lock install, typecheck, lint, unpacked and NSIS packaging, isolated install, and latest full suite pass: 1,199 passed, 0 failed, 19 skipped, 3 pending. Real-provider, usable installed GUI, restart/recovery, and final distribution acceptance remain open. |
| P1 | Known vulnerable dependency tree | Dependency remediation is committed as `745a231`; current audit has six moderate build-tooling findings, no high/critical, and zero production dependency findings. |
| P1 | Hard-link and path-swap read/search security acceptance | Hard-link guard is integrated as `6e09c99`; opened-handle identity verification is in `993bdd4`. Targeted regressions and the latest full suite pass; symlink-specific cases are platform-gated and need a host that permits them. |
| P1 | Installed GUI launch and final Windows distribution acceptance | NSIS installer builds from the normal candidate path and installs into a disposable candidate directory. Launch initializes the isolated DB, then Chromium rejects the app-folder ACL because `ALL APPLICATION PACKAGES` has no read/execute entry; the host denies the suggested ACL change. Installer is unsigned and uses Electron's default icon. Verify install, workflow, restart/recovery, upgrade, and uninstall on a normally provisioned Windows profile, then make signing/branding decisions. |
| P1 | Packaged OpenCode runtime acceptance | OpenCode 1.19.6 is present under `app.asar.unpacked` and runs by version check. Verify an actual packaged workflow after GUI launch is available. |
| P1 | Cancel/timeout/shutdown process-tree acceptance | `607b2d8` adds handle-based bounded rescan and explicit failure status. The focused LocalExecutionService suite passes 15/15 and supervisor suite 10/10; full suite passes. Install/runtime recovery remains unverified. |
| P1 | Agent message lifecycle acceptance | `8d7abc2` preserves broadcast task timelines, rejects direct sends to closed/terminal recipients, and pages worker inboxes beyond 50 messages. Focused tests pass; verify live multi-agent handoffs, restarts, and failure recovery in the installed app. |
| P1 | No usable packaged Windows GUI workflow has been accepted | The unpacked app wrote an isolated database but exited before UI startup because Windows denied Chromium package ACL access. Verify full workflow, restart, and shutdown on a suitable Windows host. |
| P1 | Full real-model plan-to-delivery flow has not been demonstrated | Gated provider run needs a configured provider/model and may consume quota. The default UI render tests use mocks. |
| P1 | Multi-agent concurrency and coordination acceptance is incomplete | Test supported one-, two-, and three-agent scenarios, dependency ordering, isolation, cancellation, retries, conflict handling, and recovery. |
| P1 | Security tests are not clean in the Codex Windows sandbox | Prior runs hit loopback fetch, symlink/junction, temp cleanup, and child-process termination restrictions. Rerun in a suitable test environment and preserve actual side-effect evidence. |
| P2 | Signing and public distribution readiness unknown | Inspect packaging output and certificate availability. Do not sign, publish, or claim public distribution readiness without credentials and approval. |
| P2 | Upgrade/uninstall behavior has not been assessed | Test on a disposable Windows profile after packaging; confirm user data is retained and application paths are correct. |

## Latest acceptance evidence — 2026-11-30

The ACL failure was resolved in an isolated installation by resetting the install tree ACLs and granting `ALL APPLICATION PACKAGES` read/execute recursively. The NSIS `customInstall` hook now performs these steps and aborts if either command fails. A clean installer build and isolated install passed; the app opened, the renderer reached `did-finish-load`, and Client Acceptance navigated to Settings and verified the preload-backed runtime/security values. This closes the launch/preload check only.

Client Acceptance still rejects complete product acceptance. The isolated installed app restored Recent Projects and active workspace after restart; recent paths are stored in `recent-workspaces.json`. History rendered its empty state; populated-session persistence remains unverified because no provider request was made. Backend audit confirms direct OpenAI Codex App Server and Gemini/Antigravity adapters are absent and their planned labels are accurate; Settings marks OpenCode as Available. Core workflow, workflow recovery, multi-agent coordination, real-provider execution, upgrade/uninstall, signing, and final branding remain open. The candidate remains NOT PRODUCTION READY.
