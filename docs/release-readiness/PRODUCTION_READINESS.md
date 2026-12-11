# Production readiness decision

The owner chose public source collaboration and deferred Windows binary distribution. The [readiness checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) records current evidence and open gates. The decisions below apply to the revisions and dates listed.

## Current decision — December 11, implementation `4966803`

**Acceptance update:** the resumed bounded run on this candidate completed both workers and integration, reached `awaiting_merge_approval`, and closed normally with SQLite integrity intact. [Live evidence](evidence/live-writer-verifier-4966803.json). The pending/interrupted live-run description below is superseded by this result; remaining readiness limits are recorded at the top of the checkpoint.

**HOLD / NOT PRODUCTION READY.** The current source supplies the recorded worker model and applied profile limits to independent review, and refuses review when durable worker identity is missing. TypeScript, lint, 57 focused reviewer/verification tests, and a separate verification integration run (57 passed, one live-provider test skipped) passed. Independent Security accepted the scoped change. The Windows package rebuilt in the existing output directory; QA matched its packaged main process to the compiled source. Exact artifact hashes are in the [checkpoint](PRODUCTION_READINESS_CHECKPOINT.md).

Live acceptance remains incomplete. The earlier `e33d2a8` candidate completed the writer → dependent-verifier journey. The later `1feec94` package wrote the correct five-byte file but its reviewer lacked model and budget evidence, blocking the verifier. The corrected `4966803` candidate was launched after the owner approved one bounded run, then desktop control was stopped with Escape before a new workflow was created. That execution authorization remains unused; desktop control requires the owner's request to resume. Reuse the running unpacked app and retained disposable profile when permitted.

The latest installer lifecycle evidence belongs to `1feec94`, while the current package has build and archive-linkage checks. Saved-screen checks, renderer fixtures, the native cache helper, and earlier live workflows each retain their documented limits. They do not establish complete current-candidate acceptance. Project licensing and Windows binary distribution remain deferred by the owner. Preserve product `main`, the pending merge boundary, and existing QA data.

## Historical decision — 2026-12-04

**HOLD / NOT PRODUCTION READY.** The owner-approved disposable installed workflow started. Its file-only writer produced exact `HELLO` and passed the approved `node check.cjs` check, but independent review lacked Forge-owned process evidence and marked three criteria unclear. A retry produced an invalid review response, failed the writer and blocked the dependent verifier. Backend correction, independent Security/QA review, exact-source verification, rebuild and complete installed acceptance are required. The prior package hashes and lifecycle passes remain evidence for source `6ef2f6a` only. The app/setup are unsigned; owner distribution posture is still open. No product or demo `main` merge or publication occurred.

## Historical continuation — 2026-12-04, source `6ef2f6a`

**HOLD / NOT PRODUCTION READY.** The current-source installed disposable app opened the copied isolated profile and visibly showed the saved `demo` project, two-level writer → verifier workflow and file-only writer assignment. It has not run a task: the verifier is unassigned, its exact `node check.cjs` command access awaits action-time confirmation, and the app requires renewed plan approval before execution. Independent Client Acceptance gives the installed shell/profile restore a partial pass and withholds final sign-off until active logs, exact output, review, diff, report and the merge approval boundary are observed.

An uninterrupted fresh random-identity Windows lifecycle passed exit 0 on `forge-qa-4075c7fd`, including install, upgrade, renderer launches, SQLite integrity, refusal guards, scoped uninstall and retention. Security independently verified the proof and classified the earlier separate `icacls locales` exit `0xC000013A` as a control-interrupted test anomaly; its exact signal source is unknown. Independent QA rechecked exact package hashes, suite/build logs, ASAR linkage, the fresh lifecycle, SQLite profile state and clean demo `main`, and gives a scoped pass while withholding final workflow acceptance. Installer guards remain intact. The setup and app are unsigned, and the owner has not selected a distribution posture. Product `main` remains untouched; no merge or publication is authorized. Full evidence and next actions are in [the checkpoint](PRODUCTION_READINESS_CHECKPOINT.md).

### Archived previous decision

## Historical decision — 2026-12-03, source `6ef2f6a`

