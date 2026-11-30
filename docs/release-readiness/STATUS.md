# Release readiness status

**Decision on 2026-11-30: hold the Windows release.** The installed build at `217b452` can affect unrelated files under a selected installation directory. Its complete installed workflow also failed client acceptance. Keep that package out of distribution.

The delivery branch is `forge/business-owner-delivery-2026-11-29`. Runtime and verification fixes through `cabfce3` have been exercised in an isolated candidate worktree. The lead has not requested a main-branch merge or publication.

## What works

- The real OpenCode planner, workers, local verification, independent model review and approved merge completed against disposable Git projects in two-worker and three-worker runs. In the three-worker run, all three merged files matched the requested bytes. These runs supplied confirmation responses through the test harness.
- The installed Windows app opened its bundled renderer in an isolated profile, registered a project through its folder picker, generated a plan, created a scoped agent, showed native approvals and displayed the actual diff.
- The installed one-worker workflow produced exactly the requested file. Independent model review accepted its content. Client Acceptance rejected the overall journey at verification. The task consumed a second worker attempt after Forge accepted a verifier that its command policy refused.
- The candidate now validates verifier executables when saving and approving a profile. If a command cannot start, the existing commit stays in review. A corrected profile triggers verification of that commit. The targeted regression reached integration with a single worker attempt.

## Release work

| Owner | Current responsibility |
|---|---|
| Frontend Engineer | Show the recorded reason for refused verification checks in task and integration views. |
| Backend Engineer | Reject incompatible task ownership and agent-profile permissions before dispatch. |
| Security Engineer | Correct installer destination handling, ACL changes and uninstall file ownership. |
| Client Acceptance Officer | Repeat the installed workflow through verification, merge approval and delivery report on the corrected candidate. |
| QA Engineer | Independently validate the integrated candidate and the native installer lifecycle. |
| Lead Coordinator | Build, track gate evidence, keep installations and workflow data disposable, and integrate candidate fixes. |

The package is unsigned. The branded icon, database downgrade protection and saved planner-model selection are in the newer source. OpenCode is available. The direct Codex and Gemini adapters are marked as planned.

The [production checkpoint](PRODUCTION_READINESS_CHECKPOINT.md) contains reproducible commands, artifact locations and open gates. The [test matrix](TEST_MATRIX.md) records the scope of each run.
