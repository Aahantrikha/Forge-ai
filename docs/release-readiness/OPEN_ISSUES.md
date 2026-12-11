# Forge AI open issues

## Current review evidence gap — December 11

The newest unpacked-app workflow wrote the exact five-byte file but stopped at independent review. Four criteria were met; the reviewer could not attest the worker model, token budget or retry limit because these Forge-owned facts were absent from its evidence. The dependent verifier made zero attempts. Source now supplies the recorded model and immutable-profile limits, with 57 focused tests, TypeScript, lint and independent Security review passing. The rebuilt package has no new live provider acceptance; a separately authorized run remains open. The one approved run was consumed. [Evidence](evidence/live-review-gap-867d7976.json).

## Current source collaboration status

The delivery branch passed its serial source suite with 1,362 assertions passed, 20 skipped and three provider quota cases pending. The Windows package built and the unpacked app reopened the successful writer and verifier workflow in the existing disposable profile. Independent QA, Security and Client Acceptance passed their scoped reviews. The workflow remains awaiting human merge approval. See the [current checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) and [handoff](PROJECT_HANDOFF.md) for exact hashes and evidence.

The remaining current-candidate checks are incoming log behavior in a live packaged run, a nonempty cache cleanup through the packaged Settings screen, and a native lifecycle of the current installer if Windows binary distribution resumes. The project-wide license and binary distribution decisions are deferred. Historical findings and status tables below describe earlier revisions.

The app previously described itself as “open-source” in Settings, About and package metadata. The wording was corrected to describe the desktop app while the license decision is pending. This source correction needs build and screen verification before it can be attributed to a Windows package.

## Storage measurements from disposable Windows profiles

The bounded Settings storage scanner completed on three retained QA profiles on December 10. Each row is a separate profile. Values are logical file bytes, and the scans cover profile contents only.

| Profile | Total bytes | Database and logs | Artifacts | OpenCode | Other |
| --- | ---: | ---: | ---: | ---: | ---: |
| Installer acceptance with a saved plan | 71,417,765 | 514,218 | 4,745 | 63,604,445 | 7,294,357 |
| Installed workflow fixture at `6ef2f6a` | 75,706,194 | 614,497 | 3,540 | 67,195,242 | 7,892,915 |
| Review-fix acceptance fixture | 79,970,167 | 775,273 | 11,534 | 71,820,149 | 7,363,211 |

OpenCode's `xdg/config` directory accounted for 55,821,323 bytes in each profile. Reusing one isolated profile across development sessions avoids multiplying that footprint. The Settings network-cache control operates on Electron's HTTP cache. Future retention work should measure the same profile across successive runs to establish which categories grow. These three snapshots come from different fixtures and revisions.

## Source contribution handoff

The owner chose public source collaboration and deferred Windows signing and binary distribution. The [current checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) tracks renderer IPC and Task Detail changes after the live workflow baseline at `e33d2a8`. See the [contributor guide](../../CONTRIBUTING.md) for ways to help.

## December 10 completed unpacked workflow

The authorized adjusted run completed both tasks on their first attempt using the free DeepSeek model and the two version 2 profiles. The verifier ran the approved `node check.cjs`. The integrated Git blob is exactly five bytes (`HELLO`). Both task checks and integration passed. The delivery report and integrated diff were inspected in the unpacked Windows application. The fixture main branch stayed clean at the integration base. The workflow is awaiting merge approval and the candidate closed normally. The one-run authorization has been used. [Live acceptance evidence](evidence/live-writer-verifier-e33d2a8.json).

The full serial suite passed 1,345 tests with 20 skipped, three quota-gated cases pending and zero failures. The default setup and Forge executable are unsigned. Public distribution remains on hold. The earlier quota, token-overrun and minimized-window entries below describe prior states.

## Earlier December 10 attempt