**HOLD / NOT PRODUCTION READY.** The combined live-log UI, cancellation, and indexed backend paging changes passed independent focused QA/Security review, 82/82 combined focused tests, TypeScript, lint, the full serial suite (102 files passed, 7 skipped; 1,276 tests passed, 20 skipped, 3 quota-gated pending, 0 failed), the Windows package build, and a fresh random-identity native lifecycle. Exact package hashes and proof paths are in [STATUS.md](STATUS.md) and [TEST_MATRIX.md](TEST_MATRIX.md). The only later commit `ae8e776` changes a misleading test title and passed that test file 8/8; application code and package are unchanged.

The installed active-model writer→dependent-verifier journey on the **new** package is still unaccepted. The prior-source isolated profile retains an approved plan and one file-only writer assignment, with no verifier grant or execution. Action-time approval for the exact `node check.cjs` verifier command remains pending. Independent QA/Client acceptance must inspect the completed new-package journey; the unsigned distribution choice and v3 installer anomaly disposition also remain open. No merge to product `main` or publication is authorized.

### Archived previous decision

## Historical decision — 2026-12-02, source `1478ee5`

**HOLD / NOT PRODUCTION READY.** The corrected installer source `1478ee5046823bf5a02ceb5349db3eb103a50216` passed focused tests (15/15), TypeScript, lint, diff check, build, the full serial suite (1,266 passed, 20 skipped, 3 gated pending in that run; 0 failed), fresh random-identity Windows lifecycle, and later opt-in live OpenCode hardening and one-, two- and three-worker pipeline tests. Independent Security passed the final source/package review with stated limits. The final-source package is unsigned; exact hashes and evidence are in [STATUS.md](STATUS.md) and [TEST_MATRIX.md](TEST_MATRIX.md). The installed QA app has an approved plan and assigned file-only writer, but no verifier profile or task execution. Pending gates are action-time verifier permission, complete installed GUI client acceptance, independent QA/client sign-off, distribution choice, and disposition of the nonreproduced v3 install anomaly. Preserve product `main`; do not merge or publish.

### Archived earlier decision

The remaining sections are the superseded `4133f97` package record.

**Decision on 2026-12-02: HOLD / NOT PRODUCTION READY.** Application-source commit is `4133f97de916338c815b469399871deeff02e86c`. Current focused UI (9/9), typecheck, lint, diff check, build, and native random-identity lifecycle passed. The exact-source full serial suite passed: 102 files passed, 7 skipped; 1,263 passed, 20 skipped; 3 quota-gated pending; 0 failed assertions; 1,286 total; wall time 1,054.94 seconds and Vitest time 1,051.52 seconds. Security's current-package ASAR code-linkage comparison passed. The v3 first-install NSIS exit 2 remains an unexplained reliability anomaly despite successful recovery and non-reproduction in later probes. Exact-source GUI plan `fd083543-2de1-4071-9a64-4c6c6233942e` has a saved file-only writer profile; both tasks are pending/unassigned until action-time owner confirmation of verifier `node check.cjs`, and no task has executed. The prior v4 app was normally closed, with zero matching app/OpenCode processes, and its profile was retained. Final client acceptance and signing/distribution remain open. Setup and app are unsigned.

