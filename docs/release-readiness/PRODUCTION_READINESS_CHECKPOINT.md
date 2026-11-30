# Forge AI Production Readiness Checkpoint

Updated: 2026-11-30

## Current state

- Candidate branch: `forge/business-owner-delivery-2026-11-29`
- Candidate worktree: `work/ForgeAI-delivery`
- Current branch HEAD: `b0b824b docs: update Forge AI release readiness evidence`; latest code commit: `217b452 fix: lock packaged renderer to bundled origin` (the reviewed installer was built from this code commit).
- `main` remains untouched. No merge, push, publication, or provider/API call has occurred.
- Production readiness: **NOT READY**. A fresh installer exists and the visible app was accepted on the security-fixed package, but adversarial runtime, end-to-end workflow, upgrade/uninstall, signing, and provider acceptance remain open.

## Completed in the current pass

- Added bounded workflow message history paging (50 rows per page) while preserving the existing unpaged API and worker inbox cursor.
- Task Detail now shows workflow-wide messages, cross-task labels, older-page loading, and resets pagination state on workflow switch.
- Message page merging preserves database insertion order even if the system clock moves backwards; a regression covers this.
- Added repository, IPC, renderer client, and UI tests for pagination and copy claims.
- Added a concurrent sibling recovery regression.
- Removed a stale Settings header claim about future SQLite preferences storage.
- Independent security review found no confirmed paging bypass. Focused security coverage: 77 passed/1 skipped; paging review: 34/34 and IPC validation: 10/10.
- A later package review found a release-blocking origin flaw: the packaged app could honor `VITE_DEV_SERVER_URL` and load a remote initial page with the privileged preload. Source mitigation now forces packaged builds to the bundled file and permits only credential-free loopback HTTP in unpackaged development. Security Engineer independently reviewed source, package, and the hostile-environment runtime log with no code gap found. Seven focused tests, TypeScript, ESLint, diff check, and the corrected full suite passed.
- Client Acceptance previously confirmed the pre-fix candidate launches and identified a stale Settings persistence claim; that copy has since been fixed and a regression added. The separate acceptance evidence for the corrected candidate is below.

## Latest package and client acceptance — 2026-11-30

- Rebuilt from `217b452` as `release/candidate-security-20261130` and installed to `work/candidate-security-installed-20261130`. NSIS installer: `Forge AI-Windows-0.1.0-Setup.exe` (184,846,083 bytes); installed `resources/app.asar` is 12,638,819 bytes.
- Security Engineer confirmed the installed packaged `main.js` and `preload.mjs` hashes match the current build. Packaged startup selects the bundled renderer; Electron sandbox and context isolation are enabled; Node integration is disabled; the preload exposes the typed `forgeAI` bridge. `ALL APPLICATION PACKAGES` has inherited read/execute access on the installed tree and bundled OpenCode executable.
- Client Acceptance used the actual installed executable and confirmed the renderer loaded from the packaged `resources/app.asar/dist/index.html`. Settings showed the runtime security posture and accurate local persistence copy. Projects, Chat, Task Detail, and Approvals showed clear prerequisites and empty states; no provider was invoked and no workflow was created.
- `Get-AuthenticodeSignature` reports the app executable `NotSigned`; the installer is unsigned as well. The current installer also uses the default Electron icon.
- The malicious-environment runtime check (`VITE_DEV_SERVER_URL=http://127.0.0.1:9`) passed against the exact installed candidate using a new `FORGE_USER_DATA_DIR` under `fai-temp/candidate-security-hostile-profile-20261130`. `electron-debug.log` records `Loading file: ...app.asar/dist/index.html` and `webContents did-finish-load`; no dev-server URL was loaded. The profile contains a newly initialized isolated `forge.db`. Security independently confirmed the log and profile isolation; Client Acceptance confirmed fresh empty-state rendering with no recent projects or load error.
- Frontend Engineer review found no additional UI defect; the UI suite passed 13 files / 196 tests. Backend Engineer is continuing its assigned release/backend review.

## Verification

- Integrated paging/persistence/repository/IPC/recovery run: 44/44 passed.
- TypeScript, ESLint, and `git diff --check`: passed after the source corrections.
- Full suite previously reported 95 files passed, 6 skipped; 1 failure (1,217 passed, 19 skipped, 1 failed). The failure was the pipeline restart recovery test under workspace-local temp: the fixture `check.js` inherited the app's `type: module` package scope while using CommonJS `require`.
- Backend added a minimal `type: commonjs` package.json to the independent temporary pipeline repository. The exact restart test passed in 29 seconds; execution/recovery tests passed 9/9; the complete `tests/integration/pipeline/full-pipeline.test.ts` file passed 11/11 in 260.57 seconds.
- The corrected full suite passed: **96 files passed, 6 skipped; 1,218 tests passed, 19 skipped (1,240 total)** in 274.69 seconds.
- `release/candidate-20261130` was built before the renderer-origin fix and must not be distributed. The corrected installer is `release/candidate-security-20261130`.

## Active specialist work

- Backend Engineer: full pipeline file passed 11/11 and test fixture isolation is fixed.
- Frontend Engineer: bounded timeline, Settings copy, and final UI review completed.
- Security Engineer: independently reviewed the packaged security-fixed artifact and hostile-environment runtime log; no code gap found. Signing/trusted-publisher verification remains open.
- Client Acceptance: partial acceptance of the exact security-fixed install completed; a disposable end-to-end workflow fixture is still needed.

## Next exact actions

1. Complete independent Security review of the clean-profile hostile-environment launch.
2. Create or prepare a disposable local workflow fixture and verify plan, assignment, execution, timeline, approval, recovery, and integration behavior without contacting a paid/live provider unless its credential and cost are explicitly authorized.
3. Verify upgrade/uninstall, installer metadata, and code-signing/distribution requirements; the current build is unsigned and uses the default icon.
4. Continue independent Backend, Security, Frontend, and Client Acceptance review as each gate becomes actionable. Preserve `main`; do not merge or publish without owner approval.
5. Update the checkpoint with each verified result and keep production readiness marked **NOT READY** until all required gates pass.

## Remaining production gaps

- Direct Codex App Server and Gemini Antigravity provider/auth adapters are not implemented; OpenCode is the only available provider integration.
- Full end-to-end workflow, multi-agent execution, and live provider run were not exercised; credential availability/cost approval is not assumed.
- Signing, upgrade/uninstall behavior, distribution validation, and broader release operations still require verification.