Before the successful adjusted run, an unpacked workflow reached execution. The writer failed at 9,535/8,000 tokens on attempt one, produced no recorded diff, and left the verifier blocked. See the [earlier attempt record](PRODUCTION_READINESS_CHECKPOINT.md#december-10-live-candidate-acceptance).

### Remaining storage work

Settings on source `e33d2a8` previews and clears the Electron HTTP cache. The previously recorded 1.88 GB came from disposable installer test directories. That figure cannot establish how much space an ordinary user profile consumes. Successful lifecycle runs now remove their own generated root.

Workflow history, artifacts and command logs can accumulate across runs. The original requirements call for durable records and specify no retention period. Broader retention remains a P2 product issue. A future cleanup control needs to identify the data, preserve pending work and approvals, and give the operator an explicit choice before deleting records.

## Source correction — 2026-12-09, revision `9a96e7c`

Update at `0d750cc`: all three findings below have source corrections and focused passing tests. Whole-release verification remains pending.

Independent QA withheld sign-off after finding three legacy-record paths. A previously saved ready task could dispatch despite an earlier policy violation. A saved review task could begin verification under the same condition. Startup reconciliation of an already consumed merge approval could report workflow success from a matching Git ref despite a recorded violation. Track each correction and its regression result before accepting this source.

The retry teardown fix has focused test coverage. The existing installer and lifecycle evidence predate this source revision. Complete the serial suite, independent review, build and acceptance on the corrected artifact before release.

## Previous candidate gates — 2026-12-09, branch HEAD `6aa6b2a`

**HOLD / NOT PRODUCTION READY.**

| Priority | Open gate | Current state / next action |
|---|---|---|
| P1 | Corrected lifecycle runtime | Passed once on disposable identity after harness review. Independent QA and Security scoped reviews passed. The run verifies OpenCode and candidate ASAR hashes, install/upgrade refusal guards, app startup/shutdown, active-profile retention, SQLite `quick_check`, and scoped uninstall. Evidence: `evidence/windows-lifecycle-corrected-2026-12-09.json`. QA setup hashes differ from the default release setup; the default setup remains uninstalled. |
| P1 | Current-candidate UI acceptance | Client Acceptance remains partial and withholds sign-off. The lifecycle run proved renderer startup/shutdown only. Projects/workflow selection, Task Detail/live logs/diff/review, Integration/Merge, Delivery Report, Settings, and the end-to-end writer→dependent-verifier journey remain unobserved. |
| P1 | Writer → dependent verifier | Prior attempt stopped on free-model quota; verifier remained pending. No retry/model switch without new owner authorization. |
| P1 | Final independent acceptance | Lifecycle-specific QA and Security reviews passed; whole-release Client, QA and Security acceptance remains open. Client runtime UI/workflow review remains pending. |
| P1 | Distribution posture | Default setup/app are unsigned; signing/publication remain owner-controlled. |
| P2 | Storage retention | Settings meter is read-only. Three generated roots remain: prior Temp root 899,748,440 B, failed workspace-local partial root 598,400,687 B, and successful lifecycle root 377,586,828 B (about 1.88 GB total). Automatic review rejected cleanup attempts for these roots; no alternate deletion path was used. Harness revision `6e88339` now saves a sanitized proof and removes only its own unique root after a future successful run; failed runs retain artifacts. The change passed focused tests and independent static QA/Security, but the lifecycle was not rerun. |

# Open release issues

## Current candidate gates — 2026-12-10, source `d733f10`, checkpoint `7a95884`

**HOLD / NOT PRODUCTION READY.** The corrected Windows lifecycle harness passed once at `4218b25` using a fresh random QA identity and installers built from the current checkout. It recorded the default candidate ASAR hash and verified the bundled OpenCode payload hash; its QA ASAR hashes differ from the default ASAR because packaging metadata is overridden, and no normalized file-by-file comparison is part of the harness. Separate static package QA covers default-candidate linkage. Install/upgrade/refusal, packaged startup/shutdown, active-profile retention, SQLite quick-check, scoped uninstall, and registry cleanup passed. The harness removed its own unique Temp root after saving sanitized proof: [lifecycle evidence](evidence/windows-lifecycle-current-4218b25.json). The default release setup remains uninstalled; no user installation was replaced.

| Priority | Open gate | Current state / next action |
|---|---|---|
| P1 | Populated current-candidate UI acceptance | Existing read-only UI check used an empty disposable profile. The sanitized populated fixture is at `C:/Users/AahanTrikha/Documents/Codex/fai-temp/installed-fixture-final-20261202/forge-w-qmQvLS`; its original profile remains untouched. A 630 KB clone passed integrity and foreign-key checks, but supported Node Computer Use initialization failed twice before app launch. Resume with the supported UI runtime when available; inspect screens only and do not run a workflow/provider action. Clone path: `C:/Users/AahanTrikha/AppData/Local/Temp/forge-ui-acceptance-eb689759` (cleanup was rejected by automatic review; do not use an alternate deletion path). |
| P1 | Writer → dependent verifier | The prior approved run exhausted free provider quota during the writer attempt; the verifier did not run. Do not retry or change models without fresh owner authorization. |
| P1 | Whole-release independent reviews | Current-candidate static package QA passed. Independent QA and Security reviewed the new disposable lifecycle proof and accepted its bounded scope with limits. Fresh whole-release QA, Security and Client acceptance remain open. |
| P1 | Distribution posture | Default Forge setup/app remain unsigned. Public distribution requires an owner decision and signing credentials; no signing, merge, or publication occurred. |
| P2 | Storage policy | The Settings meter is read-only. There is no safe retention/cleanup control for profile history, artifacts, or OpenCode cache. Do not silently delete user data. The corrected lifecycle run's unique generated Temp root was removed after success; older retained QA roots remain outside that scoped cleanup. |

## Previous candidate record — 2026-12-09, source commit `239ee15` (superseded by the current gates above)

The exact-source unpacked candidate built from this working tree has not been launched or installed. The previous package was launched once under the existing disposable profile, but Windows exposed its window as minimized and Computer Use could not inspect the screens; it was closed normally and the old profile passed read-only SQLite integrity/FK checks. No workflow/provider interaction happened in that launch. The current 2026-12-09 build reused the existing `release/0.1.0` output folder; no second package directory or app install was made.

Current package: ASAR SHA-256 `7F0C5BE7B565B55DF6CACFB643821687685664EF1170A8CF9EF90EEE57743680`; setup SHA-256 `031294BAAFA88A12BD4A85BDA8D3E219C0F8A42E9DFD6554703C08F0FCF458FE`; app SHA-256 `A67DCC274B90CEC319E4F977BF38C3B7C89A977CC885C6C0DAD634463BB1039E`. Local checks found 650 ASAR entries, no dependency test/spec paths, exact HTML/main/preload/renderer asset byte matches, and the storage IPC in the packaged main. Independent Security, QA, and Frontend exact-package static reviews passed; runtime acceptance remains separate and open. Forge app/setup are unsigned.

Still open: runtime/client acceptance of this candidate; successful dependent-verifier workflow (prior run exhausted free-model quota; no retry/model switch without fresh owner approval); exact-source installed lifecycle within the one-install/storage constraint; final independent whole-release QA/Security/Client sign-off; unsigned distribution decision; safe retention/cleanup policy (the meter only measures and does not delete). Keep **HOLD / NOT PRODUCTION READY**; do not merge or publish.

## Current blockers — 2026-12-08, exact source `1674164`

- **P1 — Candidate package review:** static Security/QA review passed for the size-trimmed exact-source package: 650 ASAR entries, zero dependency test/spec paths, source-to-ASAR links match. OpenCode binary is signed; Forge setup/app remain unsigned; exact-source install/upgrade/uninstall lifecycle is untested.
- **P1 — Acceptance blocked by provider quota:** exact-source unpacked app run (workflow `277e2b52-ec2b-4e1c-bc42-36c580bf2b0a`) dispatched one writer attempt. It called `forge_write_file`, then the provider returned `Free usage exceeded, subscribe to Go`; writer failed and dependent verifier remained pending. No retry/model switch, merge, or publication occurred. The owner approved one run only; a new attempt needs fresh approval.
- **P1 — Truthful task summary:** root cause was a previous successful worker summary retained after later verification failure/cancellation/retry; Task Detail labeled it simply “Result.” Current source clears task-level summaries on failure/rejection/cancel/retry while preserving attempt history. Security scoped review passed; typecheck/lint/diff-check pass; serial suite passed (102 files, 1,295 passed, 20 skipped); focused dispatch-ledger suite passes 17/17 with direct failure/cancellation cases. The existing unpacked candidate predates the fix, so UI confirmation of this correction remains open.
- **P1 — Client evidence and shutdown:** Task Detail, Integration, and Delivery Report UI/responsiveness evidence is missing. The owner closed the unpacked app normally; process inventory found no Forge AI/OpenCode process, and the isolated QA database passed `integrity_check` and `foreign_key_check`. No new candidate launch has occurred yet.
- **P1 — Current-source installer lifecycle:** setup builds and is hash-linked to the source ASAR, but exact-source install/upgrade/uninstall lifecycle is not verified. Respect the one-install/storage constraint; do not install another copy.
- **P1 — Independent final acceptance:** obtain updated QA, Security, and Client sign-off after the workflow and package evidence pass.
- **P1 — Distribution posture:** current setup is NotSigned. Public signing/distribution decision and credentials remain owner-dependent.
- **P2 — Storage growth visibility/retention:** Settings exposes no profile size or cleanup controls. SQLite events/chat/history, artifact files, and OpenCode cache have no app-level retention policy; per-command output and `forge.log` are bounded, and dirty/unmerged worktrees must remain protected. Deleting DB rows alone can orphan artifact files. Design a storage meter and explicit, recoverable cleanup after data-safety review; do not silently prune audits or user work. The package ASAR was reduced by 14.25% by excluding dependency test/spec files; no additional installation was made.
## Current blockers — 2026-12-08, installed acceptance

**HOLD / NOT PRODUCTION READY.** The single installed disposable run reached the verifier but did not pass independent review. Preserve its DB/profile and do not install another copy.

| Priority | Open item | Next action |
|---|---|---|
| P1 | Approval-request command missing from reviewer correlation | Current source fix correlates the attempt, retry, and execution by the existing single-use approval ID; no command text/hash is stored, and reviewer sees only Forge-computed match plus the display-allowlisted label. Focused tests and Backend/Security scoped reviews pass. Full suite/build and installed acceptance remain open. |
| P1 | Verifier workflow is failed and blocked | Writer's exact `HELLO` commit and `node check.cjs` passed; verifier inherited it, but its independent review returned `overall: fail`. Persisted state has no integration run/merge approval. After source fix, create a fresh attempt in the existing isolated QA data only if authorized; do not claim the old run passed or approve merge. |
| P1 | UI truth and acceptance evidence | Task result summary conflicts with DB status (`blocked` / `failed/review_not_met`). Fix summary/report rendering. Client has no saved screenshots/responsiveness sample for Task Detail, Integration, Delivery Report; collect evidence in the existing app without reinstalling. |
| P1 | QA app graceful shutdown and storage | Client could not confirm app processes closed cleanly. Close the existing app gracefully after evidence, verify SQLite integrity, retain the one installation and QA profile. No further install/package duplication. |
| P1 | Current-diff verification and sign-offs | Latest code changes need targeted tests, typecheck, lint, diff check, one final serial suite, and independent reviews. QA review of the current diff was unavailable due workspace credits; record that limitation. |
| P1 | Signing/distribution choice | Setup remains unsigned. Keep distribution decision with owner; no signing or publication without explicit approval. |

## Active defect — 2026-12-04

| Priority | Open item | Next action |
|---|---|---|
| P1 | Installed writer review lacks trusted process evidence | First attempt wrote exact `HELLO` with `forge_write_file` and passed approved `node check.cjs`, but reviewer marked tool use, profile scope and no-merge criteria `unclear`; it could see only diff, command output and static findings. Add bounded Forge-owned successful tool audit and verified profile/merge-state evidence; independently security-review the trust boundary. |
| P1 | Invalid model review fails an otherwise valid writer | Second attempt wrote the exact file, but review output was invalid JSON. Forge classified it as writer failure, blocked its dependent verifier and retained only the parse-error text. Preserve bounded raw review diagnostics securely and retry review of the same immutable subject without burning a worker attempt; verify fail-closed behavior. |
| P1 | Installed dependent-verifier acceptance | The user-approved exact command/profile/plan were saved and the workflow started, but the writer review failure blocked the dependent verifier. Rebuild and rerun in a fresh isolated profile after the source fix; inspect inherited commit, logs, review, diff and report. Do not approve merge. |
| P1 | Distribution decision and final sign-off | Setup/app remain unsigned. Final Security, QA and Client Acceptance reviews must cover the corrected source/package and complete installed workflow. |

Earlier dated sections below are retained as history and describe the pre-execution state.

## Continuation — 2026-12-04

| Priority | Open item | Next action |
|---|---|---|
| P2 | Interrupted current-source visual install | A visual install stopped at `icacls` for `locales` with `0xC000013A` (control interruption), then same-target retry passed. The independent uninterrupted random-identity lifecycle passed exit 0, including fresh install, upgrade, renderer, SQLite and refusal guards. Security found no ACL bypass or evidence supporting a guard change. Security independently verified the proof, SQLite, renderer, registration cleanup and retried ACL, and classified the first failure as a control-interrupted test anomaly. Retain the original diagnostic; exact signal source remains unknown. |
| P1 | Installed active workflow acceptance | The new-package GUI reopened the copied isolated profile and showed the saved plan, file-only writer assignment, dependent unassigned verifier, and no executions. Action-time command-grant confirmation is pending. After approval, allow only `node check.cjs` (600 seconds), assign verifier, renew plan approval, run the workflow and inspect live logs/review/diff/report. Preserve demo and product `main`; do not approve merge. |
| P1 | Independent release and distribution decision | Obtain QA, Security and Client Acceptance review of the completed exact-package run. Setup/app remain unsigned; owner distribution posture remains open. |

The initial empty Agents view was an asynchronous loading state: the saved project and workflow appeared on the next UI observation. The installed process log confirms it opened the copied profile; no data-loss defect was found.

## Current issues — 2026-12-03, source `6ef2f6a`

**HOLD / NOT PRODUCTION READY.** The newly built default setup and app are unsigned. Exact-source suite, package, native lifecycle, and ASAR linkage passed; independent QA/Security accepted the log fixes within focused scope.

| Priority | Open item | Next action |
|---|---|---|
| P1 | Installed active-model journey on the new package | The approved plan and file-only writer assignment are in a prior-source isolated QA profile; verifier remains unassigned with zero saved verification profiles. Await the pending action-time confirmation before granting exact `node check.cjs` (600 seconds), then run writer → dependent verifier in the new-package disposable app, inspect live logs, review, diff, report and merge-approval boundary, and verify demo `main` is unchanged. Do not approve merge. |
| P1 | Final independent acceptance | QA and Security passed the new log changes in focused review. After new-package installed workflow evidence exists, obtain independent QA and Client Acceptance sign-off on the whole journey and artifact. |
| P1 | Distribution posture | Setup/app are `NotSigned`; no signing credential was found in checked stores. Owner choice between trusted signed public distribution and explicitly unsigned internal evaluation remains pending. |
| P2 | Original v3 first-install exit 2 | Backend re-examined the archived run and Windows events; the exact failing operation cannot be established because that binary lacked per-step diagnostics. Later exact-argument and current lifecycles passed. Retain anomaly and use current stage diagnostics if it recurs. |
| P2 | Build-tool audit | Production audit has 0 findings; six moderate build-tool findings remain in electron-builder/minimatch. No compatible scoped remediation has been verified. |

### Archived previous issue record

## Current issues — 2026-12-02, source `1478ee5`

**HOLD / NOT PRODUCTION READY.** The P1 NSIS access-error fail-open was fixed at `1478ee5` and passed focused tests, exact-source full suite, build, and disposable native lifecycle. Independent Security has now reviewed the final `?e`/Win32 probe implementation and passed it with limits; no confirmed bypass remains. The earlier `4133f97` package remains rejected. The exact-source setup and app are unsigned.

| Priority | Open item | Next action |
|---|---|---|
| P1 | Installed GUI workflow has not executed | The writer is assigned to the saved file-only profile. A verifier profile with `run_command`, no file-write tools and a 600-second timeout was prepared but not saved; recheck or recreate the transient draft before use. Await action-time owner confirmation before saving it or approving the exact `node check.cjs` verification profile; then finish writer → dependent verifier, inspect review/diff/report, and confirm demo `main` stays untouched. No merge approval. |
| P1 | Final independent sign-off | Security passed final source/package review with limits. Independent QA and Client Acceptance retried read-only reviews and confirmed the prepared isolated state; QA also confirmed package hashes, lifecycle and linkage. Both withheld release sign-off because the installed workflow has not executed. Revisit final acceptance after that run; no overall release sign-off is claimed. |
| P1 | Distribution posture | No code-signing credential was found in the checked Windows stores. Owner choice remains pending: trusted signed public distribution or explicitly unsigned internal-only evaluation. |
| P2 | Original v3 status-2 installer incident | Nonreproduced after registered install; later exact-argv v3 and v4/final lifecycles passed. New hook diagnostics are present, but original operation/root cause is unknown. Retain as an anomaly for release review. |
| P2 | Build-tool dependency audit | Production audit had 0 findings; six moderate build-tool findings remain in the recorded audit. |

### Archived issue record

The following earlier current-issue text applies to `4133f97` and is superseded by the current table above.

**Release decision: HOLD / NOT PRODUCTION READY (2026-12-02).** Application-source commit `4133f97de916338c815b469399871deeff02e86c` passed the exact-source full serial suite, focused UI 9/9, typecheck, lint, diff check, and build.

| Priority | Issue | Evidence / next action |
|---|---|---|
| P1 | Current NSIS installer path validation can fail open on access errors | Security review found that the initial `FindFirst` in destination occupancy and recursive tree scanning treats an enumeration failure like an empty directory, while path-component `GetFileAttributesW` errors other than missing-path are ignored. A destination with denied listing but permitted writes could evade the foreign-content guard. Backend is implementing fail-closed checks in an isolated worktree; Security must independently review the fix, then rebuild and rerun the native lifecycle before any package sign-off. The current package must not be distributed. [NSIS `FindFirst` reference](https://nsis.sourceforge.io/Reference/FindFirst). |
| P2 | v3 installer exit-2 reliability anomaly remains unexplained | Initial status 2 occurred after copying 77 files and writing both GUID-specific HKCU install/uninstall registrations for `cba0401a-ff12-4427-a890-b47fd079ac48`. Same-identity retry to another folder correctly refused; in-place v3 0.1.1 upgrade succeeded, then the exact registered uninstaller exited 0, cleared both keys, and removed its target. Root cause remains unknown; instrumented exact-argv QA and v4 rerun did not reproduce it. v4 evidence: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/forge-installer-final-20261202-v4/forge-installer-I9zt0q/lifecycle-passed.json`. |
| P1 | Installed GUI client workflow is unaccepted | Exact-source app plan `fd083543-2de1-4071-9a64-4c6c6233942e` and saved file-only writer profile are ready. Both tasks remain pending/unassigned; action-time owner confirmation for verifier `node check.cjs` is pending, and no task has executed. Complete writer → dependent verifier, inspect verification/diff/review/report, and verify exact output and unchanged project `main`. Keep merge approval unaccepted. |
| P1 | Independent final-package sign-off is open | QA and Security must review the exact package, lifecycle evidence, and installed workflow outcome after the above gates pass. |
| P1 | Signing/distribution posture is undecided | Current setup and app executable are unsigned. Obtain trusted-publisher signing credentials and verify signatures, or record an explicit unsigned/internal-only distribution decision. Do not claim public distribution readiness for unsigned artifacts. |
| P2 | Build-tool audit findings remain | Production audit has 0 findings; 6 moderate findings are confined to build tooling. Keep the current security disposition and any decision to defer remediation in the release record. |

The prior v4 installed 0.1.1 random identity passed a scripted populated-profile persistence check: three hidden packaged launches and graceful exits, SQLite `quick_check` ok, exact `snapshot-before.json`/`snapshot-after.json` match (`awaiting_merge_approval`, three completed tasks/attempts, integration ready), and no lingering app process. Fixture: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/installed-fixture-final-20261202/forge-w-qmQvLS`. The old v4 GUI app was normally closed; a process inventory found zero matching app/OpenCode processes, and its profile remains preserved. Current exact-source GUI execution is separate and awaits action-time confirmation for verifier `node check.cjs`.

Security compared application-source commit `4133f97` default production ASAR with fresh random-identity QA 0.1.0 and 0.1.1 ASARs. Both comparisons contained 806 entries and had 805/806 matching SHA-256 digests; the sole differing entry was `package.json` with intentional random name/version metadata. Evidence: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/forge-installer-final-label-20261202/forge-installer-HXyeOB/asar-comparison.json` and `asar-comparison-0.1.1.json`. This confirms app-code linkage; GUI acceptance, exact-package sign-off, and unsigned distribution remain open.

## Closed source-suite gate — 2026-12-02

Independent QA completed the exact application-source commit `4133f97de916338c815b469399871deeff02e86c` serial suite with exit 0: 102 files passed, 7 skipped; 1,263 passed, 20 skipped; 3 quota-gated pending; 0 failed assertions; 1,286 total. Wall time 1,054.94 seconds; Vitest time 1,051.52 seconds. Logs/JSON/run summary: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/vitest-exact-4133f97-20261202/`. This closes exact-source suite verification for this application-source commit; rerun after source changes.

## Historical acceptance evidence — 2026-11-30 and earlier

The installed package at `217b452` was rejected after installer file-ownership defects and an incomplete client workflow. The package was able to affect unrelated files under a selected installation directory. This is historical evidence about that build, not the current candidate's lifecycle result.

Earlier security-fixed package checks confirmed bundled renderer loading, Settings and empty-state rendering, and hostile `VITE_DEV_SERVER_URL` handling in an isolated profile. The isolated install reset install-tree ACLs and granted `ALL APPLICATION PACKAGES` read/execute; the NSIS hook was then changed to perform the ACL setup and abort on failure. A populated profile was reopened after two normal app exits with SQLite integrity and task/integration state preserved; that was an older build and did not exercise interrupted packaged recovery. Recent-project workspace restoration also passed, while populated chat-session persistence was not exercised.

Earlier automation covered provider-free pipeline/recovery and real OpenCode two-/three-worker flows. The real-model three-worker run completed in 134.9 seconds with distinct workers, independent review, and exact merged bytes; confirmations were supplied by the harness. An earlier installed one-worker workflow created the requested file and passed independent review, but client acceptance rejected the journey when the verifier could not start and its reason was hidden. These results motivated the current verifier and dependency-context fixes; they do not replace current exact-package lifecycle or installed GUI acceptance gates.

The 2026-11-30 review also recorded that the app and uninstaller were unsigned, the earlier package used Electron's default icon, and trusted-publisher verification was outstanding. Older security reviews covered renderer origin/preload settings and hostile environment handling. All of these are historical package-specific results; see the dated checkpoint and matrix rows for hashes, run counts, and artifact locations.

The earlier audit reported six moderate Electron build-tool findings, with no high/critical or production-dependency findings. Earlier candidate hashes, signatures, and package lifecycle results are recorded in the [checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) and [test matrix](TEST_MATRIX.md); they predate code/test candidate `035b6f49` and are not final-artifact evidence.
