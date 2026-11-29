# Release readiness status

**Status: NOT PRODUCTION READY.** This is an active release candidate, not a completed production release.

- Branch: `forge/business-owner-delivery-2026-11-29`
- Last committed revision at status creation: `cab05be` (`docs: update Forge AI MVP handoff`)
- Release objective: complete and independently verify an installable, stable Windows desktop release while preserving `main`.
- Data safety: test databases use temporary directories; never test against `%APPDATA%\Forge AI\forge.db`.
- Release/publish policy: no merge to `main`, remote push, public release, paid model use, or irreversible operation without the Business Owner's required approval.

## Current assessment

The candidate contains the supervised workflow UI and backend, OpenCode hardening, worktree execution, verification and integration controls. Independent source reviews previously found no obvious OpenCode tool bypass and considered the UI a coherent MVP candidate. They did not establish real-model end-to-end acceptance, three-agent coordination, installed-app behavior, or production packaging.

`main` at `ccecb6a` passed `npx tsc --noEmit` and `npm run lint` in the Codex environment. A full test run on that older snapshot was interrupted after repeated local-server, symlink, cleanup, and timeout failures. With a short temporary directory, `tests/unit/security/command-policy.test.ts` passed 11/11 and `tests/unit/opencode/forge-tool-server.test.ts` passed 7/7. The delivery candidate itself has not yet had its dependencies installed or checks run.

## Active work

1. Resolve the audit findings in a dedicated dependency branch; current install reports 24 vulnerabilities (11 moderate, 10 high, 3 critical).
2. Complete isolated hard-link read/search and process-tree/package-path fixes in separate coding worktrees.
3. Run candidate typecheck, lint, focused tests and renderer build; run SQLite-backed suites when the native binding is available.
4. Obtain the pending authorization before running Electron/SQLite/OpenCode lifecycle scripts; do not run them beforehand.
5. Package and exercise the app with an isolated user-data directory and disposable repository; do not touch the real app database.
6. Implement and test structured agent communication/handoffs or record an accepted scope decision; repeat client acceptance and identify the exact release candidate commit.

## Release gates

Typecheck, lint, candidate tests, production build, Windows packaging, clean-profile launch, restart/recovery, core workflow, concurrency support, security, and independent QA/client acceptance remain open until evidence is recorded in `TEST_MATRIX.md` and `PRODUCTION_READINESS.md`.
