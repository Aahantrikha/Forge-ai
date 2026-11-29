# Open release issues

All items remain open until candidate evidence closes them.

| Priority | Issue | Evidence / next action |
|---|---|---|
| P1 | Full acceptance remains open | Refreshed lockfile and candidate checks pass for typecheck, lint and Vite. Latest full suite: 1,181 passed, 12 failed, 19 skipped; 11 link/reparse-point setup failures return sandbox `EPERM`, and one child-tree cleanup test leaves a grandchild alive when taskkill is denied. |
| P1 | Known vulnerable dependency tree | Dependency remediation is committed as `745a231`; current audit has six moderate build-tooling findings, no high/critical, and zero production dependency findings. |
| P1 | Hard-link and path-swap read/search security acceptance | Hard-link guard is integrated as `6e09c99`; audit-driven opened-handle identity check now rejects read/search path swaps, with both injected-handle tests passing. Full hardlink/junction adversarial verification remains open because Windows sandbox link creation returns `EPERM`. |
| P1 | Native SQLite Electron binding and Windows installer are unverified | Authorized candidate-only rebuild attempted. Node SQLite binding loads; Electron ABI rebuild cannot run because no Visual Studio C++ workload is installed. This host also blocked default cache renames; candidate-local caches worked. |
| P1 | Packaged OpenCode executable path may point into ASAR | ASAR resolver and explicit unpack rules are integrated in `b33b999` with unit coverage. Packaged runtime verification remains blocked by the missing Electron SQLite binding. |
| P1 | Cancel/timeout/shutdown process-tree acceptance | Awaited Windows tree termination and shutdown integration are in `b33b999`. Supervisor tests and the initial lifecycle suite passed; after increasing the timed-child fixture to 5s, the focused service suite passed 13/14 because sandbox taskkill cannot terminate the grandchild. Verify on an unblocked Windows host. |
| P1 | No packaged Windows app has been launched from a clean isolated profile | After a successful package build, use a temporary `FORGE_USER_DATA_DIR` and disposable Git repository; verify startup, database initialization, workflow, restart, and shutdown. |
| P1 | Full real-model plan-to-delivery flow has not been demonstrated | Gated provider run needs a configured provider/model and may consume quota. The default UI render tests use mocks. |
| P1 | Multi-agent concurrency and coordination acceptance is incomplete | Test supported one-, two-, and three-agent scenarios, dependency ordering, isolation, cancellation, retries, conflict handling, and recovery. |
| P1 | Security tests are not clean in the Codex Windows sandbox | Prior runs hit loopback fetch, symlink/junction, temp cleanup, and child-process termination restrictions. Rerun in a suitable test environment and preserve actual side-effect evidence. |
| P2 | Signing and public distribution readiness unknown | Inspect packaging output and certificate availability. Do not sign, publish, or claim public distribution readiness without credentials and approval. |
| P2 | Upgrade/uninstall behavior has not been assessed | Test on a disposable Windows profile after packaging; confirm user data is retained and application paths are correct. |
