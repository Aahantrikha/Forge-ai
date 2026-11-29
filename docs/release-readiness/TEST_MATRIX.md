# Release test matrix

This matrix distinguishes checks on `main` from checks on the delivery candidate. A result on `main` is not candidate acceptance.

| Gate | Scope / command | Result | Evidence / limitation |
|---|---|---|---|
| Candidate dependency install | `npm ci --ignore-scripts` after refresh | Passed, scripts skipped | 490 packages added, 491 audited. `npm audit` reports 6 moderate build-tool findings; production dependency audit reports 0. |
| Candidate typecheck | `npx tsc --noEmit` | Passed after dependency refresh | Ran from delivery worktree with TypeScript 5.9.3. |
| Candidate lint | `npm run lint` | Passed after dependency refresh | ESLint 8.57.1. |
| Candidate focused unit/UI suite | 5 named unit test files | Passed, 54/54 | Forge tool server, execution profiles, UI acceptance render, model picker, and plan merge. No native SQLite needed. |
| Candidate pipeline/IPC integration | `full-pipeline.test.ts` + `pipeline-ipc.test.ts` | Passed, 27/27 | Production composition and IPC; temp SQLite/repos, real Git worktrees, real `node check.js`; includes concurrency, merge approval, recovery, pause/resume/cancel, conflict/report. 182 seconds. |
| Candidate unit/integration full suite | `npm test` | Failed in current environment | 89 files passed, 6 failed, 6 skipped; 1,165 passed, 14 failed, 19 skipped. Failures were mainly Windows sandbox `EPERM` for hardlink/junction tests and OpenCode child cleanup; prior to integrated runtime fixes. |
| Candidate full suite after dependency refresh | `npm test -- --reporter=dot` | Interrupted after ~10 minutes, no summary | Vitest 4.1.12 run used `TEMP` inside the ESM project, so extensionless CommonJS supervisor fixtures loaded as ESM; stopped without summary. Not valid acceptance evidence. |
| Candidate supervisor tests, valid sibling TEMP | `npx vitest run tests/unit/opencode/server-supervisor.test.ts --reporter=verbose --testTimeout=15000` | Failed, 1/7 | Before runtime patch: taskkill was denied; test children remained live past 10s and fixture cleanup hit EPERM. |
| Candidate lifecycle tests after runtime patch | supervisor + LocalExecutionService focused run | Passed, 24/24 | Includes Windows child cleanup, authenticated server checks, timeout/cancel descendant handling, and async dispose. |
| LocalExecutionService test after timeout-fixture adjustment | `npx vitest run tests/unit/execution/local-execution-service.test.ts --reporter=verbose --testTimeout=15000` | Failed, 13 passed, 1 failed | Increased startup timeout to 5s; the grandchild wrote its sentinel after timeout because taskkill is denied in sandbox. Other 13 service tests passed. Full suite has not yet been rerun with the test timeout adjustment. |
| Candidate security/messaging targeted suite | six focused test files | 176 passed, 5 failed, 1 skipped | Failures were all hardlink/junction creation denied by sandbox (`EPERM`). Messaging send/read, IPC list/timeline, tool permissions and UI refresh cases passed. |
| Candidate read/search path-swap regressions | Injected outside file handle for authorized in-root pathname | Passed, 2/2 | `read_file` rejects a mismatched opened handle; `search_codebase` skips it. Tests avoid creating symlinks, which this sandbox forbids. |
| Candidate forge-tools unit file after TOCTOU fix | `npm test -- --run tests/unit/opencode/forge-tools.test.ts --reporter=dot` | 49 passed, 1 skipped, 1 failed | Only failure is junction fixture creation denied by sandbox (`EPERM`). Both new path-swap tests passed. |
| Candidate current typecheck and lint | `npx tsc --noEmit`; `npm run lint` | Passed | Executed after the read/search TOCTOU fix. `npm run typecheck` is not a defined package script. |
| Candidate full suite after runtime/message patch | `npx vitest run --reporter=dot` | Failed, 89 passed files, 6 failed, 6 skipped | 1,179 passed, 12 failed, 19 skipped; 1 unhandled timeout. Remaining classes: denied hardlink/symlink/junction fixtures and a grandchild sentinel surviving when sandbox taskkill fails. |
| Candidate full suite after path-swap fix | `npm test -- --reporter=dot` with `TEMP`/`TMP` in sibling work folder | Failed, 89 passed files, 6 failed, 6 skipped | 1,181 passed, 12 failed, 19 skipped. Eleven failures are denied hardlink/symlink/junction setup (`EPERM`); one is grandchild survival when taskkill is denied. No unhandled error was reported in this run. |
| Candidate security tests | OpenCode matrix, command policy, approval/integration tests | Pending | Confirm no actual side effects on rejection. |
| Candidate renderer/Electron bundle | `npx vite build` | Passed after dependency refresh | Built renderer, main and preload using Vite 6.4.6. Two non-fatal Zod PURE-annotation warnings. |
| Candidate Node SQLite and OpenCode binary | `npm rebuild better-sqlite3`; OpenCode postinstall | Passed | Node SQLite binding loads; OpenCode reports 1.19.6. |
| Electron SQLite binding | `@electron/rebuild` | Blocked by host | Fails: no Visual Studio C++ workload. No Electron ABI `.node` binding produced. |
| Electron runtime install | `node node_modules/electron/install.js` | Passed | Electron runtime files downloaded into candidate; candidate-local cache used after default cache rename failed with EPERM. |
| Production package | `npm run build` | Failed at native rebuild | TypeScript and renderer/main/preload bundle passed; electron-builder could not compile better-sqlite3 for Electron 45.5.0 because no Visual Studio C++ workload is installed. |
| Clean-profile app launch | Packaged app + `FORGE_USER_DATA_DIR` | Pending | Do not use the normal profile. |
| Restart and recovery | Isolated app/profile | Pending | Confirm workflow recovery and no orphan processes. |
| Real-model pipeline | Gated `real-pipeline.test.ts` | Pending | Requires provider authorization/credentials and may use quota. |
| Main baseline typecheck | `npx tsc --noEmit` at `ccecb6a` | Passed | Historical baseline only; not candidate evidence. |
| Main baseline lint | `npm run lint` at `ccecb6a` | Passed | Historical baseline only; not candidate evidence. |
| Main baseline focused command-policy test | `tests/unit/security/command-policy.test.ts` | Passed, 11/11 | Short temp path used to avoid Windows sandbox path-length issue. |
| Main baseline Forge tool server test | `tests/unit/opencode/forge-tool-server.test.ts` | Passed, 7/7 | Local bridge unit tests. |
| Main baseline full suite | `npm test` at `ccecb6a` | Interrupted / failed checks | Stopped after >3 minutes due sandbox fetch failures, symlink/junction `EPERM`, cleanup errors and timeouts. Not a pass. |
| Main baseline OpenCode server supervisor | `tests/unit/opencode/server-supervisor.test.ts` | Failed in sandbox, 0/6 | Fixture cleanup hit `EPERM`; tests reported child PIDs still alive, absent on subsequent process check. |