| Gate | Current evidence | Still required |
|---|---|---|
| Source verification | Exact-source suite passed on application-source commit `4133f97de916338c815b469399871deeff02e86c`: 102 files passed, 7 skipped; 1,263 passed, 20 skipped; 3 quota-gated pending; 0 failed assertions; 1,286 total. | Wall time 1,054.94 seconds; Vitest time 1,051.52 seconds. Logs/JSON/run summary: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/vitest-exact-4133f97-20261202/`. Focused UI 9/9, typecheck/lint/diff/build also passed. |
| Final package | `npm run build` passed on application-source commit `4133f97`. | Setup 184,805,492 bytes, SHA-256 `D50B18D41A0E62E4EA4BB02880D0785EA6E938D77EED3CC9C78926EABED235CE`, `NotSigned`; app 250,417,152 bytes, SHA-256 `900DB9E93CCDE628062BF5E4BCA757DB2CEB0371B794A083DA17F3BC8336921B`, `NotSigned`; ASAR 12,395,910 bytes, SHA-256 `E734B3AF5FBE6FDA609F26D7510D2C6FB702AFA717EA926A9A669540DC39A95D`. Current ASAR code linkage is Security-confirmed; exact-package QA/client sign-off and unsigned distribution decision remain open. |
| Windows lifecycle | Passed on fresh random identity `forge-qa-3074cf79` (GUID `3074cf79-66fa-4420-9a37-20c9f6403c58`). | Evidence: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/forge-installer-final-label-20261202/forge-installer-HXyeOB/lifecycle-passed.json`. Keep the v3 post-registration exit-2 incident as an unexplained reliability anomaly. |
| v3 installer incident recovery | Both GUID-specific HKCU install/uninstall registrations existed after the initial status 2; same-identity retry to another folder refused; in-place 0.1.1 upgrade succeeded; registered uninstaller exited 0, cleared both keys, and removed its target. | Initial exit-2 root cause is still unknown; preserve the sequence as a reliability anomaly for final review. |
| Packaged persistence | Passed as a scripted technical check on the same v4 0.1.1 installed identity: three hidden packaged launches/graceful exits; SQLite quick check ok; before/after snapshots exactly match; no lingering app process. | This does not close GUI acceptance. Fixture: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/installed-fixture-final-20261202/forge-w-qmQvLS`. |
| Package code linkage | Security compared application-source commit `4133f97` default package with fresh random-identity QA 0.1.0 and 0.1.1 packages: 806 entries each, 805/806 SHA-256 matches; only intentional `package.json` identity metadata differs. | App-code linkage is confirmed. Evidence: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/forge-installer-final-label-20261202/forge-installer-HXyeOB/asar-comparison.json` and `asar-comparison-0.1.1.json`. This does not close GUI/client acceptance or unsigned distribution. |
| Installed workflow | Exact-source QA app has approved plan `fd083543-2de1-4071-9a64-4c6c6233942e` and saved file-only writer profile; both tasks pending/unassigned, no execution. | Obtain action-time confirmation for `node check.cjs`, complete the writer → dependent-verifier journey, confirm exact output, review/diff/report, and unchanged source-project `main`. Do not approve merge or publish. |
| Security and QA | Application-source commit `4133f97` focused UI suite 9/9; current-package ASAR code linkage confirmed. | Independent QA/Security/client sign-off on the exact package and GUI acceptance evidence remains open. |
| Distribution identity | Setup and app executable are unsigned; signing decision is open. | Sign and verify with a trusted publisher, or explicitly limit the release to an accepted unsigned/internal distribution. Public readiness requires an explicit decision. |
| Dependencies | Production audit: 0 findings; 6 moderate findings remain in build tooling. | Preserve the security disposition and document any deferred tooling remediation. |

The supported provider integration is OpenCode. Direct Codex and Gemini adapters are planned and are outside the current release scope. No merge to `main` or publication is authorized by this readiness review.

## Historical decision — 2026-11-30 (superseded)

The 2026-11-30 review held the package at `217b452` because its installer could affect unrelated files and client acceptance failed. That package and its findings are retained as history; they are not the current candidate result. Older package hashes, installed smoke checks, and workflow runs are listed in the [production checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) and [test matrix](TEST_MATRIX.md). They do not close the exact-source package, lifecycle, GUI, or distribution gates above.

The historical review recorded these pre-current-source results:

| Area | Historical evidence | Limitation recorded at the time |
|---|---|---|
| Application stability | An isolated packaged launch loaded the bundled renderer; a hostile dev-server setting was ignored; a saved project restored after restart. | Repeat startup, graceful exit, and background-process checks on the final candidate. |
| Workflow and agents | Two- and three-worker real OpenCode flows completed on disposable repositories with scripted confirmations; three workers produced exact expected changes and independent reviews. | The full installed journey had not passed client acceptance. |
| Integrity and recovery | Automated pipeline recovery, future database-schema refusal, and correction of a refused verifier without discarding the worker commit had test coverage. | Populated packaged state across restart/upgrade still needed independent inspection. |
| Performance | A three-worker run completed in 134.9 seconds; an older installed build had six observed processes across 24 samples over about two minutes. | Longer-running resource use and final-candidate process cleanup were unverified. |
| Windows distribution | A branded unpacked build passed icon/renderer-asset checks; an older corrected NSIS install launched and rendered. | The `217b452` installer ownership defect remained; signatures, upgrade/uninstall behavior, and trusted-publisher status were open. |

Public distribution requires the owner's release decision and a trusted-publisher signing posture. Continue to use disposable project repositories and profiles for acceptance.
