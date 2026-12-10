# Forge AI

Forge AI is a Windows desktop app for developers who want AI agents to work on a Git repository while they stay in control of what gets merged. Give Forge a goal, review the proposed tasks, and choose which files and tools each worker can use. When the work is ready, inspect the combined diff, command results and independent reviews before deciding whether to merge.

## What a run looks like

In a verified Windows run, the goal was small enough to check by hand: create `docs/hello.md` containing exactly the five bytes `HELLO`, with no trailing newline.

| Step | What happened |
| --- | --- |
| Plan | Forge proposed a writer and a verifier. The verifier depended on the writer finishing first. |
| Assign | The writer could write under `docs/**`. The verifier had read access and could request the approved command `node check.cjs`. |
| Execute | The writer created one file in its Git worktree. The verifier checked the writer’s output and exited successfully without changing a file. |
| Review | The operator inspected the integrated diff and the delivery report, then stopped at merge approval. The demo’s main branch stayed at its original commit. |

Both workers succeeded on their first attempt in the unpacked Windows app. The [run evidence](docs/release-readiness/evidence/live-writer-verifier-e33d2a8.json) records the exact Git bytes and check results.

## Project status

Forge is available to run from source. Current work is on the [delivery branch](https://github.com/Aahantrikha/Forge-ai/tree/forge/business-owner-delivery-2026-11-29). Public Windows binary distribution is deferred, and the owner has not yet selected a project-wide license.

Workflow records stay in the local profile. Live planning and worker requests go to the configured OpenCode provider and can use its quota. Chat is read-only. Workers operate under their assigned tool and file permissions, and merge approval is tied to the revisions and diff the operator reviewed.

The [test matrix](docs/release-readiness/TEST_MATRIX.md) distinguishes automated results, installer checks and live workflow acceptance.

## Run on Windows

You need Git, npm and Node.js with built-in `node:sqlite`. Windows development checks have run with Node.js 26.13.1. From PowerShell, clone the active branch and install its dependencies once:

```powershell
git clone --branch forge/business-owner-delivery-2026-11-29 https://github.com/Aahantrikha/Forge-ai.git
cd Forge-ai
npm ci
node node_modules/electron/install.js
```

Start Forge from that checkout. Reuse the same profile path in later sessions to reopen your saved workflows:

```powershell
$env:FORGE_USER_DATA_DIR = Join-Path $env:LOCALAPPDATA 'ForgeAI-Dev'
npm run dev
```

Electron 45.5's npm package does not populate its desktop runtime during `npm ci`; the explicit install command downloads the matching runtime for development. The Windows package build can also fetch its own Electron distribution.

`FORGE_USER_DATA_DIR` must be an absolute path. It keeps a development or smoke-test run's database, logs, artifacts, worktrees, and OpenCode state in an isolated profile. Leave it unset only when you intentionally want to use the normal Forge AI profile under `%APPDATA%\Forge AI`.

To create a Windows installer after installing dependencies:

```powershell
npm run build
```

The installer is written under `release\<version>`. The app requires a configured OpenCode provider/model for real planning and agent execution. Free models are preferred; paid models are opt-in. If the local OpenCode server cannot start or authenticate, Forge reports an error and stops the affected operation.

## First workflow

1. Open the Agents workspace and register the repository you want Forge to work on.
2. Enter the engineering goal and create a plan.
3. Review the tasks, dependencies, file ownership and acceptance criteria. Assign each implementation task a profile whose tools and writable paths cover the change.
4. Open **Delivery Settings**, select the same project and configure its **Verification profile**. Use a command that checks the project, such as `node` with the argument `check.cjs` if the repository contains that test script. Enter each argument on its own line. Save the profile, choose **Approve commands…**, and review the native confirmation.
5. Approve the plan and start execution. Follow the tasks and inspect their diffs, command results and independent reviews. If verification reports that a command could not start, correct the profile in Delivery Settings and approve its new version. Forge can verify the existing worker commit.
6. Review the combined diff and checks in **Integration & Merge**. You can open the **Delivery Report** and leave the change awaiting approval. Merging requires a separate decision.

Keep important repositories committed or backed up before authorizing agent work. Agent worktrees are Git isolation, not an operating-system security boundary.

## Manage local storage

Open Settings to see how much space the Forge profile uses. Under **Network cache**, choose **Preview cache cleanup** to see the estimated size. **Clear network cache** removes cached network responses and refreshes the estimate. Forge may download these responses again when needed. Workflow history, artifacts and project files are kept.

## Development checks

```powershell
npx tsc --noEmit
npm run lint
npx vite build
npm test
```

The default test suite uses temporary databases and repositories. The real-provider pipeline test is gated and may consume provider quota:

```powershell
$env:FORGE_USER_DATA_DIR = Join-Path $env:TEMP 'forge-ai-integration-profile'
$env:FORGE_OPENCODE_INTEGRATION = '1'
$env:FORGE_OPENCODE_MODEL = '1'
npx vitest run tests/integration/pipeline/real-pipeline.test.ts
```

Use a disposable repository and isolated profile for manual or real-provider trials. Never point test runs at the real application database.

## Contribute

The desktop UI lives in [src](src), the Electron services for scheduling, persistence and execution in [electron](electron), and the automated checks in [tests](tests). Start with the [contributor guide](CONTRIBUTING.md) for open tasks and pull request instructions. If you are taking over an existing workstream, the [project handoff](docs/release-readiness/PROJECT_HANDOFF.md) explains team roles and how to resume from the verified candidate.
