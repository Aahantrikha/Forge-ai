# Production readiness decision

**Hold the Windows release.** The installed package at `217b452` has an installer file-ownership defect and failed end-to-end client acceptance. Fixes through `cabfce3` need independent verification together in a new Windows candidate.

| Gate | Evidence | Still required |
|---|---|---|
| Application stability | The installed app started with an isolated profile, ignored a hostile dev-server setting and restored the saved project after restart. | Repeat startup, graceful exit and background-process checks on the corrected installation. |
| Complete workflow | Two-worker and three-worker real OpenCode runs completed through approved Git integration using scripted confirmations. Client Acceptance used the installed UI to reach the actual diff and independent review. | Complete the installed journey with native approval, merge and delivery report. |
| Multi-agent reliability | Three distinct workers produced three exact file changes. Each had a separate reviewing agent. Automated coverage includes dependent tasks, conflict, cancellation, retries and recovery. | Independent QA review of the integrated candidate, including the incompatible assignment discovered in the installed app. |
| Security | Packaged renderer origin and preload checks passed on the older build. The mediator rejected two native tool requests in the successful three-worker test. Linux link tests passed 57/57. | Review and exercise Windows installer destination checks, owned-file removal and upgrade handling. Review the combined changes before sign-off. |
| Integrity and recovery | Automated workflow restart recovery and future database schema refusal passed. A refused verification command can now be corrected without discarding the worker commit. | Inspect populated state across a packaged restart and a versioned upgrade. |
| User experience | Client Acceptance confirmed the exact file and diff. It rejected a workflow that approved an unusable verifier and later hid the refusal reason. | Retest the corrected verification feedback, permission preflight and report in the installed app. |
| Performance and resources | The three-worker workflow finished in 134.9 seconds. The installed desktop app had six processes in 24 samples over roughly two minutes. Logging rotation and concurrency bounds have automated coverage. | Inspect longer-running resource use and confirm process cleanup on the final candidate. |
| Windows distribution | A branded unpacked build passed executable-icon and renderer-asset checks. | Native fresh install, launch, upgrade, retained user data and scoped uninstall of the corrected package. Document signing status in the release decision. |

Internal tests use disposable project repositories and profiles. Public distribution would require the owner's publication decision and signing credentials for a trusted publisher. The lead will record the exact candidate revision and the independent security, QA and client decisions in the [production checkpoint](PRODUCTION_READINESS_CHECKPOINT.md).
