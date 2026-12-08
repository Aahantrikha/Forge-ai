# Forge AI — Project Handoff and Knowledge Transfer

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
- At the start of this continuation the delivery branch was `711c283`, tracking origin. This handoff and audit-evidence fix were uncommitted then. **Always inspect Git state and remote SHA before relying on this value.**
- Originating Windows workspace was under `%USERPROFILE%\Documents\Codex\2026-11-29\files-pasted-by-the-user-forge-2\work\ForgeAI-delivery`; on another machine, locate the cloned repository root instead of assuming this path.
- Preserve untracked `.test-temp/` and `acceptance-profile-20261201/`. Do not stage or remove them. Stage explicit intended files only.
- Disposable demo repo `main` was clean at `8f62db9da9a1fe1deb7b23574fa458286af5861f`; it is a local demo remote, not GitHub.

## Current acceptance evidence

One random-identity QA app was installed and hash-linked to its QA package. Do not install another copy. On the originating PC, it is under `%USERPROFILE%\Documents\Codex\fai-temp\single-install-qa-20261208\installed\forge-qa-2347f150\`; profile under `%USERPROFILE%\Documents\Codex\fai-temp\acceptance-review-fix-3b7bab9\profile`; demo under `%USERPROFILE%\Documents\Codex\fai-temp\client-acceptance-final-14040938\demo`. Workflow: `fd083543-2de1-4071-9a64-4c6c6233942e`.

**Passed sub-gates:** writer committed `86c6f241c5fa3935b498ec55acb62ce887adcda6`; `docs/hello.md` is exactly five bytes `HELLO` (`48 45 4c 4c 4f`). The dependent verifier inherited that commit (`base=head` at writer commit), changed no files, and the project check `node check.cjs` exited 0. Package/installed executable linkage passed. QA and Security observed no unauthorized process, merge, or publication. Demo `main` remained unchanged.

**End-to-end gate failed:** verifier's independent review returned `overall: fail`; persisted verification is `failed/review_not_met`, verifier task is failed, and workflow is `blocked`. No integration run or merge-approval row exists. The task `result_summary` claims success and awaiting approval, but it conflicts with persisted state; trust DB workflow/task/verification/integration/approval records, not that summary.

An earlier verifier `run_command` was an approval request, not a second process. The tool-attempt audit lacked correlated command detail, so the independent reviewer could not prove what was requested. Other Forge records include an approval event with the proposed resolved command; the missing evidence was its correlation to the failed tool attempt and later execution in the reviewer input. The absolute `node.exe` in the execution record is the OS-resolved executable; the project check itself is exactly `node check.cjs`.

Client Acceptance also found no saved screenshot/recording or responsiveness sample for Task Detail, Integration, and Delivery Report, and could not establish graceful app shutdown at audit time. These remain open. Do not call the journey a pass.

## In-progress source fix

The delivery branch has an uncommitted command-audit/reviewer-evidence fix:

- Do not persist command text or a guessable command hash. Record a command label only for exact display-allowlisted `node check.cjs`, approval ID, and failure code. Forge correlates the initial `APPROVAL_REQUIRED` request, approved retry, and one completed zero-exit execution by the same single-use approval ID, which CommandPolicy binds to the exact command, cwd, agent, and task.
- File-write/edit failures must not receive command-only approval/failure metadata. Regression coverage was added after Security found this edge case.
- Legacy `run_command` audit rows without an approval ID fail closed with an explicit retry-needed reason; do not infer a submitted command from the canonical executable path.

Security and Backend reviews required withholding command fingerprints/text and adding the completed execution's approval ID to the comparison. The latest diff correlates only the existing single-use approval ID, avoiding new stored command hashes. Backend and Security passed scoped re-review. Focused regressions passed 5/5; typecheck, lint, and diff check passed. QA review of the current diff was unavailable due workspace credits; do not claim current-diff QA sign-off. The installed app does not contain this patch. Full serial suite, current package build, and installed acceptance remain open.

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

1. Run the current-source full serial suite once if free disk space allows; preserve an external log. Prior exact-source suite passed 102 files / 1,292 tests / 20 skipped, but predates this patch.
2. Seek QA review of the current diff if credits/tool availability permit. Resolve findings; do not claim sign-off for code QA did not review.
3. Update `STATUS.md`, `OPEN_ISSUES.md`, `TEST_MATRIX.md`, `WORK_LOG.md`, and `PRODUCTION_READINESS_CHECKPOINT.md`; keep status HOLD.
4. Fix misleading task summary and collect missing UI evidence on the existing QA instance if authorized. Confirm clean shutdown and DB integrity. The prior installed journey remains failed; current source is not packaged into it.
5. Commit intended files only and push to `origin/forge/business-owner-delivery-2026-11-29`; verify remote SHA. Keep product/demo `main` unchanged.
6. Release remains **NOT PRODUCTION READY** until current-source evidence, successful dependent-verifier review, integration-awaiting-merge state, UI evidence, clean shutdown, and final independent Security/QA/Client sign-offs exist. Do not approve merge.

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

> Continue the Forge AI production-readiness mission from `docs/release-readiness/PROJECT_HANDOFF.md`. First inspect current branch, working tree, remotes, HEAD, and free disk space; then read this handoff and `docs/release-readiness/PRODUCTION_READINESS_CHECKPOINT.md`. Preserve the end goal, QA data, and storage limits. Work only on `forge/business-owner-delivery-2026-11-29`; keep product `main` untouched. Resume at “Next actions,” starting with one full serial suite if disk space permits, then current-diff QA review if available, the stale result-summary/UI evidence gaps, and graceful shutdown of the existing QA app. Focused tests, typecheck, lint, diff check, and Backend/Security scoped reviews already passed for the current source patch; verify current Git SHA before relying on that. Investigate and fix defects instead of asking the owner to solve technical problems. Use separate Frontend Engineer, Backend Engineer, Security Engineer, Client/Acceptance Engineer, QA, and Lead roles where available. Do not install another app copy or repeat package/lifecycle builds. Keep release HOLD until the dependent-verifier independent review, integration-awaiting-merge state, package evidence, UI evidence, clean shutdown, and final reviews pass. Commit and push only to the delivery branch as authorized; never merge, publish, or sign without owner approval. Update the checkpoint before ending.
