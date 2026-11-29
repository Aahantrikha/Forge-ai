# Release readiness status

**Status: NOT PRODUCTION READY.** This is an active release candidate, not a completed production release.

- Branch: `forge/business-owner-delivery-2026-11-29`
- Current code revision: `9a1c52e` plus uncommitted read/search TOCTOU fix and regression tests; release notes updated through this verification pass
- Release objective: complete and independently verify an installable, stable Windows desktop release while preserving `main`.
- Data safety: test databases use temporary directories; never test against `%APPDATA%\Forge AI\forge.db`.
- Release/publish policy: no merge to `main`, remote push, public release, paid model use, or irreversible operation without the Business Owner's required approval.

## Current assessment

The candidate contains the supervised workflow UI and backend, OpenCode hardening, worktree execution, verification and integration controls. Independent source reviews previously found no obvious OpenCode tool bypass and considered the UI a coherent MVP candidate. They did not establish real-model end-to-end acceptance, three-agent coordination, installed-app behavior, or production packaging.

The delivery worktree has installed locked JS dependencies with `npm ci --ignore-scripts`; this intentionally skipped native/package lifecycle scripts. Candidate typecheck, lint and Vite renderer/main/preload build passed; 54 focused unit/UI tests and 27 pipeline/IPC integration tests passed. The full candidate suite reported 89 passed files, 6 failed, 6 skipped; 1,179 passed, 12 failed, 19 skipped, plus one unhandled timeout. Link/reparse-point tests hit Windows sandbox `EPERM`, and a supervisor cleanup test reports a surviving grandchild when taskkill is denied. These are not accepted as a clean suite. The pipeline tests use temporary SQLite/Git fixtures and exercise production composition, including concurrent tasks and recovery. After dependency remediation (`745a231`), `npm audit` reports six moderate findings in build tooling and zero production dependency findings.

The prior `main` check passed typecheck/lint as well, but its full test run was interrupted after repeated local-server, symlink/junction, cleanup, and timeout failures. Independent candidate reviews found an out-of-root hard-link read/search disclosure and a Windows command process-tree shutdown gap; fixes are integrated as `6e09c99` (hardlink guard) and `b33b999` (process handling/ASAR path). A further audit identified a symlink-swap race in reads/search. The candidate now verifies the opened handle's file identity against the canonical in-root path; both injected-handle regression tests pass. The full `forge-tools.test.ts` file has 49 passing tests and one skip; its remaining junction test cannot create a junction under sandbox `EPERM`. OpenCode 1.19.6 was fetched and reports its version; Electron 45 runtime files were installed. Node SQLite loads, but the Electron SQLite rebuild fails because this host has no Visual Studio C++ workload. Structured agent messaging is integrated as `698d89c`. The latest full suite reports 89 passed files, 6 failed, 6 skipped; 1,181 passed, 12 failed, 19 skipped. Eleven failures are link/reparse-point fixture creation denied by sandbox `EPERM`; one timed child-tree case leaves its sentinel when taskkill is denied. `npm run build` completes TypeScript and Vite stages but electron-builder fails compiling the Electron SQLite binding because Visual Studio C++ tools are absent. Installer, installed-app launch, live model acceptance, and a clean Windows run remain open.

## Active work

1. Dependency remediation is integrated; current audit result is six moderate build-tooling findings and zero production dependency findings.
2. Run the integrated hard-link/path-swap/process-tree patches in a Windows environment that permits link creation and child-tree termination; verify the ASAR resolver in a real package.
3. Candidate typecheck, lint and Vite build pass. Targeted path-swap tests pass; the current full suite has 12 environment-blocked failures and needs rerun where link creation and child-tree termination are permitted.
4. Complete only the authorized lifecycle work in this isolated delivery worktree. OpenCode and Electron runtime install succeeded; Electron SQLite binding is blocked by missing Visual Studio C++ tools.
5. Package and exercise the app with an isolated user-data directory and disposable repository; do not touch the real app database.
6. Structured agent send/read tools and task timeline are integrated as `698d89c`; they do not wake sleeping workers. Repeat client acceptance and identify a final release candidate only after other gates close.

## Release gates

Typecheck, lint, candidate tests, production build, Windows packaging, clean-profile launch, restart/recovery, core workflow, concurrency support, security, and independent QA/client acceptance remain open until evidence is recorded in `TEST_MATRIX.md` and `PRODUCTION_READINESS.md`.
