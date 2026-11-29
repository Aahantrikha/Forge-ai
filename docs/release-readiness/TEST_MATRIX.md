# Release test matrix

This matrix distinguishes checks on `main` from checks on the delivery candidate. A result on `main` is not candidate acceptance.

| Gate | Scope / command | Result | Evidence / limitation |
|---|---|---|---|
| Candidate dependency install | `npm ci --ignore-scripts` | Passed, scripts skipped | 548 packages added, 549 audited. This does not validate native SQLite rebuild or packaging. `npm audit` reported 24 findings (11 moderate, 10 high, 3 critical). |
| Candidate typecheck | `npx tsc --noEmit` | Passed | Ran from delivery worktree. |
| Candidate lint | `npm run lint` | Passed | Ran from delivery worktree. |
| Candidate focused unit/UI suite | 5 named unit test files | Passed, 54/54 | Forge tool server, execution profiles, UI acceptance render, model picker, and plan merge. No native SQLite needed. |
| Candidate unit/integration full suite | `npm test` | Pending | Default tests should use temporary DB/repositories; classify sandbox network and reparse-point limits. |
| Candidate security tests | OpenCode matrix, command policy, approval/integration tests | Pending | Confirm no actual side effects on rejection. |
| Candidate renderer/Electron bundle | `npx vite build` | Passed | Built renderer, main and preload. Two non-fatal Zod PURE-annotation warnings. |
| Production package | `npm run build` | Pending | Requires the approved Electron native rebuild; no rebuild performed yet. |
| Clean-profile app launch | Packaged app + `FORGE_USER_DATA_DIR` | Pending | Do not use the normal profile. |
| Restart and recovery | Isolated app/profile | Pending | Confirm workflow recovery and no orphan processes. |
| Real-model pipeline | Gated `real-pipeline.test.ts` | Pending | Requires provider authorization/credentials and may use quota. |
| Main baseline typecheck | `npx tsc --noEmit` at `ccecb6a` | Passed | Historical baseline only; not candidate evidence. |
| Main baseline lint | `npm run lint` at `ccecb6a` | Passed | Historical baseline only; not candidate evidence. |
| Main baseline focused command-policy test | `tests/unit/security/command-policy.test.ts` | Passed, 11/11 | Short temp path used to avoid Windows sandbox path-length issue. |
| Main baseline Forge tool server test | `tests/unit/opencode/forge-tool-server.test.ts` | Passed, 7/7 | Local bridge unit tests. |
| Main baseline full suite | `npm test` at `ccecb6a` | Interrupted / failed checks | Stopped after >3 minutes due sandbox fetch failures, symlink/junction `EPERM`, cleanup errors and timeouts. Not a pass. |
| Main baseline OpenCode server supervisor | `tests/unit/opencode/server-supervisor.test.ts` | Failed in sandbox, 0/6 | Fixture cleanup hit `EPERM`; tests reported child PIDs still alive, absent on subsequent process check. |
