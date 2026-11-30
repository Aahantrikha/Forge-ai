# Forge AI Production Readiness Checkpoint

Updated: 2026-11-30

## Resume here

The latest integrated verification change is `cabfce3` on `forge/business-owner-delivery-2026-11-29`. Release is on hold. The installer at `217b452` has an open file-ownership defect. Only disposable workflow repositories were integrated during acceptance.

- Client Acceptance rejected installed workflow `def13f73-0068-4c58-8e02-664d66de4fcb` in `../forge-installed-live-fb2102a7`. Task Detail displayed the one-file diff and independent review confirmed the five bytes `HELLO`. Both unlisted verification executables were accepted during profile setup and refused during execution. The task failed, the source project stayed untouched and the verifier refusal reason was missing from the UI. An earlier attempt exposed a built-in worker with incompatible write permissions.
- The candidate validates each verifier with the execution command policy before saving or approving a profile. A command refused at run time retains the original task commit for review. The coordinator waited for corrected approval, then reached integration with one worker attempt in the focused pipeline test. TypeScript and lint passed. The available/missing-verifier and out-of-scope-argument tests passed. The complete Windows suite is recorded separately when finished.
- Real OpenCode workflow `b695bd2d-8e1e-44c4-bafc-32b93aeee63f` finished in 134.9 seconds with three distinct workers, independent reviews and three byte-for-byte checks on merged commit `05886032dec387287084e4611edb206de1fb6819` in a disposable repository. Two native tool requests were refused by the mediator. The test supplied confirmations. Logs and Vitest JSON are under `C:/Users/AahanTrikha/Documents/Codex/fai-temp/three-worker-SNstn7`.
- The next installed GUI retest uses the disposable repository `../forge-installed-retest-820473c4/demo` at `8f62db9`. Register the project, save and approve `node check.cjs` after creating the plan, use the custom docs-writer profile, then inspect the diff, approve the disposable merge and inspect the final report. The verifier checks the exact five output bytes.
- The populated fixture manifest is `.test-temp/forge-w-46lALc/installed-acceptance-fixture.json`. Two launches and graceful exits of the installed Windows build preserved workflow `9c93d428-6613-4a1c-a44b-683bd3b8b60f`, three completed tasks, their original successful attempt IDs and the integration awaiting merge approval. SQLite quick checks passed on both launches. Compare `work/installed-profile-reopen.json` with the fixture manifest. These were restarts after a normal exit. Automated interrupted-workflow recovery has separate coverage.
- Closing the earlier client acceptance app through its window terminated all six processes sampled in its tree, including OpenCode. Evidence is in `../forge-installed-live-fb2102a7/shutdown.json`.
- Security owns the NSIS hooks. A disposable-identity packaging test is in `tests/packaging/windows-lifecycle.cjs`. The first compile stopped because the custom NSIS include referenced LogicLib before it was loaded. Preserve the real application registration and shortcuts during all lifecycle tests. QA and Client Acceptance must review the integrated release candidate independently.
- Local runtime evidence for the older installed build includes 24 samples over roughly two minutes in `../forge-installed-live-fb2102a7/resource-samples.json`. Six processes were observed, including one OpenCode process. Their summed working sets ranged from about 905 to 1,172 MiB, including shared pages. A longer run and exit checks remain open.

## Current state

- Candidate branch: `forge/business-owner-delivery-2026-11-29`
- Candidate worktree: `work/ForgeAI-delivery`
- The installed renderer reviewed below was built at `217b452`. The newer app at `7e0de88` has an unpacked Windows build in `release/workflow-7e0de88`.
- Release is blocked. The NSIS package at `217b452` can change ACLs or remove unrelated content under a selected installation folder. Security is correcting the hooks. Only the temporary acceptance repositories have been merged during testing.

## Live workflow and package work

- The real pipeline test used OpenCode's DeepSeek V4.1 Flash Free with an empty identity directory, a disposable two-file project and scripted confirmations. Both workers completed, both independent reviews passed, and the expected Git contents were verified after merge. Workflow `abdb4d8a-ae7b-4b03-9499-4649dca0888a` finished in 45.3 seconds with merge commit `64c4254397b220e38bf552e92b9d60ea37495c6e` in the disposable repository.
- Linux Node 24 Docker run against `3f8dacd`: `npm ci --ignore-scripts` succeeded and all 57 Forge tools and path guard tests passed, including filesystem link cases.
- Later candidate changes bound the diagnostic log to two generations, export the existing Forge mark for the native window and Windows package, render report tables and give expandable activity rows a keyboard control. Source for these changes ends at `7e0de88`.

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

1. Client Acceptance is exercising the installed UI with the disposable `work/forge-installed-live-fb2102a7/demo` repository. Backend is preparing a populated fixture for independent inspection of diffs, approvals and the report.
2. Independently review and verify the installer fix. Run the versioned lifecycle check using a unique QA app identity for both installers. Verify retained user data, unrelated files, shortcut scope and uninstall registration.
3. Continue independent Backend, Security, Frontend, and Client Acceptance review as each gate becomes actionable. Preserve `main`; do not merge or publish without owner approval.
4. Update the checkpoint with each verified result and keep production readiness marked **NOT READY** until all required gates pass.

## Remaining production gaps

- Direct Codex App Server and Gemini Antigravity provider/auth adapters are not implemented; OpenCode is the only available provider integration.
- Both provider-free recovery and a live two-task backend workflow passed. The complete installed UI journey and packaged workflow recovery still need independent evidence.
- Signing, upgrade/uninstall behavior, distribution validation, and broader release operations still require verification.
