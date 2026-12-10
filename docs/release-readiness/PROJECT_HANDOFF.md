## Current direction: source contribution handoff

The owner chose to continue Forge AI as a public source project for other developers. Windows signing and binary distribution are deferred. The earlier signing decision below is historical. Start with [the contributor guide](../../CONTRIBUTING.md). The verified application baseline is `e33d2a8`; later delivery commits contain evidence, handoff material and a signature-check utility for any future binary release.

## December 10 completed unpacked workflow

The authorized adjusted run completed both tasks on their first attempt using the free DeepSeek model and the two version 2 profiles. The verifier ran the approved `node check.cjs`. The integrated Git blob is exactly five bytes (`HELLO`). Both task checks and integration passed. The delivery report and integrated diff were inspected in the unpacked Windows application. The fixture main branch stayed clean at the integration base. The workflow is awaiting merge approval and the candidate closed normally. The one-run authorization has been used. [Live acceptance evidence](evidence/live-writer-verifier-e33d2a8.json).

The full serial suite passed 1,345 tests with 20 skipped and zero failures. The owner selected public Windows distribution with trusted code signing. The default setup and Forge executable are unsigned. See the checkpoint for signing prerequisites and verification. The earlier quota, token-overrun and minimized-window entries below describe prior states.

## December 10 acceptance update

