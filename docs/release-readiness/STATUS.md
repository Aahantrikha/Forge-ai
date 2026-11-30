# Release readiness status

**Status: NOT PRODUCTION READY.** This is an active release candidate, not a completed production release.

- Branch: `forge/business-owner-delivery-2026-11-29`
- Latest code revision: `217b452`; subsequent branch commits are release-readiness documentation only. An untracked `.test-temp/` directory is present and must not be committed.
- Release objective: complete and independently verify an installable, stable Windows desktop release while preserving `main`.
- Data safety: test databases use temporary directories; never test against `%APPDATA%\Forge AI\forge.db`.
- Release/publish policy: no merge to `main`, remote push, public release, paid model use, or irreversible operation without the Business Owner's required approval.

## Latest acceptance update — 2026-11-30

The current security-fixed installer was built from `217b452` as `release/candidate-security-20261130`, installed at `work/candidate-security-installed-20261130`, and inspected by Security Engineer and Client Acceptance. The packaged main/preload match the build; the renderer loaded from `app.asar/dist/index.html`; Settings and Projects, Chat, Task Detail, and Approvals empty states were accepted. `ALL APPLICATION PACKAGES` has inherited read/execute access. A hostile-environment launch using a fresh `FORGE_USER_DATA_DIR` logged the bundled file load and `did-finish-load`; Security verified the isolated database and log, and Client Acceptance confirmed no Recent Projects and no error state. Backend's provider-free workflow and restart-recovery acceptance tests passed 2 selected cases. The app and installer are unsigned, and the default Electron icon remains; installed-app workflow is still unverified.

NSIS now runs a `customInstall` ACL repair: reset stale inherited ACLs on the installed tree, then grant `ALL APPLICATION PACKAGES` read/execute recursively. A fresh installer build and isolated silent install passed. Earlier installs with only an additive grant continued to fail; the reset-and-regrant install opened the app with a `Forge AI` window and logged `webContents did-finish-load`. Client Acceptance inspected the renderer and navigated to Settings; the preload bridge populated Electron version, IPC count, and security settings. Context isolation and renderer sandbox were enabled, Node integration disabled, and IPC whitelist enforced.

Interactive acceptance is still incomplete. Client Acceptance verified the isolated installed app restores Recent Projects across restart; opening the saved item restores the active workspace. Recent paths persist in `recent-workspaces.json`, separate from SQLite. The History view displays its empty state; cross-restart chat history remains unverified because no provider request was made. The UI's stale local persistence copy has been corrected. Backend audit confirms direct OpenAI Codex App Server and Gemini/Antigravity adapters are absent; their planned labels are accurate. Settings shows OpenCode as Available. Core delivery workflow, workflow recovery, upgrade/uninstall, and real provider execution remain unverified. The installer is unsigned and still uses Electron's default app icon. The candidate is not production-ready.

## Current assessment

The candidate contains the supervised workflow UI and backend, OpenCode hardening, worktree execution, verification and integration controls. Independent source reviews previously found no obvious OpenCode tool bypass and considered the UI a coherent MVP candidate. They did not establish real-model end-to-end acceptance, three-agent coordination, installed-app behavior, or production packaging.

The delivery worktree completed a clean lockfile install (`npm ci --ignore-scripts`: 462 packages, 463 audited). Electron/OpenCode lifecycle installs were run afterward in the candidate. Candidate typecheck and lint pass; Vite and NSIS packaging pass using bundled `node:sqlite`. After the renderer-origin fix the full suite reports **97 files passed, 6 skipped; 1,225 passed, 19 skipped (1,247 total)**. Skips include opt-in real-provider and platform-gated symlink cases. Separate pipeline integration passes 11/11; persistence passes 24/24; pipeline IPC passes 16/16. `npm audit` reports six moderate build-tool findings; `npm audit --omit=dev` reports zero vulnerabilities.

Security fixes include hard-link refusal (`6e09c99`), post-open canonical path and file identity checks (`993bdd4`), Windows descendant cleanup with bounded rescan and explicit failure reporting (`607b2d8`), and packaged renderer-origin locking (`217b452`). Worker messaging supports authenticated paging, cross-task broadcasts, timeline visibility, and rejection of terminal/closed recipients (`8d7abc2`). SQLite uses bundled `node:sqlite`. The security-fixed NSIS installer installs and renders its bundled UI with the required package ACL. Squirrel packaging remains unverified. Real workflow, restart/recovery, signing, and final distribution branding remain open.

## Active work

Latest full-suite evidence is recorded in `TEST_MATRIX.md`. The process cleanup suite passes 15/15, including explicit reporting when the host denies termination; the full suite has zero failures. NSIS generation and install pass; clean-profile hostile-env startup and empty-state UI are accepted. Full workflow, restart/recovery, and coordination acceptance remain open.

1. Dependency remediation is integrated; current audit result is six moderate build-tooling findings and zero production dependency findings.
2. Run installed-app and adversarial link/reparse-point checks in a Windows environment with ordinary package ACL and link permissions; latest full suite has zero failures, but two symlink-specific tests are platform-gated.
3. Candidate typecheck, lint, clean install, full suite, persistence, pipeline, IPC, and unpacked package checks pass.
4. Exercise the provider-free workflow in the installed app where feasible, plus upgrade and uninstall. The candidate installer is unsigned and currently uses the default Electron icon.
5. Package and exercise the app with an isolated user-data directory and disposable repository; do not touch the real app database.
6. Structured agent send/read tools, task timeline, active-turn follow-up, workflow broadcasts, inbox pagination, and terminal receiver checks are integrated through `8d7abc2`. Completed attempts are not resumed by later broadcasts; repeat client acceptance after installed-app and coordination verification.

## Release gates

Typecheck, lint, candidate tests, production build, packaging, hostile-env packaged-file launch, and clean-profile empty-state client acceptance are evidenced. Restart/recovery, core workflow, concurrency support, security adversarial tests, and full QA/client acceptance remain open until evidence is recorded in `TEST_MATRIX.md` and `PRODUCTION_READINESS.md`.
