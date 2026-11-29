# Open release issues

All items remain open until candidate evidence closes them.

| Priority | Issue | Evidence / next action |
|---|---|---|
| P1 | Candidate has not been installed or checked directly | Install exact lockfile dependencies in the delivery worktree, then typecheck, lint, test, and build. |
| P1 | Known vulnerable dependency tree | `npm audit` reports 24 findings (11 moderate, 10 high, 3 critical). Dedicated dependency remediation is in progress. |
| P1 | Hard-link read/search disclosure | A read-only security audit found `read_file` and `search_codebase` can follow an in-root hard link to an outside regular file. Regression fix is in progress. |
| P1 | Native SQLite Electron binding and Windows installer are unverified | `postinstall` invokes `scripts/prepare-sqlite.cjs`, which rebuilds `better-sqlite3` for Electron. Earlier project instructions require authorization before rebuilding native SQLite modules. No such rebuild has been run. |
| P1 | Packaged OpenCode executable path may point into ASAR | `spawn()` cannot launch the archived binary; resolve the packaged `app.asar.unpacked` resource and test it in a fresh package. |
| P1 | Cancel/timeout/shutdown may leave command descendants alive | `LocalExecutionService` kills only its direct child. Tree termination must be bounded, awaited, and tested before attempt settlement. |
| P1 | No packaged Windows app has been launched from a clean isolated profile | After a successful package build, use a temporary `FORGE_USER_DATA_DIR` and disposable Git repository; verify startup, database initialization, workflow, restart, and shutdown. |
| P1 | Full real-model plan-to-delivery flow has not been demonstrated | Gated provider run needs a configured provider/model and may consume quota. The default UI render tests use mocks. |
| P1 | Multi-agent concurrency and coordination acceptance is incomplete | Test supported one-, two-, and three-agent scenarios, dependency ordering, isolation, cancellation, retries, conflict handling, and recovery. |
| P1 | Security tests are not clean in the Codex Windows sandbox | Prior runs hit loopback fetch, symlink/junction, temp cleanup, and child-process termination restrictions. Rerun in a suitable test environment and preserve actual side-effect evidence. |
| P2 | Signing and public distribution readiness unknown | Inspect packaging output and certificate availability. Do not sign, publish, or claim public distribution readiness without credentials and approval. |
| P2 | Upgrade/uninstall behavior has not been assessed | Test on a disposable Windows profile after packaging; confirm user data is retained and application paths are correct. |