The latest unpacked run reached execution. The writer failed at 9,535/8,000 tokens on attempt one, produced no recorded diff, and left the verifier blocked. Release remains on hold. See the [current run and remaining work](PRODUCTION_READINESS_CHECKPOINT.md#december-10-live-candidate-acceptance).

# Resume Forge AI on the delivery branch

Last recorded remote check: GitHub `main` pointed to `8d5e93b`, a merge of PR #6 containing delivery work through `885e1a5`. The local `main` pointer was `ccecb6a` at that time. This reference may be stale; verify live `main` before any integration. No action against remote `main` was taken.
The delivery branch is `forge/business-owner-delivery-2026-11-29`. Read its current HEAD from Git. Commit `a13644c` corrects the attempt limit in the execution board and task detail. TypeScript, scoped lint, the 17 UI tests and the scripted pipeline regression passed. The Windows candidate and its full 1,335-test result predate this correction. The package still needs verification against the latest source.

### Prompt for the next platform

> Resume Forge AI from the latest GitHub commit on `forge/business-owner-delivery-2026-11-29`. Read the newest production readiness checkpoint and test matrix first. Compare source, package hashes and verification evidence before inheriting any pass. Coordinate frontend, backend, security, client acceptance and independent QA. Verify the candidate built with the Settings network cache controls from e33d2a8. Broader retention for workflow history and artifacts remains open. The authorized writer and dependent verifier completed. Review the linked proof and current distribution gates. Reuse existing build outputs and disposable QA fixtures to conserve disk. Preserve user profiles, the untracked QA directories and product main. Seek owner approval for merge or publication.

[GitHub delivery branch](https://github.com/Aahantrikha/Forge-ai/tree/forge/business-owner-delivery-2026-11-29)

### How the team works

The lead keeps one delivery branch, assigns a named owner to each change and checks the work against the release gates. Specialists share the contracts and evidence below. The owner makes product and distribution decisions.

| Role | Responsibility |
| --- | --- |
| Architect and product designer | Check the plan against the product requirements and define the operator journey. |
| Frontend engineer | Implement the journey and cover the states the operator can see, including failure and recovery. |
| Backend engineer | Own persistence, scheduling, agent limits and the contracts consumed by the UI. |
| Security engineer | Independently review permissions, command approval, data handling and package provenance. |
| QA engineer | Reproduce defects, exercise the corrected path and identify exactly which build the evidence covers. |
| Client representative | Walk the packaged workflow from goal to delivery and record whether the operator can accept the result. |

When moving platforms, bring the Git commit, the latest checkpoint and sanitized results. Recreate disposable fixtures when necessary. Keep credentials, local profiles and generated installers on the machine where they belong. A test pass on older source remains historical evidence. Record the commit and artifact hash for each new acceptance result.

## Historical continuation — 2026-12-09, implementation revision `68fb6a1`

**HOLD / NOT PRODUCTION READY.** Delivery branch `forge/business-owner-delivery-2026-11-29` is pushed to origin. Latest app/test-harness implementation is commit `68fb6a14a2e0ce9d4d922708fe9f00f007eb4ba2`; follow-on branch commits update release documentation and evidence only. Product `main` remains unchanged. Preserve untracked `.test-temp/` and `acceptance-profile-20261201/`.

Application-source evidence remains: focused selection-reconciliation tests 20/20; TypeScript, lint, and diff check passed; latest serial suite 105 files passed, 7 skipped, with 1,320 passed and 20 skipped (1,343 total), exit 0 in 1,197.26 s. `npm audit --omit=dev --audit-level=high` returned zero vulnerabilities. These checks predate only a test-harness correction; app source is unchanged. The 1,320 count was observed from live output; the persisted log is older at 1,317.

Current default candidate: ASAR `FFA77B9F490F70ADA952CE97AE641AECF044D6E2BE09C595585EABAF24A02990` (10,653,955 B), setup `64ECF703ED8363286566CCC46A73F36D1A332D0B61F814FFBA95EF70EB1D9856` (184,560,705 B), app `BFF8A5C10A3F7FEA3F9D203459518E9A84BDE3739E42D5009E325B2585A75D5D` (250,417,152 B). Exact-package static Security, QA and Frontend reviews passed. The default package contains signed OpenCode `opencode.exe` (213,026,184 B; SHA-256 `520970E4FB362A1BE91B52B79960AA5FB24031CEB33F4C47E38A751A6B8A24B9`). Forge setup/app are unsigned.

One current-source lifecycle run passed on the previous harness revision at commit `287ea89`: random identity, fresh install/upgrade, installer refusal guards, packaged shell launch/normal exit twice, SQLite `quick_check`, and scoped uninstall/registry cleanup. Independent QA/Security later found that run's harness omitted the OpenCode resource and checked a separate profile from the retained sentinel. They also found missing installed-payload hash assertions. The harness was corrected and pushed in `68fb6a1`: it now includes and hashes OpenCode in stage and installed versions, uses the active smoke profile for retention checks, binds evidence to a clean source commit, rejects unexpected untracked roots, and checks installed ASAR hashes. `node --check` and `git diff --check` pass; QA and Security static reviews pass. **The corrected harness has not been run.** Do not present the older lifecycle run as a full-payload/profile-retention pass. Exact default setup remains uninstalled.

Client Acceptance is **PARTIAL; final acceptance withheld**: static source supports the intended supervised flow but no latest-candidate UI journey was observed. Fresh action-time authorization for the exact ASAR read-only UI check remains pending. Writer→dependent-verifier acceptance is blocked by the previous free-model quota result; no retry/model switch without fresh owner authorization. Remaining gates: run the corrected full-payload lifecycle once without repeated installations, current candidate UI acceptance, successful verifier workflow if newly authorized, final whole-release QA/Security/Client sign-off, and unsigned distribution decision.

The isolated lifecycle run's Temp tree remains at `C:/Users/AahanTrikha/AppData/Local/Temp/forge-installer-taxInU`. Latest measured size is 899,748,440 B (an earlier read measured 1,574,618,716 B; cause of the difference is unknown). The automatic review rejected recursive cleanup, and no alternate deletion route was attempted. Current C: free space is about 10.3 GB. No workflow/provider action, merge, signing, or publication occurred. Keep **HOLD**.

# Forge AI — Project Handoff and Knowledge Transfer

## Previous continuation — 2026-12-09, delivery branch HEAD `239ee15` (superseded by the continuation above)

**Release HOLD / NOT PRODUCTION READY.** Repository: `C:/Users/AahanTrikha/Documents/Codex/2026-11-29/files-pasted-by-the-user-forge-2/work/ForgeAI-delivery`; branch `forge/business-owner-delivery-2026-11-29`; HEAD `239ee1547c6fa1be26b4db38050016e5c28be086`, synchronized with `origin`; product `main` was not modified by this work. Preserve untracked `.test-temp/` and `acceptance-profile-20261201/`; never stage or delete them.

The current working tree adds a read-only Settings storage estimate. It scans only Forge's own `userData` profile, reports logical bytes by database/logs, artifacts, OpenCode, and other files, never returns paths, skips links, and does not include workspace folders. A scan is bounded at 10,000 entries, depth 24, and a cooperative 1.5-second target; concurrent requests coalesce, recent results cache for 30 seconds, and forced refresh is throttled to one per five seconds. No cleanup/deletion control was added. Frontend, QA, and Security implementation re-reviews found no blocker; Security notes a single slow filesystem call can exceed the time target.

The exact stable-source serial suite passed: 105 files, 7 skipped; 1,317 passed, 20 skipped; exit 0; 2,024.62 seconds. Log: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/vitest-storage-meter-final-20261209.log`. Current focused storage-meter/acceptance suite independently passed 21/21. `npx tsc --noEmit`, `npm run lint`, and `git diff --check` passed.

One in-place build now includes the storage meter. ASAR SHA-256 `7F0C5BE7B565B55DF6CACFB643821687685664EF1170A8CF9EF90EEE57743680` (10,653,921 B); setup SHA-256 `031294BAAFA88A12BD4A85BDA8D3E219C0F8A42E9DFD6554703C08F0FCF458FE` (184,561,640 B); app SHA-256 `A67DCC274B90CEC319E4F977BF38C3B7C89A977CC885C6C0DAD634463BB1039E` (250,417,152 B). ASAR has 650 entries, zero dependency test/spec paths, and byte-matches HTML/main/preload/renderer CSS/JS. Independent Security, QA, and Frontend static package reviews passed. `npm audit --omit=dev --audit-level=high` returned zero vulnerabilities. This candidate has not been launched or installed. The previous hash's approved read-only launch showed a minimized window that Computer Use could not restore; it was closed normally and the reused disposable SQLite DB remained intact. Do not relaunch without fresh action-time authorization. Do not install another copy.

The approved writer attempt remains blocked by provider free quota; verifier did not run. Do not retry or switch models without fresh owner approval. Merge, signing, and publication remain unapproved. The current source/checkpoint is pushed; next, obtain fresh action-time authorization for a read-only current-candidate UI check, then continue workflow/client acceptance, exact-source lifecycle within the storage constraint, and final distribution review. Keep HOLD.

## Previous snapshot — 2026-12-08, source/package candidate `16741643ad8c30a7395b13828c04f1ea12a49439`

**Release HOLD / NOT PRODUCTION READY.** Delivery branch `forge/business-owner-delivery-2026-11-29`; `main` remains untouched. Current-source validation is complete: serial Vitest 102 files passed, 1,294 tests passed, 20 skipped, exit 0 (1,058.68 s); `npx tsc --noEmit`, `npm run lint`, `git diff --check`, and `npm audit --omit=dev --audit-level=high` passed (0 production vulnerabilities). Log: `C:/Users/AahanTrikha/Documents/Codex/fai-temp/vitest-1674164-20261208/full-suite.log`.

`npm run build` passed once for this exact source. Setup: 184,811,404 bytes, SHA-256 `AC4D269EC33EEB87C23B169582B3A9D3DD57D88CBD772C05361C8E427D2FA403`; ASAR: SHA-256 `C58A57E09B1A14C7F2D041656C52D5F0E54398FCD0EC7064CCD1D222F634CE58`. Main, preload, HTML, renderer JS and CSS extracted from ASAR byte-match the build outputs. Authenticode reports `NotSigned`; Zod emitted two non-fatal Rollup annotation warnings. Free space after build: about 3.73 GB. No second install was performed.

### Supplemental source fix — 2026-12-08

The current worktree also fixes stale task results: failure/rejection/cancellation/retry clears the task summary while preserving attempt history. It was independently reviewed by Security (scoped pass); the serial suite passed (102 files, 1,295 tests, 20 skipped), typecheck/lint/diff-check passed, and the additional direct failure/cancellation cases pass in the 17-test dispatch-ledger file. These changes are not in the built package hashes listed above. The one approved UI workflow remains blocked by free-model quota; no retry or model change is authorized by that one-run approval.

### Storage findings — 2026-12-08

- The owner asked to minimize device storage use. No second install or rebuild occurred while the existing QA app remained open. Untracked `.test-temp/` and `acceptance-profile-20261201/` must be preserved.
- Independent Backend, Frontend and Security audits found Settings says data is local but shows no profile footprint/retention controls. `forge.log` is bounded to 5 MiB plus one prior generation; command output is capped per execution (default 1 MiB); `electron-debug.log` resets on launch but may grow during one long session.
- SQLite event/chat/workflow history, artifact files, and OpenCode XDG cache have no app-level retention/size policy. Worktree cleanup is explicit and protects dirty/unmerged content. Do not silently delete audit history or user work.
- DB cascades can remove artifact rows without physical files, so cleanup requires a safe, resumable file/database strategy. Storage meter and user-controlled cleanup are product gaps; no data was pruned in this audit.
- The owner said they would restore and close the minimized QA window. Verify process exit before rebuilding or touching unpacked files; do not force-terminate.

### Latest package — 2026-12-08

The owner closed the QA window normally; Forge AI/OpenCode processes exited. The isolated QA DB passed `integrity_check` and `foreign_key_check`. After a single in-place build, QA/Security identified and accepted a safe size trim: electron-builder excludes dependency nested test directories and `.test.`/`.spec.` files. ASAR is 10,645,552 B with 650 entries and no test/spec matches (14.25% smaller than the immediately prior candidate). Static Security and QA linkage reviews passed. New ASAR/setup/app SHA-256 values: `071CB5938F8D465DCA18B951742C31BF60A6AA8AC109CECA6C03A24CF724FBBC`, `3CD8C4CB24F25A0D0A67734585BFBF268269EFAC4D58E3E5AFC8044D79C437AA`, `F15D19214BF240A8D053F6F772CB94B575F7F4266372BD0A029E5F814961B6DF`. Setup and app remain NotSigned. The candidate has not been opened or installed; exact-source runtime/lifecycle and Client Acceptance are open. Do not install another app copy.

Independent QA passed scoped source review. Independent Security passed static package review; the exact-source installer lifecycle remains unverified. The exact-source unpacked candidate ran under the disposable profile without another install. The owner approved one workflow attempt. Writer profile v2 had only write/edit on `docs/**`, 600-second timeout, zero retries; verifier profile v1 had no write/edit, the exact task command `node check.cjs`, 600-second timeout, zero retries. Workflow `277e2b52-ec2b-4e1c-bc42-36c580bf2b0a` dispatched one writer attempt, which invoked `forge_write_file` and then failed because the free model quota was exhausted (`Free usage exceeded, subscribe to Go`). The dependent verifier remained pending and the execution board is blocked. No retry/model switch, writer commit, verifier pass, integration, merge, or publication is claimed. Another attempt needs fresh owner approval. The older workflow still has a task result-summary/database-state mismatch. Client report evidence, graceful shutdown, and post-close SQLite integrity remain open.

Next: get fresh owner approval before another workflow attempt or model change; reuse the current disposable profile and do not install another copy. Fix the older stale result-summary issue. After an approved successful journey, complete Task Detail/Integration/Delivery Report evidence, graceful exit and SQLite integrity checks, and final QA/Security/Client review. Keep merge, publication, signing, and product `main` untouched.

**Updated:** 2026-12-08 (Asia/Kolkata)
**Release status:** HOLD / NOT PRODUCTION READY
**Purpose:** preserve the end goal, decisions, evidence, engineering approach, and next actions across platforms. This is an operational handoff, not a release approval.

## End goal

Take Forge AI through real production readiness as a Windows desktop coding-agent product. Continue past milestones until source, security, tests, package/installer, and user-visible workflow acceptance are independently evidenced. Keep product `main` safe. Do not merge to `main`, publish, or sign a release without the owner's approval.

The immediate acceptance workflow is a disposable writer → dependent verifier journey. The writer has scoped file tools only. The verifier reads the writer's committed result and runs only the specifically approved check. Independent review passes, and integration reaches **awaiting merge approval**. Do not approve that merge as part of acceptance.

## Repository and branch boundaries

- Remote: `https://github.com/Aahantrikha/Forge-ai.git` (`origin`).
- Work only on `forge/business-owner-delivery-2026-11-29`; push to that branch when authorized.
- Product `main` baseline: `ccecb6a5fbdd211d98c2a4fcf33e41820010c616`. Preserve it; no merge, force-push, or release publication without a separate owner instruction.
- Previous handoff revision named `16741643ad8c30a7395b13828c04f1ea12a49439`; the authoritative current commit is recorded at the top of this document. Always inspect Git state and remote SHA before relying on any handoff text.
- Originating Windows workspace was under `%USERPROFILE%\Documents\Codex\2026-11-29\files-pasted-by-the-user-forge-2\work\ForgeAI-delivery`; on another machine, locate the cloned repository root instead of assuming this path.
- Preserve untracked `.test-temp/` and `acceptance-profile-20261201/`. Do not stage or remove them. Stage explicit intended files only.
- Disposable demo repo `main` was clean at `8f62db9da9a1fe1deb7b23574fa458286af5861f`; it is a local demo remote, not GitHub.

## Current acceptance evidence

The single installed QA copy remains from the older source; do not install another copy. The exact-source unpacked candidate is at `work/ForgeAI-delivery/release/0.1.0/win-unpacked/Forge AI.exe`, launched with `FORGE_USER_DATA_DIR=%USERPROFILE%\Documents\Codex\fai-temp\acceptance-review-fix-3b7bab9\profile`; the project is `%USERPROFILE%\Documents\Codex\fai-temp\client-acceptance-final-14040938\demo`. Current-source attempt workflow: `277e2b52-ec2b-4e1c-bc42-36c580bf2b0a`. Older installed workflow: `fd083543-2de1-4071-9a64-4c6c6233942e`.

**Current exact-source run is blocked:** writer made attempt 1 and called `forge_write_file` for `docs/hello.md` with `HELLO`; the model then hit the free provider quota and the attempt failed with `Free usage exceeded, subscribe to Go`. The verifier stayed pending because its dependency failed. There is no verified writer commit or verifier execution in this workflow; do not claim the acceptance passed. No retry, provider/model change, integration, merge, or publication was performed. The user approved one run; ask for fresh action-time approval before a further run/model change.

**Historical installed workflow:** writer commit `86c6f241c5fa3935b498ec55acb62ce887adcda6` contained exactly `HELLO`; its verifier inherited the commit and `node check.cjs` passed, but the verifier's independent review returned `overall: fail` and persisted workflow state is `blocked`. No integration/merge approval exists. The old task `result_summary` contradicts persisted workflow/task/verification/integration records; trust authoritative DB records, not the summary.

An earlier verifier `run_command` was an approval request, not a second process. The tool-attempt audit lacked correlated command detail, so the independent reviewer could not prove what was requested. Other Forge records include an approval event with the proposed resolved command; the missing evidence was its correlation to the failed tool attempt and later execution in the reviewer input. The absolute `node.exe` in the execution record is the OS-resolved executable; the project check itself is exactly `node check.cjs`.

Client Acceptance also found no saved screenshot/recording or responsiveness sample for Task Detail, Integration, and Delivery Report, and could not establish graceful app shutdown at audit time. These remain open. Do not call the journey a pass.

## Source fix delivered in commit `16741643ad8c30a7395b13828c04f1ea12a49439`

The delivery branch commit `16741643ad8c30a7395b13828c04f1ea12a49439` contains the command-audit/reviewer-evidence fix:

- Do not persist command text or a guessable command hash. Record a command label only for exact display-allowlisted `node check.cjs`, approval ID, and failure code. Forge correlates the initial `APPROVAL_REQUIRED` request, approved retry, and one completed zero-exit execution by the same single-use approval ID, which CommandPolicy binds to the exact command, cwd, agent, and task.
- File-write/edit failures must not receive command-only approval/failure metadata. Regression coverage was added after Security found this edge case.
- Legacy `run_command` audit rows without an approval ID fail closed with an explicit retry-needed reason; do not infer a submitted command from the canonical executable path.

Security and Backend reviews required withholding command fingerprints/text and adding the completed execution's approval ID to the comparison. The committed fix correlates only the existing single-use approval ID, avoiding new stored command hashes. Backend and Security passed scoped source re-review; QA passed a read-only current-diff review. Focused regressions passed 5/5; current-source full serial suite, typecheck, lint, diff check, production audit, and one build passed. Security static package review passed; exact-source installer lifecycle remains open. The current-source unpacked GUI attempt is documented above and was blocked by the model quota.

## Fixed engineering roles

The owner explicitly requested separate roles. Keep responsibilities distinct, avoid overlapping file edits, and make the Lead reconcile findings:

1. **Frontend Engineer:** renderer UI/state, accessibility, IPC consumption, logs, navigation, loading/error behavior. Coordinate shared contracts with Backend.
2. **Backend Engineer:** Electron main, IPC/domain contracts, persistence/migrations, orchestration, execution/approval policy, backend tests.
3. **Security Engineer:** independent read-only trust-boundary review, command execution, approval binding, filesystem confinement, installer/update/security findings. Never weaken checks to silence a test.
4. **Client / Acceptance Engineer:** independently verify owner-visible workflows, task/report state, logs/diffs, merge boundary, and UI evidence. Distinguish database truth from UI claims.
5. **QA Engineer:** independently verify regression coverage, reproducibility, exact commit/package linkage, workflow DB, installer evidence, and test results.
6. **Lead Coordinator (Codex):** owns priorities/dependencies, branch, architecture/contracts, worktree integration, assignments, review resolution, verification, and persistent checkpoint.

Agent memory may not carry between platforms. Recreate these role prompts where supported. Give implementers bounded ownership; ask Security/QA/Client for read-only reviews tied to an exact diff/commit. Continue independent work while a narrower task is investigated.

## How we work

1. Read this handoff, `docs/release-readiness/PRODUCTION_READINESS_CHECKPOINT.md`, `STATUS.md`, `OPEN_ISSUES.md`, `TEST_MATRIX.md`, and the end of `WORK_LOG.md`; inspect branch, HEAD, remotes, working tree, and disk space.
2. Maintain a dependency-aware task board with owner, files/contracts, acceptance criteria, tests, reviewer, evidence location, and state. Decide routine engineering issues independently; ask the owner only about real product choices, sensitive actions, missing credentials, or irreversible decisions.
3. Diagnose from source/logs/database first. Reproduce the smallest case. Compare safe alternatives, implement the root-cause fix, add a regression, and rerun it. Never weaken a security test to get green.
4. Stabilize source with focused tests, TypeScript, lint, and diff checks. Then run the exact full serial suite once for the candidate and record its commit/log. Obtain independent reviews; fix and retest concrete findings.
5. Verify one final package against hashes and existing QA artifacts. Reuse the existing random-identity install/profile where possible. Capture actual UI acceptance evidence and graceful shutdown. Do not repeat an installer lifecycle just to make a report complete.
6. Update the checkpoint with exact state/evidence before switching platforms. Stage explicit source/docs files, commit on the delivery branch, push that branch when authorized, and verify remote SHA. Never push profiles, databases, or secrets.

## Storage and permission boundaries

The owner reports low device storage and explicitly asked us to reduce disk use:

- Keep the single existing QA install; no repeated installs, default-identity overwrite, duplicate unpacked packages, or unnecessary dependency installs/rebuilds.
- Prefer focused source checks before the full suite. The full serial suite took about 17 minutes on the originating machine. Put logs/temp under `%USERPROFILE%\Documents\Codex\fai-temp`, outside the repo; reuse paths where safe.
- Last recorded free space was about 4.9 GB; recheck before artifact work. Build/package at most once after source and reviews are stable.
- Never delete/overwrite the failed QA DB/profile, demo, `.test-temp/`, `acceptance-profile-20261201/`, or user data. Clean only task-created files after verifying exact path and ownership. Do not force-kill the QA app; close it gracefully and check SQLite integrity.
- App/setup are unsigned. Signing/public distribution is an owner decision. Earlier approval for one exact rebuild/install does not authorize another.
- Owner authorized pushing current work to GitHub's delivery branch; that does not authorize merge, publication, or signing.

## Next actions

1. Diagnose and fix the older workflow's persisted task result-summary mismatch; add a regression that verifies displayed status agrees with authoritative workflow/task/verification/integration records. Continue other source work while acceptance is blocked.
2. The owner approved one exact-source writer → verifier run, which failed on free model quota. Before any second workflow attempt or provider/model change, obtain fresh owner authorization. Reuse the existing disposable profile and unpacked candidate; do not install another copy.
3. After a newly authorized successful attempt, capture truthful Task Detail, Integration, and Delivery Report evidence. Verify graceful app exit and disposable-profile SQLite integrity; do not force-kill or delete QA data.
4. Obtain independent Client Acceptance, QA, and Security review of the resulting workflow and candidate. Rerun affected checks after fixes and update this handoff/checkpoint.
5. Keep status **HOLD / NOT PRODUCTION READY** until exact-source lifecycle evidence, successful dependent-verifier independent review, integration awaiting merge approval, UI evidence, graceful shutdown, and final independent sign-offs are all present. Do not merge, publish, sign, or change product `main` without owner approval.
## Handy commands

Run from the repository root; adapt syntax for the next platform:

```powershell
git status --short --branch
git log -1 --oneline --decorate
npx vitest run tests/unit/opencode/forge-tools.test.ts tests/integration/verification/verify-task.test.ts --maxWorkers=1 --no-file-parallelism -t "links an approval-request retry|gives the reviewer attempt-bound Forge tool evidence|holds an old-format run_command audit|records a successful Forge write"
npx tsc --noEmit
npm run lint
git diff --check
npx vitest run --maxWorkers=1 --no-file-parallelism
```

Do not start the full suite while focused tests/typecheck/lint fail.

## Prompt for the next platform

> Continue Forge AI production readiness from `docs/release-readiness/PROJECT_HANDOFF.md` and `PRODUCTION_READINESS_CHECKPOINT.md`. Inspect branch, HEAD, remote SHA, working tree, and disk space first. Work only on `forge/business-owner-delivery-2026-11-29`; preserve `main`, QA data, and storage limits. Exact-source gates already passed for HEAD `16741643ad8c30a7395b13828c04f1ea12a49439`: full serial suite (102 files/1,294 passed/20 skipped), typecheck, lint, diff check, production audit (0 vulnerabilities), one build, QA scoped review, and Security static package review. The exact-source unpacked UI attempt used workflow `277e2b52-ec2b-4e1c-bc42-36c580bf2b0a`: one writer attempt called `forge_write_file` then failed due free-model quota; verifier remains pending and workflow is blocked. The owner approved one run only; do not retry or switch models without fresh owner authorization. Do not install another copy. Continue independent engineering now by fixing the older task result-summary/database mismatch with regression coverage. After fresh approval, resume the isolated acceptance using the existing profile, exact `node check.cjs`, zero retries, and no merge/publish. Then verify graceful exit, SQLite integrity, UI report evidence, and independent QA/Security/Client acceptance. Keep release HOLD until all gates pass. Commit and push only intended docs/source to the delivery branch as authorized; never merge, publish, or sign without owner approval. Update the checkpoint before ending.
