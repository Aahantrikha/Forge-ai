# Contributing to Forge AI

Forge AI is a Windows desktop app for supervised software development. Its core workflow takes a goal through plan approval, isolated agent work, verification and integration, then asks the operator to approve a merge.

## License status

The repository is public. The owner has deferred choosing a license for Forge AI. No project-wide open-source license has been granted. Review this status before contributing code or planning reuse.

## Start from the current delivery work

The latest verified work is on [the delivery branch](https://github.com/Aahantrikha/Forge-ai/tree/forge/business-owner-delivery-2026-11-29). GitHub opens the repository on `main`. For changes based on this handoff, fork the repository, check out the delivery branch, create a topic branch, and target the delivery branch in your pull request. See the [README](README.md) for Windows setup and test commands. Development uses an isolated `FORGE_USER_DATA_DIR`; a packaged installer is optional.

## Good first investigations

- Exercise the populated Task Detail screen and check that logs, diffs and review results stay understandable as the selected task changes.
- Verify the Settings network-cache preview, cancellation and result using a disposable profile. Record measured bytes and whether the estimate refreshed.
- Measure storage by category over several representative workflows before proposing retention rules. Preserve logs and artifacts needed to explain approvals and results.

## Submit a change

Describe the user-visible problem, the files changed and the checks you ran. For a workflow change, include the task dependencies, effective permission scope and observed outcome. Use a temporary repository for integration work and identify scripted versus live model tests. Keep credentials, local profiles, build outputs and raw agent sessions out of Git. Report suspected security issues privately to a maintainer.

The [project handoff](docs/release-readiness/PROJECT_HANDOFF.md) explains the specialist roles and has a resume prompt. The [test matrix](docs/release-readiness/TEST_MATRIX.md) records the successful two-worker run, exact candidate hashes, and limitations.
