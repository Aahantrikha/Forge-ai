# Forge AI Production Readiness Checkpoint

Updated: 2026-11-30

## Current state

- Candidate branch: `forge/business-owner-delivery-2026-11-29`
- Candidate worktree: `work/ForgeAI-delivery`
- Last commit: `7d98163 docs: record installed workspace restart acceptance`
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
- Client Acceptance confirmed the installed pre-rebuild candidate launches and reaches `did-finish-load`; Projects, Settings runtime/security, Chat prerequisite, and Approvals empty states were inspected. No provider call or workflow creation was made. The Settings copy discrepancy found then has since been fixed in source and its regression added.

## Verification

- Integrated paging/persistence/repository/IPC/recovery run: 44/44 passed.
- TypeScript, ESLint, and `git diff --check`: passed after the source corrections.
- Full suite previously reported 95 files passed, 6 skipped; 1 failure (1,217 passed, 19 skipped, 1 failed). The failure was the pipeline restart recovery test under workspace-local temp: the fixture `check.js` inherited the app's `type: module` package scope while using CommonJS `require`.
- Backend added a minimal `type: commonjs` package.json to the independent temporary pipeline repository. The exact restart test passed in 29 seconds; execution/recovery tests passed 9/9; the complete `tests/integration/pipeline/full-pipeline.test.ts` file passed 11/11 in 260.57 seconds.
- The corrected full suite passed: **96 files passed, 6 skipped; 1,218 tests passed, 19 skipped (1,240 total)** in 274.69 seconds.
- A previous NSIS candidate exists under `release/current-20261130`, but it predates the latest paging and Settings fixes and must not be treated as the final candidate.

## Active specialist work

- Backend Engineer: running the complete full-pipeline suite after the fixture isolation fix.
- Frontend Engineer: bounded timeline implementation and UI checks completed.
- Security Engineer: independent reviews completed; no source edits.
- Client Acceptance: pre-rebuild app acceptance completed; repeat on the rebuilt final candidate.

## Next exact actions

1. Collect Backend Engineer's complete full-pipeline results; fix any genuine defect without loosening tests.
2. Rerun the full Vitest suite after all fixes, with `TEMP`/`TMP` set to a safe path. Confirm the suite uses the intended temp directory and record skipped tests.
3. Rerun TypeScript, ESLint, and `git diff --check`.
4. Review the complete diff; commit the candidate changes on the delivery branch only.
5. Build renderer and NSIS installer from the committed candidate into a new release directory.
6. Install into a fresh isolated directory and profile; verify ACL, process launch, renderer load, and Settings/Projects/Chat/Approvals plus the new paged Task Detail behavior. Do not call a provider.
7. Ask Client Acceptance and Security Engineer for final independent review of that rebuilt package. Preserve `main`; do not merge or publish without owner approval.
8. Update this checkpoint with final test/build/package evidence and remaining production gaps.

## Remaining production gaps

- Direct Codex App Server and Gemini Antigravity provider/auth adapters are not implemented; OpenCode is the only available provider integration.
- No live provider workflow was exercised; credential availability/cost approval is not assumed.
- Signing, upgrade/uninstall behavior, distribution validation, and broader release operations still require verification.
