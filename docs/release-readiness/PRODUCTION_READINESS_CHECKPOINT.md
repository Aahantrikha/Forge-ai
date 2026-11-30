# Forge AI Production Readiness Checkpoint

Updated: 2026-11-30

## Current state

- Candidate branch: `forge/business-owner-delivery-2026-11-29`
- Candidate worktree: `work/ForgeAI-delivery`
- Last commit: `902586e fix: bound workflow message history and recovery fixtures` (renderer-origin security fix and this checkpoint update are currently uncommitted).
- `main` remains untouched. No merge, push, publication, or provider/API call has occurred.
- Production readiness: **NOT READY**. Final package rebuild/acceptance and broader release gates are still outstanding.

## Completed in the current pass

- Added bounded workflow message history paging (50 rows per page) while preserving the existing unpaged API and worker inbox cursor.
- Task Detail now shows workflow-wide messages, cross-task labels, older-page loading, and resets pagination state on workflow switch.
- Message page merging preserves database insertion order even if the system clock moves backwards; a regression covers this.
- Added repository, IPC, renderer client, and UI tests for pagination and copy claims.
- Added a concurrent sibling recovery regression.
- Removed a stale Settings header claim about future SQLite preferences storage.
- Independent security review found no confirmed paging bypass. Focused security coverage: 77 passed/1 skipped; paging review: 34/34 and IPC validation: 10/10.
- A later package review found a release-blocking origin flaw: the packaged app could honor `VITE_DEV_SERVER_URL` and load a remote initial page with the privileged preload. Source mitigation now forces packaged builds to the bundled file and permits only credential-free loopback HTTP in unpackaged development. Security Engineer independently reviewed the source fix with no gap found. Seven focused tests, TypeScript, ESLint, and diff check pass; the corrected full suite passed **97 files, 6 skipped; 1,225 tests passed, 19 skipped (1,247 total)** in 324.52 seconds. The fix still needs fresh-package and malicious-env launch verification.
- Client Acceptance confirmed the installed pre-rebuild candidate launches and reaches `did-finish-load`; Projects, Settings runtime/security, Chat prerequisite, and Approvals empty states were inspected. No provider call or workflow creation was made. The Settings copy discrepancy found then has since been fixed in source and its regression added.

## Verification

- Integrated paging/persistence/repository/IPC/recovery run: 44/44 passed.
- TypeScript, ESLint, and `git diff --check`: passed after the source corrections.
- Full suite previously reported 95 files passed, 6 skipped; 1 failure (1,217 passed, 19 skipped, 1 failed). The failure was the pipeline restart recovery test under workspace-local temp: the fixture `check.js` inherited the app's `type: module` package scope while using CommonJS `require`.
- Backend added a minimal `type: commonjs` package.json to the independent temporary pipeline repository. The exact restart test passed in 29 seconds; execution/recovery tests passed 9/9; the complete `tests/integration/pipeline/full-pipeline.test.ts` file passed 11/11 in 260.57 seconds.
- The corrected full suite passed: **96 files passed, 6 skipped; 1,218 tests passed, 19 skipped (1,240 total)** in 274.69 seconds.
- `release/candidate-20261130` installed and launched before the renderer-origin fix. It is not the current security candidate and must not be distributed.

## Active specialist work

- Backend Engineer: full pipeline file passed 11/11 and test fixture isolation is fixed.
- Frontend Engineer: bounded timeline, Settings copy, and UI checks completed.
- Security Engineer: reported and independently reviewed the renderer-origin flaw fix; final package review is pending after rebuild.
- Client Acceptance: conditional empty-state acceptance passed; repeat on the rebuilt security-fixed candidate.

## Next exact actions

1. Review the complete security fix diff and commit it with this checkpoint on the delivery branch only.
2. Build a new NSIS candidate from the corrected commit.
3. Install into a fresh isolated directory/profile; launch with `VITE_DEV_SERVER_URL=http://127.0.0.1:9` and prove it still loads the packaged file, then verify ACL and renderer startup.
4. Ask Client Acceptance and Security Engineer for final review of that exact package. Preserve `main`; do not merge or publish without owner approval.
5. Continue the genuine workflow, multi-agent, data-recovery, and distribution gates; update this checkpoint after each meaningful result.

## Remaining production gaps

- Direct Codex App Server and Gemini Antigravity provider/auth adapters are not implemented; OpenCode is the only available provider integration.
- Full end-to-end workflow, multi-agent execution, and live provider run were not exercised; credential availability/cost approval is not assumed.
- Signing, upgrade/uninstall behavior, distribution validation, and broader release operations still require verification.
