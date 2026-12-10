# Forge AI

Forge AI is a local-first Windows desktop app for planning and supervising AI-assisted software work. It turns a project goal into a reviewed plan, assigns tasks to configured agent profiles, executes work in Git worktrees, and records verification and integration evidence.

## Contribute

Forge AI is publicly visible. A project-wide license decision is pending.

Start with [CONTRIBUTING.md](CONTRIBUTING.md) for the active branch, development setup and open work. The [project handoff](docs/release-readiness/PROJECT_HANDOFF.md) records how to continue from the verified candidate.

## Current delivery

This branch contains a materially functional supervised MVP: project registration and planning; plan review and approval; agent profiles and task assignment; workflow controls and execution; task activity, logs, diffs, verification results, integration review, and merge approvals. The UI uses the typed Forge IPC bridge to reach main-process services. A control whose backend capability is unavailable is surfaced as unavailable rather than simulated.

Chat is read-only. Planner execution rejects tool attempts. Worker file and command operations use Forge-owned policy checks. Merge approval is bound to the reviewed source and target revisions and diff. These are application-level controls, not an OS sandbox. Credential redaction is pattern-based defense in depth.

The live pipeline test has completed a two-task project through planning, execution, review and merge using OpenCode. Independent acceptance of the installed Windows application is tracked in [the release checkpoint](docs/release-readiness/PRODUCTION_READINESS_CHECKPOINT.md).

## Run on Windows

Install a current Node.js release with built-in `node:sqlite`, npm, and Git. The Windows development checks have run with Node.js 26.13.1. Run these commands from a PowerShell prompt in this repository.

```powershell
npm ci
node node_modules/electron/install.js
$env:FORGE_USER_DATA_DIR = Join-Path $env:TEMP 'forge-ai-profile'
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
6. Review any integration conflicts and the exact proposed changes. Approve the merge, execute it, then open the delivery report.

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
