# Forge AI contributor handoff

Forge AI is a Windows desktop app for supervised software development. The operator approves a plan, agents work in isolated Git worktrees with scoped permissions, and an independent verifier checks their work. The operator reviews the integrated diff and delivery report before deciding whether to merge. Keep that human decision intact as the project moves toward production readiness.

The owner chose public source collaboration. The repository is public, the project-wide license decision is deferred, and Windows signing and binary distribution are deferred. GitHub opens on `main`. Contributors should start from `forge/business-owner-delivery-2026-11-29`, create a topic branch in their fork and target the delivery branch with a pull request. The maintainer’s prior authorization to push delivery updates is specific to that work. [Delivery branch](https://github.com/Aahantrikha/Forge-ai/tree/forge/business-owner-delivery-2026-11-29) · [Contributor guide](../../CONTRIBUTING.md) · [Windows setup](../../README.md)

The latest source revision `1feec94` corrects the app's license wording. TypeScript, lint, focused UI checks, production build and the source-bound disposable Windows installer lifecycle passed. The lifecycle removed its generated test directory. See the [current checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) and [sanitized proof](evidence/windows-lifecycle-1feec94.json). The previously observed writer and verifier run used an earlier application build; a new live run has not been claimed for this revision.

## What the evidence establishes

| Scope | Verified outcome | Evidence or next check |
| --- | --- | --- |
| Unpacked Windows app at `e33d2a8` | The writer committed exactly five bytes, `HELLO`, to `docs/hello.md`. Its dependent verifier inherited that commit, ran the approved `node check.cjs`, and made no file changes. Both tasks passed independent review on their first attempt. Integration passed, the integrated diff and report were inspected, and the workflow reached `awaiting_merge_approval` with fixture `main` clean. | [Live workflow record](evidence/live-writer-verifier-e33d2a8.json) |
| Automated checks on the accepted baseline | The serial suite recorded 1,345 passing tests, 20 skipped, three quota-gated cases pending and zero failures. The live run has separate evidence. | [Serial summary](evidence/serial-storage-retry-summary.json) · [Test matrix](TEST_MATRIX.md) |
| Current source checks at `2a0ffb4` | Serial suite exited 0 with 1,362 passes, 20 skips and three quota-gated pending assertions. TypeScript, lint, production build and packaging passed. | [Current serial summary](evidence/serial-renderer-sender-summary.json) · [Package and UI evidence](evidence/renderer-sender-ui-2a0ffb4.json) |
| Renderer sender check at `c42f9e0` | Security reviewed the restriction to the current Forge window, frame and document. A Windows Electron fixture called the compiled preload from an ASAR file and a loopback dev server. | [Readiness checkpoint](PRODUCTION_READINESS_CHECKPOINT.md). The rebuilt archive was checked against its build outputs and opened successfully. See the current package evidence for hashes. |
| Task Detail at `2a0ffb4` | Each task starts with a fresh log panel. A renderer fixture switched tasks during a delayed log request and observed the new task's loading state, diff, review and paged logs. | The fixture used synthetic data. The rebuilt app also displayed the saved writer and verifier details, diffs, reviews and scrollable logs in the existing disposable profile. |
| Client acceptance still open | Saved Task Detail navigation and an empty network-cache preview were observed in the rebuilt app. Incoming log events and nonempty cache feedback have synthetic renderer coverage. Actual cleanup also passed with a disposable Electron cache. An operator check combining nonempty cache data with the packaged UI remains open. | [Readiness checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) · [Open issues](OPEN_ISSUES.md) |
| Installer and distribution | The current source-bound disposable-identity installer lifecycle passed install, upgrade, launch, normal exit, profile retention and uninstall. The default setup was built and remains unsigned. A new live provider journey has not run on this source. | [Current lifecycle evidence](evidence/windows-lifecycle-1feec94.json). Resume public binary work only upon a new owner decision. |

## Team and working method

| Role | Responsibility |
| --- | --- |
| Lead Coordinator | Own priorities, assignments, shared contracts, integration and the checkpoint. Give each change one editing owner. |
| Principal Software Architect | Review architecture, dependencies, service boundaries and recovery design. Resolve technical contracts with the Lead. |
| UI/UX and Product Design Expert | Review user journeys, information hierarchy, accessibility and consistency before implementation and acceptance. |
| Frontend Engineer | Own renderer state, accessibility, navigation, logs, diffs and approval displays. Agree IPC contracts with Backend. |
| Backend Engineer | Own Electron main and preload, IPC, SQLite, execution policy, orchestration and recovery. |
| Security Engineer | Independently review the renderer boundary, command permissions, approval binding, filesystem confinement and packaging. |
| QA Engineer | Independently reproduce the issue, check regressions and tie test and artifact evidence to the exact revision. |
| Client / Acceptance Engineer | Exercise the owner-visible journey. Compare the displayed outcomes with saved task, verification, integration and Git records. |

Keep a task board with dependencies, implementer, reviewer, acceptance criteria and evidence. Diagnose failures from logs and code, make a focused fix, and rerun the relevant checks. Resolve independent findings before the full serial suite and packaging. Record skipped tests and distinguish simulated workflows, live provider runs and observed UI behavior. At handoff, update the checkpoint with branch, commit, working-tree changes, checks run, remaining gates and the next actionable task.

## Resuming on another machine

1. Check local branch, commit, working-tree status and upstream before editing. Confirm that both the renderer sender check and the task log reset are present in the checkout.
2. Start with source and focused checks. Reuse installed dependencies, the existing package output and an isolated `FORGE_USER_DATA_DIR` where available. Check free space before packaging. Preserve existing QA data, including `.test-temp/` and `acceptance-profile-20261201/`. Keep profiles, SQLite files, raw sessions, credentials and build outputs out of Git.
3. GitHub carries sanitized evidence. The original app install, demo repository, disposable profile and process handles are machine-local. Use the portable evidence for the recorded run. Record any new fixture as a separate run. Avoid repeated installs, package copies, native rebuilds or deletion of retained evidence.
4. Routine engineering is delegated. The prior one-run live provider authorization was used. Obtain fresh authorization for another live attempt or model switch. Respect the scope of any native rebuild or disposable runtime approval. Destructive data operations, additional spending, changes of product direction, merges, signing and publication require the owner’s decision.

## Copy-ready resume prompt

> Continue Forge AI as a public source collaboration from https://github.com/Aahantrikha/Forge-ai on branch `forge/business-owner-delivery-2026-11-29`. Read `CONTRIBUTING.md`, `docs/release-readiness/PROJECT_HANDOFF.md` and the latest production-readiness checkpoint. Check local and remote revisions and preserve any existing work. Coordinate Architecture, UI/UX, Frontend, Backend, Security, QA and Client Acceptance under one Lead. The unpacked writer → dependent verifier journey passed through integration at `e33d2a8`. Check the later renderer sender hardening against the actual source and keep its artifact verification separate. Take the next open task through implementation, testing, independent review and checkpointing. Use a topic branch for contributions, minimize storage use, preserve QA data, and observe the operator’s merge decision and the handoff’s authorization limits. The owner deferred the license and Windows distribution decisions.
